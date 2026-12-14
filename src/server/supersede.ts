// Superseding by revision: the one rule set that decides which running job a newer revision of its flake has made
// stale, applied by every deployment and cache to its own jobs on each of its cycles (deployment/superseding.ts and
// Cache.supersede_jobs), against its target revision R2: a deployment's target revision, or the newest revision on the
// flake's branch for a cache. Each job knows the revision it works on, so no owner keeps a wait of its own: what R2's
// evaluations say is read from the evaluations table every time.
//
//   1. A running evaluation, or a cache's check, of a revision older than R2 is stopped at once.
//   2. A running build or push of an older revision is kept until R2's evaluation has ended for every deployment that
//      needs one of the store paths it makes, and is stopped then only when none of those paths is any deployment's
//      target: so a build of a system that did not change, or one another deployment still targets, runs on. A failed
//      evaluation keeps it, and so does a path no evaluation names (one of a cache's own targets) or a switch waiting on
//      the build that is not itself stopped.
//   3. A switch of an older revision still waiting on its build or its push (one an automatic switch or a fleet run
//      started) is stopped once R2's evaluation for its deployment names another system, and so is one whose own run
//      is still in its build phase (its pre-switch checks, building on the host itself or its fetch, and its pre-switch
//      checks again after that): its agent is asked to stop it through the switch's gate, which the switch takes
//      before it begins to change the host, so the stop either comes first or is refused. A run that has said nothing of a build phase (an older agent) or has gone past
//      it is never stopped, and neither is a switch a person asked for.
//   4. A stopped job ends "Superseded by revision …", naming the revision on the job, which nothing reads as a failure;
//      what it was doing is absent again, at R2, and the owners' absences start it from there.
//
// A job is older than R2 when its revision is placed earlier on the branch or was abandoned; a job whose revision is not
// known yet and that follows the branch's head (a cache's check) is older when it started before R2 was seen. With
// cancel_superseded off, or for a pinned deployment, nothing is stopped. Once newer revisions of a flake have kept
// stopping one kind of job for max_supersede_delay, counted from when the first job of the chain started, the job
// judged then runs to its end; the chain, and the job it kept, are kept in the store (`supersede_chains`), so a restart
// neither resets nor forgets them. A deployment switching automatically then targets that job's revision until its host
// runs it (landing_revision in deployment/targets.ts), and catches up afterwards.

// ── Imports ──────────────────────────────────────────────────────────────────

import { format_duration } from "@x-tech-laboratories/x-app/durations";

import type { AgentPool } from "./agents/agent.ts";
import type { DeploymentCore } from "./deployment/core.ts";
import { revision_driven, target_evaluation } from "./deployment/targets.ts";
import { short_revision } from "./nixos/flake.ts";
import { stop_switch_operation, switch_verdict as switch_run_verdict } from "./nixos/switch.ts";
import type { FlakeRevision, Job, Store } from "./store.ts";
import { command_marker_token } from "../shared/operations.ts";

// ── Revisions ────────────────────────────────────────────────────────────────

// The commit a job's flake is pinned at, or null when it follows the branch head.
export function job_revision(command: string): string | null {
  return /[?&]rev=([0-9a-f]{40})\b/.exec(command)?.[1] ?? null;
}

// The kept revision of the flake a job works on: the one it names, else the one its command is pinned at; null when
// neither is kept.
export function revision_of(store: Store, flake_id: string, job: Job): FlakeRevision | null {
  if (job.revision_id !== null) {
    const named = store.revision(job.revision_id);
    return named?.flake_id === flake_id ? named : null;
  }
  const commit = job_revision(job.command);
  return commit === null ? null : store.revision_by_commit(flake_id, commit);
}

// Whether `revision` is older than `target`: placed earlier on the branch, or taken off it by a force push.
export function older(revision: FlakeRevision, target: FlakeRevision): boolean {
  if (revision.id === target.id) return false;
  if (revision.abandoned) return true;
  return revision.position !== null && target.position !== null && revision.position < target.position;
}

// Whether a job works on a revision older than `target`. A job following the branch's head whose revision is not known
// yet, as a cache's check until it has read the flake, is older when it started before the target was seen; one that
// started in the same second may have read it already.
export function stale(store: Store, flake_id: string, job: Job, target: FlakeRevision): boolean {
  const revision = revision_of(store, flake_id, job);
  if (revision !== null) return older(revision, target);
  return job.revision_id === null && job_revision(job.command) === null && job.started_epoch < target.seen_epoch;
}

// ── Verdicts ─────────────────────────────────────────────────────────────────

// What a newer revision does to a running job: nothing, as it is not older or may not be stopped; stop it; wait for
// that revision's evaluations before deciding; or let it run on, saying why.
export type Verdict =
  | { kind: "current" }
  | { kind: "stop"; by: FlakeRevision }
  | { kind: "wait"; by: FlakeRevision }
  | { kind: "runs_on"; by: FlakeRevision; why: string };

// What a verdict reads: the flake, its revision R2 that supersedes, and every deployment of the server.
export interface Superseding {
  store: Store;
  flake_id: string;
  target: FlakeRevision;
  deployments: DeploymentCore[];
}

const current: Verdict = { kind: "current" };

// Rule 1: an evaluation, or a cache's check, of an older revision is stopped at once.
export function evaluation_verdict(s: Superseding, job: Job): Verdict {
  return stale(s.store, s.flake_id, job, s.target) ? { kind: "stop", by: s.target } : current;
}

// Rule 2: a build or push of an older revision making `paths` waits for R2's evaluations of every deployment that needs
// one of them (those whose evaluations name one, and `also`, such as the deployment that owns the build or those a
// cache serves), and is stopped only once none of them is any deployment's target.
export function build_verdict(s: Superseding, job: Job, paths: string[], also: DeploymentCore[] = []): Verdict {
  if (!stale(s.store, s.flake_id, job, s.target)) return current;
  const runs_on = (why: string): Verdict => ({ kind: "runs_on", by: s.target, why });
  if (paths.length === 0) return runs_on("the store paths it builds are not known");
  const waiting = s.deployments.find((d) => {
    const wait = d.evaluation().switch_wait;
    return wait?.step_job_id === job.id && s.store.job(wait.job_id)?.state === "running";
  });
  if (waiting !== undefined) return runs_on(`the switch #${waiting.evaluation().switch_wait!.job_id} of ${waiting.settings.name} waits on it`);
  const named = s.store.revisions_naming(paths);
  const naming = new Set([...named.values()].flat().map((revision) => revision.deployment_id));
  const needers = s.deployments.filter((d) => (naming.has(d.id) || also.includes(d)) && revision_driven(d));
  for (const d of needers) {
    const row = target_evaluation(d);
    if (row === null || row.state === "running") return { kind: "wait", by: s.target };
    if (row.state === "failed") return runs_on(`the evaluation of ${d.settings.name} at revision ${short_revision(s.store.revision(row.revision_id)?.commit ?? null)} failed`);
  }
  if (paths.some((path) => !named.has(path))) return runs_on("it builds a target no deployment evaluates");
  for (const d of s.deployments) {
    const target = target_of(d);
    if (target !== null && paths.includes(target)) return runs_on(`${d.settings.name} still targets ${target}`);
  }
  return { kind: "stop", by: s.target };
}

// Rule 3: a switch an automatic switch or a fleet run started, still waiting on its build or push before its own run,
// or whose own run is still in its build phase, is stopped once R2's evaluation for its deployment names another system
// than the one it switches to.
export function switch_verdict(s: Superseding, d: DeploymentCore, job: Job & { output?: string }): Verdict {
  if (job.trigger !== "automatic" && !job.trigger.startsWith("fleet ")) return current;
  const waiting = d.evaluation().switch_wait;
  const in_wait = waiting?.job_id === job.id;
  if (!in_wait && !still_building(s.store, job)) return current;
  if (!stale(s.store, s.flake_id, job, s.target)) return current;
  const named = job.revision_id === null ? null : s.store.revision_system(job.revision_id, d.id);
  // A switch whose run started activates what its host deployment names, which the stored target may have moved past.
  const system = named ?? (in_wait ? waiting.target ?? d.evaluation().target : s.store.running_host_deployments(d.id).find((row) => row.job_id === job.id)?.out_path ?? null);
  if (system === null) return { kind: "runs_on", by: s.target, why: "the system it switches to is not known" };
  const row = target_evaluation(d);
  if (row === null || row.state === "running") return { kind: "wait", by: s.target };
  const at = short_revision(s.target.commit);
  if (row.state === "failed") return { kind: "runs_on", by: s.target, why: `the evaluation of revision ${at} failed` };
  if (row.out_path === system) return { kind: "runs_on", by: s.target, why: `revision ${at} builds the same system` };
  return { kind: "stop", by: s.target };
}

// Whether a switch's own run says it is still in its build phase, before it begins to change the host.
export function still_building(store: Store, job: Job): boolean {
  if (job.run_id === null) return false;
  const output = store.job(job.id)?.output ?? "";
  return switch_run_verdict(output, command_marker_token(job.command)).building;
}

// The system a deployment targets now: its target revision's successful evaluation, else what its stored evaluation
// names, as for a deployment that does not evaluate per revision.
function target_of(d: DeploymentCore): string | null {
  const row = revision_driven(d) ? target_evaluation(d) : null;
  return row?.state === "succeeded" && row.out_path !== null ? row.out_path : d.evaluation().target;
}

// ── Chains ───────────────────────────────────────────────────────────────────

// Whether a job a verdict would stop is stopped, or runs to its end as its chain reached max_delay ("limit", answered
// once, when it becomes the kept job), or is the job kept already.
export function chain_verdict(store: Store, flake_id: string, job: Job, max_delay: number, now: number): "stop" | "kept" | "limit" {
  const chain = store.supersede_chain(flake_id, job.kind);
  if (chain?.kept_job_id === job.id) return "kept";
  // A job that started long after the last stop follows a quiet spell, so its chain starts afresh.
  const quiet = chain?.last_stop_epoch == null || job.started_epoch - chain.last_stop_epoch >= max_delay;
  const since = quiet ? job.started_epoch : chain!.since_epoch ?? job.started_epoch;
  if (now - since < max_delay) return "stop";
  store.save_supersede_chain({ flake_id, kind: job.kind, since_epoch: null, last_stop_epoch: null, kept_job_id: job.id, kept_revision_id: job.revision_id });
  return "limit";
}

// Notes that a job was stopped, extending its kind's chain.
export function note_stopped(store: Store, flake_id: string, job: Job, max_delay: number, now: number): void {
  const chain = store.supersede_chain(flake_id, job.kind);
  const quiet = chain?.last_stop_epoch == null || job.started_epoch - chain.last_stop_epoch >= max_delay;
  store.save_supersede_chain({
    flake_id, kind: job.kind, since_epoch: quiet ? job.started_epoch : chain!.since_epoch ?? job.started_epoch, last_stop_epoch: now,
    kept_job_id: chain?.kept_job_id ?? null, kept_revision_id: chain?.kept_revision_id ?? null,
  });
}

// ── Stopping ─────────────────────────────────────────────────────────────────

// How the reason of a job a newer revision stopped begins.
export const superseded_prefix = "Superseded by revision";

export function superseded_reason(revision: string): string {
  return `${superseded_prefix} ${short_revision(revision)}`;
}

// Ends a superseded job at once, naming the revision that superseded it, so its owner never reads it as a failure.
export function end_superseded(store: Store, job: Job, by: FlakeRevision, reason: string, now: number): void {
  store.append_output(job.id, `${reason}; stopped so the new revision runs in its place\n`);
  store.finish_job(job.id, "failed", null, reason, now);
  store.set_superseded_by(job.id, by.id);
  store.add_event(job.deployment_id, now, "info", `Job #${job.id} (${job.kind}) stopped: ${reason.toLowerCase()}`);
}

// Stops a switch still in its build phase: its agent takes the switch's gate first, so the switch never begins to change
// the host, then its run is stopped and the job ends. Answers false, leaving the job alone, when the agent refuses, as
// the switch has taken its gate already, or cannot be asked.
export async function stop_building_switch(store: Store, agents: AgentPool, job: Job, by: FlakeRevision, now: () => number): Promise<boolean> {
  const token = command_marker_token(job.command);
  if (token === null) return false;
  const reason = superseded_reason(by.commit);
  let gated;
  try {
    gated = await agents.get(job.agent).run(stop_switch_operation(token, `${reason} before it began to change the host`), { timeout_in_seconds: gate_timeout_in_seconds });
  } catch {
    // An agent that cannot be reached leaves the switch to go on.
    return false;
  }
  if (gated.exit_code !== 0) {
    store.add_event(job.deployment_id, now(), "info", `Switch #${job.id} was not stopped: it had begun to change the host`);
    return false;
  }
  // Its gate is taken, so it can no longer activate anything; its run is stopped, or ends by itself at its gate.
  if (await stop_superseded(store, agents, job, by, now)) return true;
  if (store.job(job.id)?.state === "running") end_superseded(store, job, by, `${reason} before it began to change the host`, now());
  return true;
}

// How long asking an agent to take a switch's gate may take.
const gate_timeout_in_seconds = 60;

// Stops a superseded job's run and ends the job; answers false, leaving the job alone, when its run is still waiting on
// its host or ended before the stop reached it.
export async function stop_superseded(store: Store, agents: AgentPool, job: Job, by: FlakeRevision, now: () => number): Promise<boolean> {
  const run_id = job.run_id;
  if (run_id === null || agents.is_starting(run_id)) return false;
  const reason = superseded_reason(by.commit);
  try {
    const run = await agents.stop(job.agent, run_id, reason);
    if (run.state !== "stopped") return false;
  } catch {
    // An agent that cannot be reached, or will not stop the run, leaves the job alone, as false says.
    return false;
  } finally {
    agents.stopped_by(run_id, true);
  }
  end_superseded(store, job, by, reason, now());
  // A build superseded is no failure of its systems, so they count as never tried.
  store.forget_running_system_builds(job.id);
  return true;
}

// What an owner passes to settle a verdict on one of its jobs.
export interface Settling {
  store: Store;
  flake_id: string;
  max_delay: number;
  now: number;
  // The reason last noted in the history for each job let run on, so each is noted once.
  noted: Map<number, string>;
}

// Acts on a verdict: notes once why a job runs on, and stops one the verdict stops unless its chain keeps it, answering
// whether `stop` stopped it.
export async function settle_verdict(s: Settling, job: Job, verdict: Verdict, stop: (by: FlakeRevision) => Promise<boolean>): Promise<boolean> {
  if (verdict.kind === "current" || verdict.kind === "wait") return false;
  if (verdict.kind === "runs_on") {
    if (s.noted.get(job.id) !== verdict.why) s.store.add_event(job.deployment_id, s.now, "info", `Job #${job.id} (${job.kind}) runs on: ${verdict.why}`);
    s.noted.set(job.id, verdict.why);
    return false;
  }
  const chained = chain_verdict(s.store, s.flake_id, job, s.max_delay, s.now);
  if (chained === "limit") {
    s.store.add_event(job.deployment_id, s.now, "info", `Job #${job.id} (${job.kind}) runs to its end: newer revisions have superseded its kind for ${format_duration(s.max_delay)}`);
  }
  if (chained !== "stop" || !(await stop(verdict.by))) return false;
  note_stopped(s.store, s.flake_id, job, s.max_delay, s.now);
  return true;
}
