// Superseding: with cancel_superseded and no pin, a newer revision of the flake stops the evaluation it made stale at
// once, and evaluates the new revision. A running Build, or an automatic switch still building, is kept until the new
// revision's evaluation for this deployment ends (`superseding` in the stored evaluation, stepped beside the job): it
// is stopped then only when the new revision names another system, so a build of a system that is still the target is
// never thrown away; a failed evaluation of the new revision keeps it too. A stopped Build is kept in the evaluation's
// superseded_build and starts again at once, as its revision is evaluated; a stopped automatic switch is found due again
// by that evaluation. A switch's activation, a push, a switch someone asked for and a fleet run's Build are never
// stopped, and once max_supersede_delay has passed since the first job a chain stopped, one runs to its end (see
// supersede.ts). A build whose system another deployment still targets is shared, and runs on until none needs it.

import { format_duration } from "@x-tech-laboratories/x-app/durations";

import { short_revision } from "../nixos/flake.ts";
import type { Job } from "../store.ts";
import { job_commit, note_kept, stop_superseded, superseded_reason } from "../supersede.ts";
import type { Evaluation } from "../../shared/api_types.ts";
import type { DeploymentCore } from "./core.ts";
import { sync_pending } from "./evaluation.ts";
import { hold_build } from "./held_build.ts";
import { launch_guarded, operation_for, record_failed_launch } from "./jobs.ts";
import { evaluated_operation, evaluation_attempts, operation_hash } from "./targets.ts";
import { save_wait, waiting_build } from "./switch_wait.ts";

type Superseding = NonNullable<Evaluation["superseding"]>;

export async function supersede(d: DeploymentCore, revision: string): Promise<void> {
  if (!d.settings.cancel_superseded || d.pin() !== null) return;
  const evaluating = d.store.running_job(d.id, ["eval"]);
  if (evaluating !== null && await stop_if_superseded(d, evaluating, revision)) {
    d.store.forget_running_evaluation(evaluating.id);
    d.request_evaluation();
  }
  const job = supersedable(d);
  if (job === null || job_commit(d.store, job) === revision) return;
  // The job waits for the new revision's evaluation; a later revision moves what it waits for.
  const evaluation = d.evaluation();
  const out_path = evaluation.superseding?.job_id === job.id ? evaluation.superseding.out_path : built_system(d, job, evaluation);
  evaluation.superseding = { revision, job_id: job.id, out_path, since_epoch: d.now() };
  d.store.save_evaluation(d.id, evaluation);
  d.request_evaluation();
}

// The running job a newer revision may supersede: a Build, or an automatic switch still building first, whose build is
// what is stopped; a fleet run follows its own job to judge its stage, so a Build it started runs to its end.
function supersedable(d: DeploymentCore): Job | null {
  const waiting = d.evaluation().switch_wait;
  if (waiting !== undefined) {
    const switching = d.store.job(waiting.job_id);
    const building = waiting_build(d);
    return switching?.state === "running" && switching.trigger === "automatic" && building !== null ? switching : null;
  }
  const job = d.running_job();
  if (job === null || job.kind !== "build" || d.evaluation().held_build === job.id || job.trigger.startsWith("fleet ")) return null;
  return job;
}

// The system a running Build or switch makes: its revision's evaluation, else the target it was started for.
function built_system(d: DeploymentCore, job: { revision_id: number | null }, evaluation: Evaluation): string | null {
  const row = job.revision_id === null ? null : d.store.revision_evaluation(job.revision_id, d.id, operation_hash(evaluated_operation(d)));
  return row?.out_path ?? evaluation.switch_wait?.target ?? evaluation.target;
}

// Whether a job waits for a newer revision's evaluation to say whether it is stopped, which then runs beside it.
export function superseding_waits(d: DeploymentCore): boolean {
  return d.evaluation().superseding !== undefined;
}

// The system the newer revision's evaluation for this deployment named, null when it failed, or undefined while it has
// not ended. It is the revision's row in the evaluations table, or for a revision not kept there the first evaluation
// that ended after the job began to wait.
function newer_system(d: DeploymentCore, superseding: Superseding): string | null | undefined {
  const flake_id = d.settings.flake_id;
  const revision = flake_id === null ? null : d.store.revision_by_commit(flake_id, superseding.revision);
  if (revision !== null) {
    const row = d.store.revision_evaluation(revision.id, d.id, operation_hash(evaluated_operation(d)));
    if (row?.state === "succeeded") return row.out_path;
    if (row?.state === "failed" && (row.attempts >= evaluation_attempts || (row.finished_epoch ?? 0) >= superseding.since_epoch)) return null;
    return undefined;
  }
  const evaluation = d.evaluation();
  if (d.force_eval || d.running_evaluation() !== null || (evaluation.evaluated_epoch ?? 0) < superseding.since_epoch) return undefined;
  return evaluation.eval_error === null ? evaluation.target : null;
}

// Once the newer revision's evaluation has ended, stops the job it waits on if that revision names another system, or
// lets it run on to its end when the system is the same or the evaluation failed.
export async function settle_superseding(d: DeploymentCore): Promise<void> {
  const evaluation = d.evaluation();
  const superseding = evaluation.superseding;
  if (superseding === undefined) return;
  const job = d.store.job(superseding.job_id);
  const still = supersedable(d);
  const system = still?.id === superseding.job_id ? newer_system(d, superseding) : null;
  if (system === undefined) return;
  delete evaluation.superseding;
  d.store.save_evaluation(d.id, evaluation);
  if (job === null || still?.id !== job.id) return;
  const at = short_revision(superseding.revision);
  // A build another deployment's target still needs is shared, so it is stopped only once none needs it.
  const sharer = superseding.out_path === null ? undefined : d.siblings().find((other) => other !== d && other.evaluation().target === superseding.out_path);
  if (system === null || system === superseding.out_path || sharer !== undefined) {
    const why = system === null ? `the evaluation of revision ${at} failed`
      : system === superseding.out_path ? `revision ${at} builds the same system` : `${sharer!.settings.name} still targets the system it builds`;
    d.store.add_event(d.id, d.now(), "info", `Job #${job.id} (${job.kind}) runs on: ${why}`);
    return;
  }
  if (job.kind === "build") return stop_build(d, job, superseding.revision);
  return stop_wait(d, job.id, superseding.revision);
}

// Stops a superseded Build, keeping it to start again from the new revision, which is evaluated already.
async function stop_build(d: DeploymentCore, job: Job, revision: string): Promise<void> {
  if (!(await stop_if_superseded(d, job, revision))) return;
  const evaluation = d.evaluation();
  evaluation.superseded_build = { trigger: job.trigger, revision, since_epoch: d.now() };
  d.store.save_evaluation(d.id, evaluation);
}

// Ends an automatic switch still building first together with its build, so the new revision's evaluation switches.
async function stop_wait(d: DeploymentCore, switch_id: number, revision: string): Promise<void> {
  const switching = d.store.job(switch_id)!;
  const building = waiting_build(d)!;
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
