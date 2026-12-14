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
// the newest revision still on its flake's branch; null for a deployment with no declared flake, a local flake, or a
// flake none of whose revisions has been placed yet.
export function target_revision(d: DeploymentCore): FlakeRevision | null {
  const flake_id = d.settings.flake_id;
  if (flake_id === null || local_path(d.settings.flake) !== null) return null;
  const pin = d.pin();
  if (pin === null) return d.store.latest_revision(flake_id);
  if (is_commit(pin)) return d.store.revision_by_commit(flake_id, pin);
  // A tag names whichever commit the last evaluation at it read.
  const latest = d.store.latest_revision_evaluation(d.id, operation_hash(evaluated_operation(d)));
  return latest === null ? null : d.store.revision(latest.revision_id);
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
// switches and drift read, when they disagree: so the table is where the target comes from, even when the target
// revision moved back to one evaluated before, as after a force push. Answers whether it changed anything.
export function align_target(d: DeploymentCore, evaluation: Evaluation): boolean {
  if (!revision_driven(d)) return false;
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
