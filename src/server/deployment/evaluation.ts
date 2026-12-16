// Evaluating the deployment's system from its flake: when an evaluation is due, starting and following one as a long run
// that also reads `nix flake metadata`, or taking the target the cache that evaluates for this deployment found, and
// folding either into the stored evaluation and into the evaluations table, per revision (see targets.ts).
//
// A deployment following a declared remote flake is due when its target revision's evaluation is absent: never made,
// or failed and due again under the retry back-off. A new revision is therefore evaluated as soon as it is recorded, and
// nothing is evaluated again on a timer. A deployment naming a plain flake reference or a path: flake learns of new
// revisions only by evaluating, so it evaluates every eval_interval, as a slow resync.

import type { RunResult } from "../agents/agent.ts";
import type { Cache } from "../cache.ts";
import type { FlakeReading } from "../flake.ts";
import { eval_operation, split_eval_output } from "../nixos/commands.ts";
import { local_path, parse_metadata } from "../nixos/flake.ts";
import { sighting_of } from "../revisions.ts";
import type { EvaluationKey, Job } from "../store.ts";
import type { Evaluation } from "../../shared/api_types.ts";
import { command_marker_token, is_derivation } from "../../shared/operations.ts";
import { clip } from "../../shared/text.ts";
import type { DeploymentCore } from "./core.ts";
import { follow, launch } from "./jobs.ts";
import { evaluated_operation, evaluating_settings, launching_key, operation_hash, revision_driven, target_absent } from "./targets.ts";

export function due_for_evaluation(d: DeploymentCore): boolean {
  if (d.evaluating_cache() !== null) return false;
  if (d.force_eval) return true;
  if (revision_driven(d)) return target_absent(d);
  const evaluation = d.evaluation();
  if (evaluation.evaluated_epoch === null) return true;
  // A failed evaluation waits only retry_interval, so a fix is seen soon.
  const failed = evaluation.eval_error !== null || evaluation.metadata_error !== null;
  const age = d.now() - evaluation.evaluated_epoch;
  if (age < (failed ? d.settings.retry_interval : d.settings.eval_interval)) return false;
  return failed || !flake_unchanged_since(d, evaluation);
}

// Whether the deployment waits on a fresh evaluation before its drift can be trusted.
export function sync_pending(d: DeploymentCore): boolean {
  return d.running_evaluation() !== null || due_for_evaluation(d);
}

// Whether the flake's own reading, taken after the evaluation, still finds the revision it evaluated, and the same
// thing would be evaluated, so evaluating again would only find the same target. It applies only to a declared flake
// none of whose revisions is placed at a commit yet, which evaluates on the timer until one is; an update or a push
// that changes the flake asks for an evaluation of its own.
function flake_unchanged_since(d: DeploymentCore, evaluation: Evaluation): boolean {
  if (d.settings.flake_id === null || local_path(d.settings.flake) !== null || evaluation.flake_revision === null) return false;
  if (evaluation.evaluated_operation !== evaluated_operation(d)) return false;
  const reading = d.store.reading<FlakeReading>(d.settings.flake_id);
  if (reading === null || reading.metadata_error !== null || reading.checked_epoch < (evaluation.evaluated_epoch ?? Infinity)) return false;
  return reading.revision === evaluation.flake_revision && reading.last_modified_epoch === evaluation.flake_last_modified_epoch;
}

// Whether the cache that evaluates this deployment finished a check newer than the evaluation last taken from it.
export function cache_check_unread(d: DeploymentCore): boolean {
  const evaluating = d.evaluating_cache();
  const checked = evaluating?.cache.reading()?.evaluated_epoch ?? null;
  if (checked === null) return false;
  const taken = d.evaluation().evaluated_epoch;
  return taken === null || checked > taken;
}

// Takes the target, revision and flake facts the cache's last check found for this host's configuration, which a
// check that could not run leaves as they were.
export function fold_cache_check(d: DeploymentCore, cache: Cache, name: string): Evaluation {
  d.force_eval = false;
  const evaluation = d.evaluation();
  const reading = cache.reading();
  const row = reading?.rows.find((candidate) => candidate.name === name);
  if (reading == null || row === undefined || reading.evaluated_epoch == null) return evaluation;
  if (evaluation.evaluated_epoch !== reading.evaluated_epoch) keep_cache_row(d, reading.checked_by ?? null, row.target, row.drv ?? null, row.eval_error ?? null, reading.evaluated_epoch);
  evaluation.evaluated_epoch = reading.evaluated_epoch;
  // A row saved before the cache's check evaluated deployments has no eval_error at all.
  const eval_error = row.eval_error ?? null;
  if (eval_error !== null) {
    evaluation.eval_error = `${cache.settings.name} cache: ${eval_error}`;
    evaluation.eval_unreachable = false;
  } else if (row.target !== null) {
    if (row.target !== evaluation.target) {
      evaluation.target_drv = row.drv ?? null;
      evaluation.target_found_by = reading.checked_by ?? null;
    } else if (row.drv !== undefined && row.drv !== null) {
      evaluation.target_drv = row.drv;
    }
    evaluation.target = row.target;
    evaluation.evaluated_operation = JSON.stringify(eval_operation(d.effective_settings(), d.attribute()));
    evaluation.eval_error = null;
    evaluation.eval_unreachable = false;
  }
  evaluation.flake_revision = reading.revision;
  evaluation.evaluated_on = row.host;
  evaluation.flake_last_modified_epoch = reading.flake?.last_modified_epoch ?? evaluation.flake_last_modified_epoch;
  evaluation.oldest_input = reading.flake?.oldest_input ?? evaluation.oldest_input;
  evaluation.inputs_last_modified_epoch = reading.flake?.inputs_last_modified_epoch ?? evaluation.inputs_last_modified_epoch;
  evaluation.metadata_error = null;
  return evaluation;
}

// Keeps what a cache's check found for this deployment as its evaluation of the revision the check read, under the
// operation the deployment evaluates with, as the check evaluates the same attribute of the same flake in its place.
function keep_cache_row(d: DeploymentCore, check_id: number | null, target: string | null, drv: string | null, error: string | null, epoch: number): void {
  const revision_id = check_id === null ? null : d.store.job(check_id)?.revision_id ?? null;
  if (revision_id === null || (target === null && error === null)) return;
  const key: EvaluationKey = { revision_id, deployment_id: d.id, operation_hash: operation_hash(evaluated_operation(d)) };
  const started_epoch = d.store.job(check_id!)?.started_epoch ?? epoch;
  d.store.finish_revision_evaluation(key, error === null
    ? { state: "succeeded", out_path: target, drv_path: drv !== null && is_derivation(drv) ? drv : null, job_id: check_id, counted: false, started_epoch, finished_epoch: epoch }
    : { state: "failed", error: clip(error, 400), job_id: check_id, counted: true, started_epoch, finished_epoch: epoch });
}

// ── Shared passes ────────────────────────────────────────────────────────────
//
// Deployments that evaluate the same flake, at the same pin, with the same nix, on the same host, share one pass: the
// first to start evaluates the others' systems with its own (EvaluateOperation.also), and while that runs they start
// none of their own. Each then evaluates on its own as before, with its own job, errors and history, but reads nix's
// evaluation cache that the pass filled, in well under a second for the same commit. A pass is only known to this
// server process, and is not waited on once its leader stops following it or eval_timeout has passed.

interface SharedPass {
  leader: DeploymentCore;
  attributes: Set<string>;
  // Null while its run is starting.
  job_id: number | null;
  started_epoch: number;
}

const shared_passes = new Map<string, SharedPass>();

// What deployments must agree on to share a pass: the host that evaluates and everything it evaluates but the attribute.
function pass_key(d: DeploymentCore): string {
  return JSON.stringify([d.host_name(d.agent_for("eval")), eval_operation(evaluating_settings(d), null)]);
}

// The pass another deployment runs that evaluates this one's system, while it is worth waiting for.
export function shared_pass_for(d: DeploymentCore): SharedPass | null {
  const attribute = d.attribute();
  const pass = shared_passes.get(pass_key(d));
  if (pass === undefined || attribute === null || pass.leader === d || !pass.attributes.has(attribute)) return null;
  const running = pass.job_id === null || d.store.job(pass.job_id)?.state === "running";
  // A leader busy with a build or switch follows its evaluation only once that ends, so nobody waits on it meanwhile.
  const followed = pass.leader.running_job() === null && d.now() - pass.started_epoch < d.settings.eval_timeout;
  return running && followed ? pass : null;
}

// The other deployments due to evaluate the same flake on the same host now, whose systems this evaluation takes along.
function pass_members(d: DeploymentCore, key: string): DeploymentCore[] {
  return d.siblings().filter((other) => other !== d && other.attribute() !== null && other.attribute() !== d.attribute() && other.evaluating_cache() === null
    && other.store.running_job(other.id, ["eval"]) === null && due_for_evaluation(other) && pass_key(other) === key);
}

// Starts the evaluation, answering with a failed evaluation if it could not start.
export async function launch_evaluation(d: DeploymentCore): Promise<Evaluation | null> {
  d.force_eval = false;
  const cause = d.eval_cause;
  d.eval_cause = null;
  const key = pass_key(d);
  const members = d.attribute() === null ? [] : pass_members(d, key);
  const also = [...new Set(members.map((other) => other.attribute()!))];
  const pass: SharedPass | null = also.length === 0 ? null : { leader: d, attributes: new Set(also), job_id: null, started_epoch: d.now() };
  if (pass !== null) shared_passes.set(key, pass);
  // What is evaluated for this deployment, which the pass's extra systems and the commit it is fixed at leave the same.
  const evaluated = evaluated_operation(d);
  // The revision it evaluates, when known before it reads the flake: the target, whose commit it is fixed at.
  const revision = launching_key(d);
  const operation = eval_operation(evaluating_settings(d), d.attribute(), also);
  const launched = await launch(d, "eval", operation, "schedule", false, cause);
  if (launched.job_id !== null) {
    if (pass !== null) {
      pass.job_id = launched.job_id;
      d.store.append_output(launched.job_id, `Evaluating ${members.map((other) => other.settings.name).join(", ")} in the same pass, so their own evaluations of this commit read nix's evaluation cache\n`);
    }
    if (revision !== null) {
      d.store.set_job_revision(launched.job_id, revision.revision_id);
      d.store.start_revision_evaluation(revision, launched.job_id, d.now());
    }
    d.store.save_evaluation(d.id, { ...d.evaluation(), evaluated_operation: evaluated });
    return null;
  }
  if (pass !== null && shared_passes.get(key) === pass) shared_passes.delete(key);
  const failure: RunResult = { exit_code: launched.unreachable ? -1 : 1, stdout: "", stderr: `Could not start the evaluation: ${launched.error}` };
  const folded = fold_evaluation(d, failure, failure, d.agent_for("eval"));
  if (revision !== null) keep_row(d, revision, null, d.now(), failure, null);
  return folded;
}

// Advances the running evaluation, answering with its result once it has ended.
export async function poll_evaluation(d: DeploymentCore, job: Job): Promise<Evaluation | null> {
  const followed = await follow(d, job, null);
  if (followed.outcome === "unreachable") {
    const unreachable: RunResult = { exit_code: -1, stdout: "", stderr: `Could not poll the running evaluation: ${followed.error}` };
    return fold_evaluation(d, unreachable, unreachable, job.agent);
  }
  if (followed.outcome === "running") return null;
  const finished = d.store.job(job.id)!;
  const parts = split_eval_output(finished.output, `The evaluation ended before reporting: ${finished.error ?? "no output"}`, command_marker_token(finished.command));
  const read = await record_revision(d, parts.metadata, job.id);
  const folded = fold_evaluation(d, parts.eval, parts.metadata, job.agent, parts.drv, job.id);
  // The evaluation of the revision it read, else of the one it was started at, under the operation it was started with.
  const started = d.store.revision_evaluation_by_job(job.id);
  const revision_id = read ?? started?.revision_id ?? null;
  if (revision_id !== null) {
    const hash = started?.operation_hash ?? operation_hash(d.evaluation().evaluated_operation ?? evaluated_operation(d));
    // A run fixed at one commit that read another (the branch's head, without a target) leaves its started row to be tried again.
    if (started !== null && started.revision_id !== revision_id) d.store.forget_running_evaluation(job.id);
    keep_row(d, { revision_id, deployment_id: d.id, operation_hash: hash }, job.id, finished.started_epoch, parts.eval, parts.drv);
  }
  return folded;
}

// Keeps how an evaluation of a revision ended in the evaluations table: the system it names, or why it failed, counted
// towards the retry cap unless its host never answered.
function keep_row(d: DeploymentCore, key: EvaluationKey, job_id: number | null, started_epoch: number, eval_result: RunResult, drv_result: RunResult | null): void {
  const target = eval_result.exit_code === 0 ? eval_result.stdout.trim().split("\n").pop()!.trim() : "";
  const finished_epoch = d.now();
  if (target !== "") {
    const drv = drv_result?.exit_code === 0 ? drv_result.stdout.trim() : "";
    d.store.finish_revision_evaluation(key, { state: "succeeded", out_path: target, drv_path: is_derivation(drv) ? drv : null, job_id, counted: false, started_epoch, finished_epoch });
    return;
  }
  const error = clip(eval_result.stderr || eval_result.stdout, 400) || `nix eval exited ${eval_result.exit_code}`;
  d.store.finish_revision_evaluation(key, { state: "failed", error, job_id, counted: eval_result.exit_code !== -1, started_epoch, finished_epoch });
}

// Keeps the revision of a declared flake the evaluation read, and names it as the evaluation's. It is not placed on
// the branch here: an evaluation that started before the branch moved reads an older commit than the flake's own read
// may already have found, which would read as a reset, so only the flake's reads, updates, head watch and pushes place
// revisions, and a commit an evaluation found first is placed once the flake reads it.
async function record_revision(d: DeploymentCore, metadata_result: RunResult, job_id: number): Promise<number | null> {
  const metadata = metadata_result.exit_code === 0 ? parse_metadata(metadata_result.stdout) : null;
  if (d.revisions === null || d.settings.flake_id === null || metadata === null) return null;
  const sighting = sighting_of(d.settings.flake_id, metadata, "read", job_id, false);
  if (sighting === null) return null;
  const revision = await d.revisions.record(sighting);
  d.store.set_job_revision(job_id, revision.id);
  return revision.id;
}

// Folds an evaluation and the flake metadata into the stored state, keeping the last good values of a half that failed.
// The job that ran it, when one did, is kept as the one that found a target that changed.
function fold_evaluation(
  d: DeploymentCore, eval_result: RunResult, metadata_result: RunResult, evaluated_on: string | null, drv_result: RunResult | null = null, job_id: number | null = null,
): Evaluation {
  const evaluation = d.evaluation();
  evaluation.evaluated_epoch = d.now();
  const out = eval_result.stdout.trim();
  if (eval_result.exit_code === 0 && out !== "") {
    const target = out.split("\n").pop()!.trim();
    if (target !== evaluation.target) evaluation.target_found_by = job_id;
    evaluation.target = target;
    const drv = drv_result?.exit_code === 0 ? drv_result.stdout.trim() : "";
    evaluation.target_drv = is_derivation(drv) ? drv : null;
    evaluation.eval_error = null;
    evaluation.eval_unreachable = false;
  } else {
    evaluation.eval_error = clip(eval_result.stderr || eval_result.stdout, 400) || `nix eval exited ${eval_result.exit_code}`;
    evaluation.eval_unreachable = eval_result.exit_code === -1;
  }
  const metadata = metadata_result.exit_code === 0 ? parse_metadata(metadata_result.stdout) : null;
  if (metadata !== null) {
    evaluation.flake_revision = metadata.revision;
    evaluation.evaluated_on = evaluated_on;
    evaluation.flake_last_modified_epoch = metadata.last_modified_epoch;
    evaluation.oldest_input = metadata.oldest_input;
    evaluation.inputs_last_modified_epoch = metadata.inputs_last_modified_epoch;
    evaluation.metadata_error = null;
  } else {
    evaluation.metadata_error = clip(metadata_result.stderr || metadata_result.stdout, 400) || `nix flake metadata exited ${metadata_result.exit_code}`;
  }
  return evaluation;
}
