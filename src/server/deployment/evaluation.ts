// Evaluating the deployment's system from its flake: when an evaluation is due, starting and following one as a long run
// that also reads `nix flake metadata`, or taking the target the cache that evaluates for this deployment found, and
// folding either into the stored evaluation.

import type { RunResult } from "../agents/agent.ts";
import type { Cache } from "../cache.ts";
import type { FlakeReading } from "../flake.ts";
import { eval_operation, split_eval_output } from "../nixos/commands.ts";
import { local_path, parse_metadata } from "../nixos/flake.ts";
import type { Job } from "../store.ts";
import type { Evaluation } from "../../shared/api_types.ts";
import { command_marker_token, is_derivation } from "../../shared/operations.ts";
import { clip } from "../../shared/text.ts";
import type { DeploymentCore } from "./core.ts";
import { follow, launch } from "./jobs.ts";

// How long a deployment whose flake is read unchanged goes without evaluating again, in case something outside the flake changed.
export const unchanged_eval_interval_in_seconds = 86_400;

export function due_for_evaluation(d: DeploymentCore): boolean {
  if (d.evaluating_cache() !== null) return false;
  if (d.force_eval) return true;
  const evaluation = d.evaluation();
  if (evaluation.evaluated_epoch === null) return true;
  // A failed evaluation waits only retry_interval, so a fix is seen soon.
  const failed = evaluation.eval_error !== null || evaluation.metadata_error !== null;
  const age = d.now() - evaluation.evaluated_epoch;
  if (age < (failed ? d.settings.retry_interval : d.settings.eval_interval)) return false;
  return failed || age >= unchanged_eval_interval_in_seconds || !flake_unchanged_since(d, evaluation);
}

// Whether the deployment waits on a fresh evaluation before its drift can be trusted.
export function sync_pending(d: DeploymentCore): boolean {
  return d.running_evaluation() !== null || due_for_evaluation(d);
}

// Whether the flake's own reading, taken after the evaluation, still finds the revision it evaluated, and the same
// thing would be evaluated, so evaluating again would only find the same target. An update or a push that changes the
// flake asks for an evaluation of its own.
function flake_unchanged_since(d: DeploymentCore, evaluation: Evaluation): boolean {
  if (d.settings.flake_id === null || local_path(d.settings.flake) !== null || evaluation.flake_revision === null) return false;
  if (evaluation.evaluated_operation !== JSON.stringify(eval_operation(d.effective_settings(), d.attribute()))) return false;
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
  evaluation.evaluated_epoch = reading.evaluated_epoch;
  // A row saved before the cache's check evaluated deployments has no eval_error at all.
  const eval_error = row.eval_error ?? null;
  if (eval_error !== null) {
    evaluation.eval_error = `${cache.settings.name} cache: ${eval_error}`;
    evaluation.eval_unreachable = false;
  } else if (row.target !== null) {
    if (row.target !== evaluation.target) evaluation.target_drv = null;
    evaluation.target = row.target;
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

// Starts the evaluation, answering with a failed evaluation if it could not start.
export async function launch_evaluation(d: DeploymentCore): Promise<Evaluation | null> {
  d.force_eval = false;
  const operation = eval_operation(d.effective_settings(), d.attribute());
  const launched = await launch(d, "eval", operation, "schedule", false);
  if (launched.job_id !== null) {
    d.store.save_evaluation(d.id, { ...d.evaluation(), evaluated_operation: JSON.stringify(operation) });
    return null;
  }
  const failure: RunResult = { exit_code: launched.unreachable ? -1 : 1, stdout: "", stderr: `Could not start the evaluation: ${launched.error}` };
  return fold_evaluation(d, failure, failure, d.agent_for("eval"));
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
  return fold_evaluation(d, parts.eval, parts.metadata, job.agent, parts.drv);
}

// Folds an evaluation and the flake metadata into the stored state, keeping the last good values of a half that failed.
function fold_evaluation(d: DeploymentCore, eval_result: RunResult, metadata_result: RunResult, evaluated_on: string | null, drv_result: RunResult | null = null): Evaluation {
  const evaluation = d.evaluation();
  evaluation.evaluated_epoch = d.now();
  const out = eval_result.stdout.trim();
  if (eval_result.exit_code === 0 && out !== "") {
    evaluation.target = out.split("\n").pop()!.trim();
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
