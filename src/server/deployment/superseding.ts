// Superseding: with cancel_superseded and no pin, a newer revision of the flake stops the evaluation, Build, or
// automatic switch still building, that it made stale, and evaluates the new revision. A stopped Build is kept in the
// evaluation's superseded_build and starts again once that evaluation is in; a stopped automatic switch is found due
// again by it. A switch's activation, a push, a switch someone asked for and a fleet run's Build are never stopped, and
// once max_supersede_delay has passed since the first job a chain stopped, one runs to its end (see supersede.ts).

import { format_duration } from "@x-tech-laboratories/x-app/durations";

import { short_revision } from "../nixos/flake.ts";
import type { Job } from "../store.ts";
import { job_commit, note_kept, stop_superseded, superseded_reason } from "../supersede.ts";
import type { SwitchWait } from "../../shared/api_types.ts";
import type { DeploymentCore } from "./core.ts";
import { sync_pending } from "./evaluation.ts";
import { hold_build } from "./held_build.ts";
import { launch_guarded, operation_for, record_failed_launch } from "./jobs.ts";
import { save_wait, waiting_build } from "./switch_wait.ts";

export async function supersede(d: DeploymentCore, revision: string): Promise<void> {
  if (!d.settings.cancel_superseded || d.pin() !== null) return;
  const evaluating = d.store.running_job(d.id, ["eval"]);
  if (evaluating !== null && await stop_if_superseded(d, evaluating, revision)) d.request_evaluation();
  const waiting = d.evaluation().switch_wait;
  if (waiting !== undefined) return supersede_wait(d, waiting, revision);
  const job = d.running_job();
  // A fleet run follows its own job to judge its stage, so a Build it started runs to its end.
  if (job === null || job.kind !== "build" || d.evaluation().held_build === job.id || job.trigger.startsWith("fleet ")) return;
  if (!(await stop_if_superseded(d, job, revision))) return;
  const evaluation = d.evaluation();
  evaluation.superseded_build = { trigger: job.trigger, revision, since_epoch: d.now() };
  d.store.save_evaluation(d.id, evaluation);
  d.request_evaluation();
}

// Ends an automatic switch still building first together with its build, so the new revision's evaluation switches.
async function supersede_wait(d: DeploymentCore, waiting: SwitchWait, revision: string): Promise<void> {
  const switching = d.store.job(waiting.job_id);
  const building = waiting_build(d);
  if (switching?.state !== "running" || switching.trigger !== "automatic" || building === null) return;
  if (!(await stop_if_superseded(d, d.store.job(building)!, revision))) return;
  save_wait(d, null);
  const reason = `${superseded_reason(revision)} before its build finished`;
  d.store.append_output(switching.id, `${reason}\n`);
  d.store.finish_job(switching.id, "failed", null, reason, d.now());
  d.store.add_event(d.id, d.now(), "info", `Automatic switch #${switching.id} ended: ${reason.toLowerCase()}`);
  const evaluation = d.evaluation();
  evaluation.auto_switch_target = null;
  d.store.save_evaluation(d.id, evaluation);
  d.request_evaluation();
}

async function stop_if_superseded(d: DeploymentCore, job: Job, revision: string): Promise<boolean> {
  const verdict = d.supersessions.verdict(job, revision, d.settings.max_supersede_delay, d.now(), job_commit(d.store, job));
  if (verdict === "limit") note_kept(d.store, job, d.now(), format_duration(d.settings.max_supersede_delay));
  if (verdict !== "stop" || !(await stop_superseded(d.store, d.agents, job, revision, d.now))) return false;
  d.supersessions.stopped(job, d.now());
  return true;
}

// Whether a superseded Build may start again: the evaluation has read its revision, or ended since it was stopped.
export function rebuild_due(d: DeploymentCore): boolean {
  const evaluation = d.evaluation();
  const rebuild = evaluation.superseded_build;
  if (rebuild === undefined || sync_pending(d)) return false;
  return evaluation.flake_revision === rebuild.revision || (evaluation.evaluated_epoch ?? 0) > rebuild.since_epoch;
}

export async function rebuild_superseded(d: DeploymentCore): Promise<void> {
  const evaluation = d.evaluation();
  const { trigger } = evaluation.superseded_build!;
  delete evaluation.superseded_build;
  d.store.save_evaluation(d.id, evaluation);
  const held = hold_build(d, trigger);
  if (held !== null) return d.store.add_event(d.id, d.now(), "info", `Build of the new revision waits: ${held.blocker}`);
  const operation = operation_for(d, "build");
  const launched = await launch_guarded(d, "build", operation, trigger, false);
  if (launched.job_id === null) record_failed_launch(d, "build", operation, trigger, launched.error);
  else d.store.add_event(d.id, d.now(), "info", `Build started again at ${short_revision(d.evaluation().flake_revision)}`);
}
