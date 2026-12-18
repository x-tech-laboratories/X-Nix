// A switch that waits on what it depends on before its own run starts, kept in the evaluation's switch_wait.
//
// Built on the switching host, a switch runs nixos-rebuild at once. Built elsewhere, as direct_on says, it is a job with
// no run yet and moves through steps, each cycle advancing it:
//
//   build  waits while another system builds on the build host (see build_gate.ts), then starts a Build there and
//          follows it (step_job_id), copying its output into the switch's job. A system a cache serving the deployment
//          holds already (its cache entry is present) skips the build and goes to the push step at once.
//   push   once the build made the evaluated system on another host, waits up to push_wait_in_seconds for it to reach
//          the cache, checked from the switching host.
//   then   start_switch gives the job its run, which fetches and activates exactly that store path, and switch_wait is
//          cleared; from then on the job is followed like any other.
//
// The wait ends early, its job failed and switch_wait cleared, when the build fails or makes another system than the
// evaluation named (end_wait, refuse_built), when a person stops it (Deployment.stop_before_start), when a new action
// takes its place (preempt_wait, whose build carries on for that action), or when a newer revision naming another system
// supersedes one an automatic switch or a fleet run started (superseding.ts).

import { randomBytes } from "node:crypto";

import { cache_holds_operation, nix, type SwitchMode } from "../nixos/commands.ts";
import { is_store_path } from "../nixos/closure.ts";
import { switch_job_operation, watch_token } from "../nixos/switch.ts";
import { fail_unstarted, new_run_id, start_run, track_wake } from "../runs.ts";
import { output_cut_line, type Job } from "../store.ts";
import type { ActionId } from "../../shared/action_ids.ts";
import type { ActionOutcome, SwitchWait } from "../../shared/api_types.ts";
import { operation_of, quote_markers, unfetchable_exit_code, with_marker_token, type Operation, type SwitchSource } from "../../shared/operations.ts";
import { held_by_cache, serving_caches } from "./absences.ts";
import { build_host_gate, deployment_waiter } from "./build_gate.ts";
import { begin_host_deployment } from "./host_deployments.ts";
import type { DeploymentCore } from "./core.ts";
import { sync_pending } from "./evaluation.ts";
import { built_by, capitalise, deployment_build_operation, job_noun, launch_guarded, launched_revision, note_switch_end } from "./jobs.ts";
import { built_refusal } from "./refusals.ts";

const cache_check_timeout_in_seconds = 60;
// How long a switch waits for a system built on another host to reach the cache.
const push_wait_in_seconds = 900;

// Starts a switch as a job that runs what it depends on first, or answers null when the switch can start at once; it
// follows the build already running when given one, as when it takes the place of another switch, and names
// parent_job_id as the job that started it.
export async function wait_for_dependencies(
  d: DeploymentCore, kind: SwitchMode, operation: Operation, trigger: string, building: number | null = null, parent_job_id: number | null = null,
): Promise<ActionOutcome | null> {
  const step = d.build_step();
  if (step === null) return null;
  const run_id = new_run_id(d.id, kind, d.now());
  const job_id = d.store.create_job({
    deployment_id: d.id, kind, command: JSON.stringify(operation), agent: d.agent_for(kind), run_id, trigger, started_epoch: d.now(), parent_job_id,
    revision_id: launched_revision(d, kind),
  });
  save_wait(d, { job_id, step, step_job_id: building, target: null, since_epoch: d.now() });
  begin_host_deployment(d, job_id, kind, trigger, launched_revision(d, kind));
  const words = step_words(d, d.evaluation().switch_wait!);
  await advance_wait(d, d.store.job(job_id)!, d.evaluation().switch_wait!);
  const job = d.store.job(job_id)!;
  const noun = job_noun(kind);
  if (job.state === "failed") return { ok: false, message: job.error ?? `Could not start the ${noun}`, job_id };
  const started = trigger === "automatic" ? `Automatic ${noun}` : capitalise(noun);
  d.store.add_event(d.id, d.now(), "info", `${started} started; ${words.first} first`);
  return { ok: true, message: `${capitalise(words.first)} first; the ${noun} starts once ${words.until}`, job_id };
}

// What a switch does first in this step, and what it waits for, as its event and answer say.
function step_words(d: DeploymentCore, waiting: SwitchWait): { first: string; until: string } {
  if (waiting.step === "build") return { first: `building on ${d.host_name(d.agent_for("build"))}`, until: "it is built" };
  return { first: "waiting for the system to reach the cache", until: "it is there" };
}

// Moves a waiting switch along: starts its step once it can, follows it, and starts the switch's own run once nothing is left.
export async function advance_wait(d: DeploymentCore, job: Job, waiting: SwitchWait): Promise<void> {
  if (d.store.job(job.id)?.state !== "running") return save_wait(d, null);
  if (waiting.step === "build") return advance_build(d, job, waiting);
  if (waiting.step === "push") return advance_push(d, job, waiting);
  // A switch from before every action built where direct_on says may still wait on a step no switch takes now.
  return end_wait(d, job, `X-Nix no longer waits on the cache this way (${waiting.step}); switch again`);
}

// Builds where direct_on says, once no other build runs there, then switches once the system the build pushed reaches the cache.
async function advance_build(d: DeploymentCore, job: Job, waiting: SwitchWait): Promise<void> {
  if (waiting.step_job_id === null) {
    // A system a serving cache holds already needs no build; the push step checks that the switching host can fetch it.
    const target = d.evaluated_system()?.target ?? null;
    const held = target === null ? null : held_by_cache(d, target);
    if (held !== null) {
      d.store.append_output(job.id, `The ${held.cache_id} cache holds ${target} already, so nothing is built\n`);
      save_wait(d, { job_id: job.id, step: "push", step_job_id: null, target, since_epoch: d.now() });
      return advance_push(d, job, d.evaluation().switch_wait!);
    }
    const host = d.host_name(d.agent_for("build"));
    const blocker = build_host_gate.blocker(d.store, host, d.agents.own_host, deployment_waiter(d, d.settings.job_poll));
    if (blocker !== null) return d.store.set_progress(job.id, `Waiting to build on ${host}: ${blocker}`);
    // The build a switch starts for itself is its child.
    const launched = await launch_guarded(d, "build", deployment_build_operation(d), job.trigger, false, job.id);
    if (launched.job_id === null) return end_wait(d, job, `Could not start the build: ${launched.error}`);
    save_wait(d, { ...waiting, step_job_id: launched.job_id });
    const where = d.host_name(d.store.job(launched.job_id)!.agent);
    d.store.append_output(job.id, `Building on ${where} first, job #${launched.job_id}\n`);
    return d.store.set_progress(job.id, `Building on ${where}`);
  }
  const build = d.store.job(waiting.step_job_id);
  if (build === null) return end_wait(d, job, "The build is gone from the history");
  // A build taken over from an earlier switch is older than this switch's job, so only the switch follows it.
  if (build.state === "running" && d.running_job()?.id !== build.id) {
    await d.poll_job(build);
    // A build that ended has moved the switch on already.
    const polled = d.store.job(build.id)!;
    if (polled.state === "running") d.store.set_progress(job.id, `Building on ${d.host_name(polled.agent)}${polled.progress ? `: ${polled.progress}` : ""}`);
    return;
  }
  copy_step_output(d, job, waiting, build);
  const where = d.host_name(build.agent);
  if (build.state === "running") return d.store.set_progress(job.id, `Building on ${where}${build.progress ? `: ${build.progress}` : ""}`);
  if (build.state === "failed") return end_wait(d, job, `The build on ${where} failed: ${build.error}`);
  const built = built_by(d, build) ?? waiting.target;
  if (built === null) return end_wait(d, job, `The build on ${where} finished without naming the system it built`);
  if (d.same_host(build.agent, job.agent)) return start_switch(d, job, built);
  save_wait(d, { job_id: job.id, step: "push", step_job_id: null, target: built, since_epoch: d.now() });
  return advance_push(d, job, d.evaluation().switch_wait!);
}

// Waits for a system built on another host to reach the cache, as a store watcher there pushes it.
async function advance_push(d: DeploymentCore, job: Job, waiting: SwitchWait): Promise<void> {
  const target = waiting.target!;
  const refusal = built_refusal(target, d.evaluation().target);
  if (refusal !== null) return refuse_built(d, job, refusal);
  const checker = d.agents.pick([job.agent, ...d.build_agents()], false);
  const holds = await cache_holds(d, target, checker).catch(() => "absent" as const);
  if (holds === "held") {
    for (const cache of serving_caches(d)) d.store.set_cache_entry(cache.id, target, "present", job.id, d.now());
    d.store.append_output(job.id, "The cache holds the system; switching\n");
    return start_switch(d, job, target);
  }
  const where = d.host_name(checker);
  const waited = d.now() - waiting.since_epoch >= push_wait_in_seconds;
  // A host answers from a miss it cached before the push until its narinfo-cache-negative-ttl runs out.
  if (holds === "unfetchable") {
    if (!waited) return d.store.set_progress(job.id, `${target} is in the cache, but ${where} cannot fetch all of it yet; it may still hold a miss from before the push`);
    return end_wait(d, job, `${target} reached the cache, but ${where} could not fetch all of it; check its substituters and narinfo-cache-negative-ttl, and switch again`);
  }
  if (!waited) return d.store.set_progress(job.id, `Waiting for ${target} to reach the cache`);
  return end_wait(d, job, `${target} was built but never reached the cache; push it there, as attic watch-store does, and switch again`);
}

// Whether the cache holds the system and the host can fetch all of it, the cache holds it but the host cannot, or neither.
export async function cache_holds(d: DeploymentCore, target: string, host: string | null = d.agent_for("switch")): Promise<"held" | "unfetchable" | "absent"> {
  const result = await d.agents.get(host).run(cache_holds_operation(d.settings, target), { timeout_in_seconds: cache_check_timeout_in_seconds });
  if (result.exit_code === 0) return "held";
  return result.exit_code === unfetchable_exit_code ? "unfetchable" : "absent";
}

// The evaluated system, when the switching host builds its own system and already holds it, can fetch all of it from
// the cache, as once a cache's Build all built and pushed it, or holds the derivation the evaluation named, as when it
// evaluated it itself; null when the switch must evaluate and build the flake with nixos-rebuild. Activating the known
// path, or building the known derivation, spares the host a second evaluation of the whole flake.
export async function known_target(d: DeploymentCore): Promise<KnownTarget | null> {
  if (d.settings.target_host !== null || d.settings.build_host !== null || d.build_step() !== null) return null;
  const target = d.evaluation().target;
  if (target === null || !is_store_path(target) || sync_pending(d)) return null;
  const host = d.agent_for("switch");
  const settings = d.effective_settings();
  const holds = async (path: string) => (await d.agents.get(host).run({ kind: "programs", steps: [{ argv: [...nix(settings), "path-info", path], quiet: true }] }, {
    timeout_in_seconds: cache_check_timeout_in_seconds,
  }).catch(() => null))?.exit_code === 0;
  if (await holds(target)) return { target, drv: null };
  const drv = d.evaluated_system()?.drv ?? null;
  if (drv !== null && await holds(drv)) return { target, drv };
  if (settings.cache_url === null) return null;
  return (await cache_holds(d, target, host).catch(() => "absent" as const)) === "held" ? { target, drv: null } : null;
}

// The evaluated system a switch takes without evaluating the flake, and the derivation it builds it from when the host
// does not hold it yet.
export interface KnownTarget {
  target: string;
  drv: string | null;
}

// A switch that fetches and activates the known system, as a switch built on another host does, or builds its derivation first.
export function known_target_operation(d: DeploymentCore, kind: SwitchMode, known: KnownTarget): Operation {
  return switch_job_operation(d.effective_settings(), kind, randomBytes(8).toString("hex"), known.target, known.drv, switch_source(d));
}

// Where the system a switch takes was evaluated from: the flake fixed at the commit evaluated, and its attribute.
export function switch_source(d: DeploymentCore): SwitchSource {
  const settings = d.evaluated_settings();
  return { flake: settings.flake, attribute: d.attribute(), nix: nix(settings) };
}

// What a switch's output says about the known system it takes.
export function known_target_note(known: KnownTarget): string {
  return known.drv === null
    ? `${known.target} is already built; switching to it without evaluating the flake again\n`
    : `Building ${known.drv}, the derivation the evaluation named, and switching to ${known.target} without evaluating the flake again\n`;
}

// Starts the waiting switch's own run, fetching and activating the store path its build made.
async function start_switch(d: DeploymentCore, job: Job, target: string): Promise<void> {
  const refusal = built_refusal(target, d.evaluation().target);
  if (refusal !== null) return refuse_built(d, job, refusal);
  const token = watch_token(job.command) ?? randomBytes(8).toString("hex");
  let operation: Operation;
  try {
    operation = with_marker_token(switch_job_operation(d.effective_settings(), job.kind as SwitchMode, token, target, null, switch_source(d)));
  } catch (error) {
    return end_wait(d, job, `Could not prepare the ${job_noun(job.kind)}: ${(error as Error).message}`);
  }
  save_wait(d, null);
  d.store.set_command(job.id, JSON.stringify(operation));
  const command = d.store.job(job.id)!.command;
  let waking: Promise<void> | null;
  try {
    ({ waking } = await start_run(d.agents, job.agent, job.run_id!, operation_of(command)!));
  } catch (error) {
    fail_unstarted(d.store, d.now, d.id, job.id, job_noun(job.kind), (error as Error).message);
    // A fleet's later stages wait on the outcome, so the switch is failed at this revision.
    note_switch_end(d, job.kind, `Could not start the ${job_noun(job.kind)}: ${(error as Error).message}`);
    return;
  }
  d.store.set_progress(job.id, "Switching");
  if (waking !== null) {
    track_wake(d.store, job.id, job.agent ?? d.agents.own_host, waking, d.now, (error) => {
      d.store.add_event(d.id, d.now(), "error", `Could not start the ${job_noun(job.kind)}: ${error}`);
    });
  }
}

// Fails a waiting switch whose build did not make the evaluated system, and evaluates again.
function refuse_built(d: DeploymentCore, job: Job, reason: string): void {
  end_wait(d, job, `${reason}; nothing was activated, so evaluate and switch again`);
  d.request_evaluation();
}

// The build a switch still building first follows, while it runs.
export function waiting_build(d: DeploymentCore): number | null {
  const waiting = d.evaluation().switch_wait;
  if (waiting?.step !== "build" || waiting.step_job_id === null) return null;
  return d.store.job(waiting.step_job_id)?.state === "running" ? waiting.step_job_id : null;
}

// Ends a switch still building first, so a new action runs in its place; its build carries on for that action to take over.
export function preempt_wait(d: DeploymentCore, action: ActionId, building: number | null): void {
  const waiting = d.evaluation().switch_wait;
  const job = waiting === undefined ? null : d.store.job(waiting.job_id);
  if (job === null || job.state !== "running") return;
  save_wait(d, null);
  const reason = `A ${job_noun(action)} took its place before it started${building === null ? "" : `, taking over its build #${building}`}`;
  d.store.append_output(job.id, `${reason}\n`);
  d.store.finish_job(job.id, "superseded", null, reason, d.now());
  d.store.add_event(d.id, d.now(), "info", `${capitalise(job_noun(job.kind))} #${job.id} ended: ${reason.toLowerCase()}`);
}

// Fails a switch whose steps never brought the system, before its run started.
function end_wait(d: DeploymentCore, job: Job, reason: string): void {
  save_wait(d, null);
  d.store.append_output(job.id, `${reason}\n`);
  d.store.finish_job(job.id, "failed", null, reason, d.now());
  d.store.add_event(d.id, d.now(), "error", `${capitalise(job_noun(job.kind))} failed: ${reason}`);
  note_switch_end(d, job.kind, reason);
}

// Shows in the switch's job what its step's job printed since the last poll, ending its last line once the step is done.
export function copy_step_output(d: DeploymentCore, job: Job, waiting: SwitchWait, step: Job & { output: string }): void {
  // A step's output shorter than what was copied had its middle cut, so copying goes on from the cut line.
  const cut_at = step.output.indexOf(output_cut_line);
  const resumed = cut_at === -1 ? 0 : cut_at + output_cut_line.length;
  const copied = (waiting.copied ?? 0) > step.output.length ? resumed : waiting.copied ?? 0;
  // A running step's last line may not have ended yet, so only whole lines are shown until it is done.
  const until = step.state === "running" ? step.output.lastIndexOf("\n") + 1 : step.output.length;
  if (until <= copied) return;
  // The step's marker lines were read with its own token, so copied ones are quoted and never read as the switch's.
  const text = quote_markers(step.output.slice(copied, until));
  d.store.append_output(job.id, text.endsWith("\n") ? text : `${text}\n`);
  save_wait(d, { ...waiting, copied: until });
}

export function save_wait(d: DeploymentCore, waiting: SwitchWait | null): void {
  const evaluation = d.evaluation();
  if (waiting === null) delete evaluation.switch_wait;
  else evaluation.switch_wait = waiting;
  d.store.save_evaluation(d.id, evaluation);
}
