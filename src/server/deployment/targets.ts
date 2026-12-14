// The deployment's target revision and its evaluations per revision (the `evaluations` table). A deployment following a
// declared flake that is not a local path targets the newest revision still on the flake's branch, or the revision its
// pin names, and its target system is that revision's successful evaluation for the operation it evaluates with now. It
// is due for evaluation when that evaluation is absent, and is evaluated at that revision's commit, so the evaluation it
// runs is of exactly the revision it lacks. A deployment naming a plain flake reference, or a path: flake, learns of its
// revisions only by evaluating, so it still evaluates every eval_interval as a slow resync (see evaluation.ts).

import { createHash } from "node:crypto";

import { eval_operation } from "../nixos/commands.ts";
import { local_path, pinned_flake } from "../nixos/flake.ts";
import type { EvaluationKey, FlakeRevision, RevisionEvaluation } from "../store.ts";
import type { DeploymentSettings } from "../config.ts";
import type { DeploymentEvaluations, Evaluation } from "../../shared/api_types.ts";
import type { DeploymentCore } from "./core.ts";
import { switch_attempts } from "./switch_retries.ts";

// How many failed attempts at evaluating one revision are made before it is shown as failed until a newer revision
// arrives or someone asks again; each waits twice as long as the one before, from retry_interval.
export const evaluation_attempts = 3;

// What is evaluated for the deployment, the attribute, nix, pin and timeout, as JSON: what evaluated_operation keeps.
export function evaluated_operation(d: DeploymentCore): string {
  return JSON.stringify(eval_operation(d.effective_settings(), d.attribute()));
}

// A short hash of what is evaluated, which names an evaluation of a revision alongside the revision and deployment.
export function operation_hash(operation: string): string {
  return createHash("sha256").update(operation).digest("hex").slice(0, 16);
}

function is_commit(text: string): boolean {
  return /^[0-9a-f]{40}$/.test(text);
}

// The revision the deployment should run: the one its pin names when pinned (known once an evaluation read it), else
// the newest revision still on its flake's branch, or the revision a build kept by max_supersede_delay lands first
// (landing_revision); null for a deployment with no declared flake, a local flake, or a flake none of whose revisions
// has been placed yet.
export function target_revision(d: DeploymentCore): FlakeRevision | null {
  const flake_id = d.settings.flake_id;
  if (flake_id === null || local_path(d.settings.flake) !== null) return null;
  const pin = d.pin();
  if (pin === null) {
    const latest = d.store.latest_revision(flake_id);
    return latest === null ? null : landing_revision(d, latest) ?? latest;
  }
  if (is_commit(pin)) return d.store.revision_by_commit(flake_id, pin);
  // A tag names whichever commit the last evaluation at it read.
  const latest = d.store.latest_revision_evaluation(d.id, operation_hash(evaluated_operation(d)));
  return latest === null ? null : d.store.revision(latest.revision_id);
}

// The job kinds whose job, once its chain of superseded jobs reached max_supersede_delay and it was let run to its end,
// lands its system on the hosts that need it before they catch up.
const landing_kinds = new Set(["build", "build-target", "build-all"]);

// The older revision a deployment that switches automatically targets before the newest, because a build of its
// system was let run to its end once newer revisions had kept superseding builds for max_supersede_delay (see
// supersede.ts): the deployment's evaluation of that revision succeeded, the kept build makes its system and has not
// failed, and the host is neither at that revision or a later one nor has its automatic switch to it latched after failing (switch_retries.ts). Null when
// none, which is always so for a flake that moves slower than it builds.
export function landing_revision(d: DeploymentCore, latest: FlakeRevision): FlakeRevision | null {
  if (!d.settings.auto_switch || d.settings.flake_id === null || latest.position === null) return null;
  const hash = operation_hash(evaluated_operation(d));
  const current = d.reading()?.current ?? null;
  const at = current === null ? null : d.store.revisions_running(d.id, current)[0] ?? null;
  const landings = d.store.supersede_chains(d.settings.flake_id).flatMap((chain) => {
    if (!landing_kinds.has(chain.kind) || chain.kept_job_id === null || chain.kept_revision_id === null) return [];
    const kept = d.store.revision(chain.kept_revision_id);
    if (kept === null || kept.abandoned || kept.position === null || kept.position >= latest.position!) return [];
    if (at !== null && !at.abandoned && at.position !== null && at.position >= kept.position) return [];
    const row = d.store.revision_evaluation(kept.id, d.id, hash);
    if (row?.state !== "succeeded" || row.out_path === null || row.out_path === current) return [];
    const builds = d.store.system_builds_of_job(chain.kept_job_id).filter((build) => build.out_path === row.out_path);
    if (!builds.some((build) => build.state !== "failed")) return [];
    if (switch_attempts(d, d.evaluation(), row.out_path).latched) return [];
    return [kept];
  });
  return landings.sort((first, second) => second.position! - first.position!)[0] ?? null;
}

// Whether the deployment evaluates per revision: it follows a declared remote flake, and is pinned or its flake has a
// placed revision at a commit to evaluate. Otherwise it evaluates every eval_interval.
export function revision_driven(d: DeploymentCore): boolean {
  if (d.settings.flake_id === null || local_path(d.settings.flake) !== null) return false;
  if (d.pin() !== null) return true;
  const target = d.store.latest_revision(d.settings.flake_id);
  return target !== null && is_commit(target.commit);
}

// The target revision's evaluation with the operation evaluated now, or null when there is none yet. A pinned
// deployment whose pin's commit is not yet known takes the latest evaluation with this operation, which the pin fixes.
export function target_evaluation(d: DeploymentCore): RevisionEvaluation | null {
  const hash = operation_hash(evaluated_operation(d));
  const target = target_revision(d);
  if (target !== null) return d.store.revision_evaluation(target.id, d.id, hash);
  return d.pin() === null ? null : d.store.latest_revision_evaluation(d.id, hash);
}

// Whether a failed evaluation of the target is retried now: after retry_interval, doubling with each counted failure,
// and not at all once evaluation_attempts have failed.
export function retry_due(d: DeploymentCore, row: RevisionEvaluation): boolean {
  if (row.attempts >= evaluation_attempts) return false;
  const wait = d.settings.retry_interval * 2 ** Math.max(0, row.attempts - 1);
  return d.now() - (row.finished_epoch ?? row.started_epoch) >= wait;
}

// Whether a deployment that evaluates per revision lacks the target's evaluation: none was made, one running ended
// without its result reaching the table, or one failed and is due again.
export function target_absent(d: DeploymentCore): boolean {
  const row = target_evaluation(d);
  if (row === null) return true;
  if (row.state === "succeeded") return false;
  if (row.state === "running") return row.job_id === null || d.store.job(row.job_id)?.state !== "running";
  return retry_due(d, row);
}

// The settings an evaluation runs with: a deployment following its branch is evaluated at its target revision's
// commit, so what it evaluates is the revision it lacks even when the branch has moved on since.
export function evaluating_settings(d: DeploymentCore): DeploymentSettings {
  const settings = d.effective_settings();
  if (d.pin() !== null || !revision_driven(d)) return settings;
  const target = target_revision(d)!;
  const flake = pinned_flake(settings.flake, target.commit);
  return flake === null ? settings : { ...settings, flake };
}

// The evaluation an evaluation starting now is of: the target revision with the operation evaluated now, or null when
// the revision is learnt only once it has read the flake.
export function launching_key(d: DeploymentCore): EvaluationKey | null {
  if (!revision_driven(d)) return null;
  const target = target_revision(d);
  return target === null ? null : { revision_id: target.id, deployment_id: d.id, operation_hash: operation_hash(evaluated_operation(d)) };
}

// Takes the target system from the target revision's successful evaluation into the stored evaluation, which builds,
// switches and drift read, when they disagree (except while a switch waits on its build): so the table is where the target comes from, even when the target
// revision moved back to one evaluated before, as after a force push. Answers whether it changed anything.
export function align_target(d: DeploymentCore, evaluation: Evaluation): boolean {
  // A switch still waiting on its build or push activates the system it was started for, so the target it checks the
  // build against stays put until its run starts; a newer revision naming another system supersedes it instead.
  if (!revision_driven(d) || evaluation.switch_wait !== undefined) return false;
  const row = target_evaluation(d);
  if (row?.state !== "succeeded" || row.out_path === null) return false;
  const revision = d.store.revision(row.revision_id);
  if (revision === null || (evaluation.target === row.out_path && evaluation.flake_revision === revision.commit)) return false;
  if (evaluation.target !== row.out_path) evaluation.target_found_by = row.job_id;
  evaluation.target = row.out_path;
  evaluation.target_drv = row.drv_path;
  evaluation.flake_revision = revision.commit;
  evaluation.flake_last_modified_epoch = revision.last_modified_epoch ?? evaluation.flake_last_modified_epoch;
  evaluation.eval_error = null;
  evaluation.eval_unreachable = false;
  return true;
}

// The deployment's evaluations as its page lists them.
export function evaluations_view(d: DeploymentCore, limit = 20): DeploymentEvaluations {
  const driven = revision_driven(d);
  return {
    mode: driven ? "revision" : "interval",
    target: target_revision(d),
    operation_hash: d.settings.flake_id === null ? null : operation_hash(evaluated_operation(d)),
    evaluations: d.store.revision_evaluations(d.id, limit),
  };
}
