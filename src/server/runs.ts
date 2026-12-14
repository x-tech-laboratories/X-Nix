// Follows a job's long run on its agent: copies its new output into the job, and finishes the job once the run has ended.

// ── Imports ──────────────────────────────────────────────────────────────────

import { randomBytes } from "node:crypto";

import { format_duration } from "@x-tech-laboratories/x-app/durations";
import { follow_run, type Followed, type RunSink } from "@x-tech-laboratories/x-app/server/runs";

import { AgentError, StoppedBeforeStart, type AgentPool, type LongRun } from "./agents/agent.ts";
import { kept_awake_job } from "./agents/wake.ts";
import { timed_out_exit_code } from "./nixos/commands.ts";
import { rollback_signal_operation, switch_verdict, watch_token } from "./nixos/switch.ts";
import { command_marker_token, innermost, operation_of, with_marker_token, type Operation } from "../shared/operations.ts";
import type { Job, JobKind, Store } from "./store.ts";
import type { AgentRunView } from "../shared/api_types.ts";
export type { AgentRunView } from "../shared/api_types.ts";

// ── Following ────────────────────────────────────────────────────────────────

export type { Followed };

// Turns a piece of a run's output into what the job keeps; ended is set once with nothing more to come.
export type Translate = (job: Job, chunk: string, ended: boolean) => string;

// Copies the run's new output into the job and finishes the job once the run has ended; `describe` names a failing exit
// code its owner knows better, such as a timeout, and `translate` rewrites output such as nix's structured log. A run
// someone stopped fails as stopped by them, whatever its exit code.
//
// A run that succeeded leaves its job running, with no run of its own, when `goes_on` says the job goes on past it.
export async function follow(
  store: Store, agents: AgentPool, job: Job, now: () => number, describe: (exit_code: number) => string | null = () => null, translate: Translate | null = null,
  goes_on: ((job_id: number) => boolean) | null = null,
): Promise<Followed> {
  // A run still waiting on its host to wake has nothing to read yet.
  if (agents.is_starting(job.run_id)) return { outcome: "running", error: "" };
  const sink: RunSink = {
    append_output: (text, next_offset) => store.append_output(job.id, text, next_offset ?? null),
    finish: (state, exit_code, error) => {
      const by = agents.stopped_by(job.run_id!, true);
      if (by === null && state === "succeeded" && goes_on?.(job.id) === true) store.detach_run(job.id);
      else if (by === null) store.finish_job(job.id, state, exit_code, error, now());
      else store.finish_job(job.id, "failed", exit_code, `Stopped by ${by}`, now());
    },
  };
  const followed = await follow_run(agents.get(job.agent), job.run_id!, job.output_offset, sink, {
    describe, translate: translate === null ? undefined : (chunk, ended) => translate(job, chunk, ended),
  });
  if (followed.outcome !== "unreachable") {
    unreadable_follows.delete(job.run_id!);
    return followed;
  }
  return (await finish_unreadable(agents, job, sink, describe, followed.error)) ?? followed;
}

// What a job's owner names when following its run: the noun its history uses, how long the run may take before its
// timeout ends it, and how to describe other exit codes and translate output, as follow takes them.
export interface FollowJob {
  // Null when the owner notes an unreadable run itself.
  noun: string | null;
  timeout_in_seconds?: number | null;
  describe?: (exit_code: number) => string | null;
  translate?: Translate | null;
  // Whether a job whose run succeeded goes on past it, as follow takes it.
  goes_on?: ((job_id: number) => boolean) | null;
}

// Follows the job's run as follow does, noting in its owner's history when the run could not be read.
export async function follow_job(store: Store, agents: AgentPool, job: Job, now: () => number, options: FollowJob): Promise<Followed> {
  const timeout = options.timeout_in_seconds ?? null;
  const describe = (exit_code: number) => (timeout !== null && exit_code === timed_out_exit_code ? `Timed out after ${format_duration(timeout)}` : (options.describe?.(exit_code) ?? null));
  const followed = await follow(store, agents, job, now, describe, options.translate ?? null, options.goes_on ?? null);
  if (followed.outcome === "unreachable" && options.noun !== null) store.add_event(job.deployment_id, now(), "warning", `Could not poll the running ${options.noun}: ${followed.error}`);
  return followed;
}

// How many follows in a row may fail to read a run the agent lists as ended before its job is finished without it.
export const unreadable_follows_limit = 5;

// The follows in a row that could not read an ended run, by run id.
const unreadable_follows = new Map<string, number>();

// Finishes a job whose run has ended but whose poll keeps failing, such as one whose output file is gone or shorter
// than what the job already holds, as the agent's list of runs tells; null while the run still runs, the agent cannot
// be reached, or the failures have not yet come unreadable_follows_limit times in a row, so the job is followed again.
async function finish_unreadable(agents: AgentPool, job: Job, sink: RunSink, describe: (exit_code: number) => string | null, poll_error: string): Promise<Followed | null> {
  let run: LongRun | undefined;
  try {
    run = (await agents.get(job.agent).runs()).find((candidate) => candidate.run_id === job.run_id);
  } catch {
    // An agent that cannot be reached is asked again on the next follow.
    return null;
  }
  if (run === undefined || run.state === "running") {
    unreadable_follows.delete(job.run_id!);
    return null;
  }
  const failures = (unreadable_follows.get(run.run_id) ?? 0) + 1;
  unreadable_follows.set(run.run_id, failures);
  if (failures < unreadable_follows_limit) return null;
  unreadable_follows.delete(run.run_id);
  const ending = run.exit_code === null ? "The run ended without writing an exit code" : run.exit_code === 0 ? null : (describe(run.exit_code) ?? `Exited with status ${run.exit_code}`);
  const error = `${ending ?? "The run ended"}, but its output could not be read: ${poll_error}`;
  try {
    sink.append_output(`${error}\n`);
    sink.finish("failed", run.exit_code, error);
  } catch (write_error) {
    // The job is followed again, and its failure is written to the server's log rather than lost.
    console.error(`Could not finish job #${job.id}, whose run ended unreadable: ${write_error instanceof Error ? write_error.message : String(write_error)}`);
    return null;
  }
  try {
    await agents.get(job.agent).forget(job.run_id!);
  } catch {
    // The job is finished, and a run folder left on the agent does no harm.
  }
  return { outcome: "ended", error };
}

// ── Stopping ─────────────────────────────────────────────────────────────────

export interface StopOutcome {
  ok: boolean;
  message: string;
  job_id: number | null;
  // Set when the job was a guarded switch whose watchdog had started, and whose watchdog was told to roll back rather than the run stopped.
  rolling_back?: boolean;
}

// How long the agent has to deliver a rollback signal.
const signal_timeout_in_seconds = 60;

// A stopped guarded switch whose watchdog was told to roll back, and when it is stopped outright should it still run.
interface RollingBack {
  store: Store;
  agents: AgentPool;
  job_id: number;
  by: string;
  deadline_epoch: number;
}

// The stopped guarded switches still rolling back, by run id, as run ids are unique across stores.
const rolling_back = new Map<string, RollingBack>();

// Stops a running job's long run on its agent, waiting for its processes to end, and the job's owner finishes it on its
// next cycle; a guarded switch whose watchdog has started has its watchdog told to roll back instead, and is stopped outright only when that signal fails or no outcome comes within the watchdog's window.
export async function stop_job(store: Store, agents: AgentPool, job_id: number, by: string, now: () => number): Promise<StopOutcome> {
  const job = store.job(job_id);
  if (job === null) return { ok: false, message: "No such job", job_id: null };
  const refuse = (message: string): StopOutcome => ({ ok: false, message, job_id });
  if (job.state !== "running") return refuse(`Job #${job_id} has already ended`);
  if (job.run_id === null) return refuse(`Job #${job_id} has no run to stop`);
  if (agents.call_off(job.run_id, by)) {
    store.add_event(job.deployment_id, now(), "warning", `${by} stopped job #${job_id} (${job.kind}) before its host woke`);
    return { ok: true, message: `Stopped job #${job_id} before it started`, job_id };
  }
  const pending = rolling_back.get(job.run_id);
  if (pending !== undefined && now() < pending.deadline_epoch) {
    return refuse(`Job #${job_id} is rolling back, as ${pending.by} asked; it is stopped outright if no outcome has come by ${new Date(pending.deadline_epoch * 1000).toISOString()}`);
  }
  const guarded = pending === undefined ? guarded_window(job.command, job.output) : null;
  const window = guarded?.seconds ?? null;
  if (guarded !== null) {
    const when = guarded.activated ? "after it activated" : "under its watchdog";
    const signalled = await signal_rollback(agents, job.agent, watch_token(job.command)!, `Stopped by ${by} ${guarded.activated ? "after the activation" : "before the activation ended"}`);
    if (signalled === null) {
      const deadline_epoch = now() + guarded.seconds;
      rolling_back.set(job.run_id, { store, agents, job_id, by, deadline_epoch });
      setTimeout(() => void stop_overdue_rollbacks(() => Math.max(now(), deadline_epoch)), guarded.seconds * 1000).unref();
      store.append_output(job_id, `${by} stopped the switch ${when}; told its watchdog to roll back, and the job ends with its outcome\n`);
      store.add_event(job.deployment_id, now(), "warning", `${by} stopped job #${job_id} (${job.kind}) ${when}; its watchdog rolls the host back`);
      return {
        ok: true, job_id, rolling_back: true,
        message: `Job #${job_id} ${guarded.activated ? "had activated" : "was switching"} under its watchdog, so the watchdog was told to roll back; the job ends with its outcome, or is stopped outright after ${guarded.seconds} seconds`,
      };
    }
    store.append_output(job_id, `Could not tell the watchdog to roll back (${signalled}), so the run is stopped outright\n`);
  }
  return hard_stop(store, agents, job, by, now, window === null ? "" : "; its watchdog could not be told to roll back, so nothing will roll the host back");
}

// Stops outright every stopped guarded switch still running past its watchdog's window, forgetting those that ended.
export async function stop_overdue_rollbacks(now: () => number): Promise<void> {
  for (const [run_id, pending] of rolling_back) {
    const job = pending.store.job(pending.job_id);
    if (job === null || job.state !== "running") {
      rolling_back.delete(run_id);
      continue;
    }
    if (now() < pending.deadline_epoch) continue;
    rolling_back.delete(run_id);
    pending.store.append_output(job.id, "No outcome came from the watchdog in its window, so the run is stopped outright\n");
    await hard_stop(pending.store, pending.agents, job, pending.by, now, "; its watchdog gave no outcome in its window");
  }
}

// How long a guarded switch whose watchdog has started, without an outcome yet, may take to end once its watchdog is told
// to roll back, in seconds, and whether it had activated; null for any other job. A switch stopped before its activation
// ends is rolled back too, since stopping its run could leave the host half switched: the switch skips an activation
// it has not begun, and its watchdog waits for one under way to end before it rolls back.
function guarded_window(command: string, output: string): { seconds: number; activated: boolean } | null {
  if (watch_token(command) === null) return null;
  const operation = operation_of(command);
  const inner = operation === null ? null : innermost(operation);
  if (inner?.kind !== "switch" || !inner.watch) return null;
  const verdict = switch_verdict(output, command_marker_token(command));
  if (!(verdict.watching || verdict.activated) || verdict.outcome !== null) return null;
  // The run waits this long for the watchdog's outcome after the activation, which bounds the rollback too.
  return { seconds: inner.watch.activation_timeout + inner.watch.confirm_window + 120, activated: verdict.activated };
}

// Tells a guarded switch's watchdog to roll back, answering null once it has, or why it could not.
async function signal_rollback(agents: AgentPool, host: string | null, token: string, reason: string): Promise<string | null> {
  try {
    const result = await agents.get(host).run(rollback_signal_operation(token, reason), { timeout_in_seconds: signal_timeout_in_seconds });
    return result.exit_code === 0 ? null : (result.stderr || result.stdout).trim().slice(0, 200) || `status ${result.exit_code}`;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

// Stops the run itself, ending every process in its unit; a guarded switch's watchdog runs in a unit of its own and lives on.
async function hard_stop(store: Store, agents: AgentPool, job: Job, by: string, now: () => number, note: string): Promise<StopOutcome> {
  const job_id = job.id;
  const refuse = (message: string): StopOutcome => ({ ok: false, message, job_id });
  let run: LongRun;
  try {
    run = await agents.stop(job.agent, job.run_id!, by);
  } catch (error) {
    return refuse(`Could not stop job #${job_id}: ${error instanceof Error ? error.message : String(error)}`);
  }
  // A run that ended on its own before the stop reached it keeps its own outcome, which its owner records on its next poll.
  if (run.state !== "stopped") {
    agents.stopped_by(job.run_id!, true);
    return refuse(`Job #${job_id} had already ended before it could be stopped; it shows its outcome once its next poll reads it`);
  }
  store.add_event(job.deployment_id, now(), "warning", `${by} stopped job #${job_id} (${job.kind})${note}`);
  return { ok: true, message: `Stopped job #${job_id}${note}`, job_id };
}

// ── A host's runs ────────────────────────────────────────────────────────────

// Every long run a host's agent holds, newest first; reaching the agent does not wake its host.
export async function agent_runs(store: Store, agents: AgentPool, host: string): Promise<AgentRunView[]> {
  const runs = await agents.get(host).runs();
  return runs.sort((a, b) => b.started_epoch - a.started_epoch).map((run) => {
    const job = store.job_by_run(run.run_id);
    return { ...run, job: job === null ? null : { id: job.id, deployment_id: job.deployment_id, kind: job.kind, state: job.state } };
  });
}

// Stops one run on a host: as stop_job when a running job follows it, else at once on the agent.
export async function stop_agent_run(store: Store, agents: AgentPool, host: string, run_id: string, by: string, now: () => number): Promise<StopOutcome> {
  const job = store.job_by_run(run_id);
  if (job !== null && job.state === "running") return stop_job(store, agents, job.id, by, now);
  try {
    const run = await agents.get(host).stop(run_id);
    if (run.state !== "stopped") return { ok: false, message: `The run ${run_id} had already ended`, job_id: null };
  } catch (error) {
    return { ok: false, message: `Could not stop the run ${run_id}: ${error instanceof Error ? error.message : String(error)}`, job_id: null };
  }
  return { ok: true, message: `Stopped the run ${run_id}`, job_id: null };
}

// Removes an ended run's folder from a host; one a running job still follows is left for the job to finish.
export async function forget_agent_run(store: Store, agents: AgentPool, host: string, run_id: string): Promise<StopOutcome> {
  const job = store.job_by_run(run_id);
  if (job !== null && job.state === "running") return { ok: false, message: `Job #${job.id} still follows the run ${run_id}`, job_id: job.id };
  try {
    await agents.get(host).forget(run_id);
  } catch (error) {
    return { ok: false, message: `Could not remove the run ${run_id}: ${error instanceof Error ? error.message : String(error)}`, job_id: null };
  }
  return { ok: true, message: `Removed the run ${run_id}`, job_id: null };
}

// ── Starting ─────────────────────────────────────────────────────────────────

// What a launch answers: the new job, or why its run could not start and whether that was for its agent being away.
export interface Launched {
  job_id: number | null;
  error: string;
  unreachable: boolean;
}

// A job to launch: its owner, kind and the noun its history names it by, the agent to run it on, and its operation,
// which gets a marker token of its own that the job keeps in its command.
export interface LaunchRequest {
  owner: string;
  kind: JobKind;
  noun: string;
  agent: string | null;
  operation: Operation;
  trigger: string;
  stdin?: string | null;
  // Whether a sleeping host is woken for the run.
  wake?: boolean;
  run_id?: string;
  // The job whose end started this one, as an update starts a check; none for a person, a schedule or a push.
  parent_job_id?: number | null;
  // The flake revision the job works on, when known at its launch, such as the evaluated revision a build is fixed at.
  revision_id?: number | null;
  // The one target of its owner the job acts on, such as the configuration a cache's Build builds.
  target?: string | null;
}

// A run id of its own for a job of this kind, unique across the agent's runs.
export function new_run_id(owner: string, kind: string, now: number): string {
  return `${owner}-${kind}-${now}-${randomBytes(3).toString("hex")}`;
}

// Starts a job's run and keeps the job, which shows its host waking until the run starts; a run that cannot start
// leaves no job, and the caller decides whether to keep one with record_failed_job.
export async function launch_job(store: Store, agents: AgentPool, now: () => number, request: LaunchRequest): Promise<Launched> {
  const { owner, kind, agent, trigger } = request;
  const run_id = request.run_id ?? new_run_id(owner, kind, now());
  const operation = with_marker_token(request.operation);
  let waking: Promise<void> | null;
  try {
    ({ waking } = await start_run(agents, agent, run_id, operation, request.stdin ?? null, request.wake ?? true));
  } catch (error) {
    return { job_id: null, error: error_text(error), unreachable: error instanceof AgentError && error.unreachable };
  }
  const job_id = store.create_job({
    deployment_id: owner, kind, command: JSON.stringify(operation), agent, run_id, trigger, started_epoch: now(), parent_job_id: request.parent_job_id ?? null,
    revision_id: request.revision_id ?? null, target: request.target ?? null,
  });
  if (waking !== null) {
    track_wake(store, job_id, agent ?? agents.own_host, waking, now, (error) => store.add_event(owner, now(), "error", `Could not start the ${request.noun}: ${error}`));
  }
  return { job_id, error: "", unreachable: false };
}

// Keeps a job whose run could not start in the history, failed with why, answering its id.
export function record_failed_job(store: Store, now: () => number, request: Omit<LaunchRequest, "stdin" | "wake" | "run_id">, error: string): number {
  const job_id = store.create_job({
    deployment_id: request.owner, kind: request.kind, command: JSON.stringify(request.operation), agent: request.agent, run_id: null, trigger: request.trigger, started_epoch: now(),
    parent_job_id: request.parent_job_id ?? null, revision_id: request.revision_id ?? null, target: request.target ?? null,
  });
  fail_unstarted(store, now, request.owner, job_id, request.noun, error);
  return job_id;
}

// Fails a job whose run could not start, with why, in its output and its owner's history.
export function fail_unstarted(store: Store, now: () => number, owner: string, job_id: number, noun: string, error: string): void {
  store.append_output(job_id, `${error}\n`);
  store.finish_job(job_id, "failed", null, "The job could not be started", now());
  store.add_event(owner, now(), "error", `Could not start the ${noun}: ${error}`);
}

function error_text(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// Starts a job's long run, kept awake on a host that sleeps, at once or after a wake it answers with.
export async function start_run(
  agents: AgentPool, host: string | null, run_id: string, operation: Operation, stdin: string | null = null, wake = true,
): Promise<{ waking: Promise<void> | null }> {
  const waking = wake && agents.can_wake(host);
  // Only a host this job wakes turns its screen back off, never one someone may be using.
  const running = agents.keeps_awake(host) ? kept_awake_job(operation, waking ? agents.screen_off(host) : null) : operation;
  if (waking) return { waking: agents.start_when_awake(host, run_id, running, stdin) };
  await agents.get(host).start(run_id, running, { stdin });
  return { waking: null };
}

// Shows a job as waking its host until its run starts, and fails it with why when the run never does; a job stopped
// while it waited fails as stopped, and stop_job has already noted that in the history.
export function track_wake(
  store: Store, job_id: number, host: string, waking: Promise<void>, now: () => number, on_failure: (error: string) => void = () => {},
): void {
  store.set_progress(job_id, `Waking ${host}`);
  waking.catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    store.append_output(job_id, `${message}\n`);
    if (error instanceof StoppedBeforeStart) {
      store.finish_job(job_id, "failed", null, `Stopped by ${error.by}`, now());
      return;
    }
    store.finish_job(job_id, "failed", null, "The job could not be started", now());
    on_failure(message);
  });
}
