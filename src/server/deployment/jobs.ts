// Starting and following a deployment's jobs: what each job runs, launching it on the host agent_for names, keeping one
// that could not start in the history, following its run, and noting how a switch ended.

import { randomBytes } from "node:crypto";

import { built_store_path } from "../builds.ts";
import { busy_deployment_kinds } from "../host.ts";
import { build_translation } from "../live_builds.ts";
import { build_operation as cache_build_operation, parse_report } from "../nixos/attic.ts";
import { build_operation, switch_modes, type SwitchMode } from "../nixos/commands.ts";
import { pinned_flake } from "../nixos/flake.ts";
import { switch_job_operation } from "../nixos/switch.ts";
import { follow_job, launch_job, record_failed_job, type Followed, type Launched } from "../runs.ts";
import type { Job, JobKind, JobWithOutput } from "../store.ts";
import type { ActionId } from "../../shared/action_ids.ts";
import { command_marker_token, type Operation } from "../../shared/operations.ts";
import { job_host, learn_from_report, note_builds_ended, note_builds_started } from "../store_paths.ts";
import { serving_caches } from "./absences.ts";
import { build_host_gate } from "./build_gate.ts";
import { begin_host_deployment } from "./host_deployments.ts";
import type { DeploymentCore } from "./core.ts";

// The actions that run as a job of their own kind.
export type JobAction = Exclude<ActionId, "reboot">;

// Launches a job on the host agent_for names; parent_job_id names the job whose end started it, when one did.
export async function launch(
  d: DeploymentCore, kind: JobKind, operation: Operation, trigger: string, announce: boolean, parent_job_id: number | null = null,
): Promise<Launched> {
  const wake = kind !== "eval";
  // A job the host's collection and reboot wait for holds them off from before its run starts until its job is kept.
  const release = busy_deployment_kinds.includes(kind) ? d.host?.hold_for_deployment() ?? null : null;
  let launched: Launched;
  try {
    // A sleeping host is woken for any job but the periodic evaluation, which would keep it from ever sleeping.
    launched = await launch_job(d.store, d.agents, d.now, {
      owner: d.id, kind, noun: job_noun(kind), agent: d.agent_for(kind), operation, trigger, wake, parent_job_id, revision_id: launched_revision(d, kind),
    });
  } finally {
    release?.();
  }
  if (announce && launched.job_id !== null) d.store.add_event(d.id, d.now(), "info", `${capitalise(job_noun(kind))} started`);
  if (launched.job_id !== null) begin_host_deployment(d, launched.job_id, kind, trigger, launched_revision(d, kind));
  if (kind === "build" && launched.job_id !== null) note_build_started(d, launched.job_id, d.store.job(launched.job_id)?.agent ?? null);
  return launched;
}

// Notes in system_builds that a Build started building the evaluated system on its host, when the evaluation names it.
export function note_build_started(d: DeploymentCore, job_id: number, agent: string | null): void {
  const system = d.evaluated_system();
  if (system !== null) note_builds_started(d.store, job_id, d.host_name(agent), [{ out_path: system.target, drv_path: system.drv }], d.now());
}

// Launches a job, holding a build's host from other builds until its job names the run.
export function launch_guarded(
  d: DeploymentCore, kind: JobKind, operation: Operation, trigger: string, announce: boolean, parent_job_id: number | null = null,
): Promise<{ job_id: number | null; error: string; unreachable: boolean }> {
  if (kind !== "build") return launch(d, kind, operation, trigger, announce, parent_job_id);
  return build_host_gate.hold(d.host_name(d.agent_for("build")), () => launch(d, kind, operation, trigger, announce, parent_job_id));
}

// Keeps a job that could not start in the history, with why.
export function record_failed_launch(d: DeploymentCore, kind: JobKind, operation: Operation, trigger: string, error: string, parent_job_id: number | null = null): number {
  const job_id = record_failed_job(d.store, d.now, {
    owner: d.id, kind, noun: job_noun(kind), agent: d.agent_for(kind), operation, trigger, parent_job_id, revision_id: launched_revision(d, kind),
  }, error);
  begin_host_deployment(d, job_id, kind, trigger, launched_revision(d, kind));
  note_switch_end(d, kind, `Could not start the ${job_noun(kind)}: ${error}`);
  return job_id;
}

// The kinds of job fixed at the revision last evaluated, which they build or activate the system of.
const revision_kinds: JobKind[] = ["build", "switch", "boot", "test", "dry-activate", "diff"];

// The revision a job of this kind works on when it starts: the one last evaluated for a build or switch fixed at it,
// and none for an evaluation, which names the revision it read once it has read it, or a rollback, which activates an
// older generation.
export function launched_revision(d: DeploymentCore, kind: JobKind): number | null {
  return revision_kinds.includes(kind) ? d.evaluated_revision_id() : null;
}

// Keeps the revision a switch or test failed at, with why, or forgets the last failure once one succeeds.
export function note_switch_end(d: DeploymentCore, kind: JobKind, failure: string | null): void {
  if (kind !== "switch" && kind !== "test") return;
  const evaluation = d.evaluation();
  if (failure === null) delete evaluation.switch_failure;
  // The system a succeeded switch runs is the next reading's, built from the revision it was evaluated at.
  if (failure === null && kind === "switch") evaluation.flake_system = { system: null, revision: evaluation.flake_revision };
  if (failure !== null) evaluation.switch_failure = { revision: evaluation.flake_revision, reason: failure };
  d.store.save_evaluation(d.id, evaluation);
}

// Follows the job's run; one whose noun is given notes in the history when it could not be read.
export function follow(d: DeploymentCore, job: Job, noun: string | null): Promise<Followed> {
  const timeout_in_seconds = job.kind === "eval" ? d.settings.eval_timeout : null;
  return follow_job(d.store, d.agents, job, d.now, { noun, timeout_in_seconds, translate: build_translation(d.store, job, d.now) });
}

export function operation_for(d: DeploymentCore, kind: JobAction): Operation {
  if (kind === "build") return deployment_build_operation(d);
  // Each switch has its own token, naming the folder its watchdog and X-Nix share on the host.
  return switch_job_operation(d.evaluated_settings(), kind, randomBytes(8).toString("hex"));
}

// What a build runs: its cache's build, which pushes what it built, at the commit last evaluated, else at the deployment's pin.
// When no building cache handles it directly, a serving cache with a push_command on the same build host pushes inline
// at the end of the build run rather than waiting for a second push job.
export function deployment_build_operation(d: DeploymentCore): Operation {
  const building = d.building_cache();
  const settings = d.evaluated_settings();
  const evaluated = d.evaluated_system();
  if (building !== null) return cache_build_operation({ ...building.cache.settings, flake: settings.flake }, building.name, evaluated?.drv ?? null);
  const host = d.host_name(d.agent_for("build"));
  const inline_push = serving_caches(d).find((cache) => cache.settings.push_command !== null && cache.host_names().includes(host))?.settings.push_command ?? null;
  return build_operation(settings, d.attribute(), evaluated, inline_push);
}

// ── An update's candidate ────────────────────────────────────────────────────

// What a flake's update with check_update "build" builds the deployment's system with, at the candidate commit the update
// left on a branch: one Build of it, a child of the update, on the host the deployment builds on (see Flake's Update
// builds).
export interface CandidateBuilder {
  // The deployment's id, the target the Build names.
  id: string;
  // The agent the Build runs on now, the server's own for null, and that host's name.
  agent(): string | null;
  host_name(agent: string | null): string;
  // The deployment's build_priority, which orders the Builds waiting for a host.
  priority(): number;
  // What the Build runs, or null when the deployment's flake cannot be fixed at a commit.
  operation(commit: string): Operation | null;
  // Keeps what a finished Build built, as the deployment's own Build does, so the landed revision's build finds it.
  ended(job: JobWithOutput): void;
}

export function candidate_builder(d: DeploymentCore): CandidateBuilder {
  return {
    id: d.id,
    agent: () => d.agent_for("build"),
    priority: () => d.settings.build_priority,
    host_name: (agent) => d.host_name(agent),
    operation: (commit) => candidate_build_operation(d, commit),
    ended: (job) => candidate_build_ended(d, job),
  };
}

// The deployment's Build at the commit, as deployment_build_operation builds the commit last evaluated: its cache's build,
// which pushes what it built, else a build of its own, rooted apart from the deployment's own build so the system it
// runs or switches to next keeps its garbage-collector root. Null when the flake cannot be fixed at a commit.
export function candidate_build_operation(d: DeploymentCore, commit: string): Operation | null {
  const settings = d.effective_settings();
  const flake = pinned_flake(d.settings.flake, commit);
  if (flake === null) return null;
  const building = d.building_cache();
  if (building !== null) return cache_build_operation({ ...building.cache.settings, flake }, building.name);
  const operation = build_operation({ ...settings, flake }, d.attribute(), null);
  return { ...operation, root_link: operation.root_link === null ? null : `${operation.root_link}.update` };
}

// Keeps how a candidate's Build ended for the system it built on its host in system_builds and, for a cache's build,
// what it found of the cache; the caches serving the deployment then push what it built.
function candidate_build_ended(d: DeploymentCore, job: JobWithOutput): void {
  const report = parse_report(job.output, command_marker_token(job.command));
  const store_path = report.targets.get(d.attribute() ?? "")?.target ?? built_store_path(job.output);
  const host = job_host(job, d.agents.own_host);
  note_builds_ended(d.store, job, host, [{ store_path, succeeded: job.state === "succeeded" }], d.now());
  const building = d.building_cache();
  if (building !== null && report.targets.size > 0) learn_from_report(d.store, building.cache.settings, job, host, report, d.now());
  for (const cache of serving_caches(d)) void cache.reconcile();
}

// The store path a build job made, read from a cache's build report or from what nix printed.
export function built_by(d: DeploymentCore, job: JobWithOutput): string | null {
  return parse_report(job.output, command_marker_token(job.command)).targets.get(d.attribute() ?? "")?.target ?? built_store_path(job.output);
}

export function is_switch_kind(kind: JobKind): kind is SwitchMode {
  return (switch_modes as string[]).includes(kind);
}

// What the history and events call a job of this kind.
export function job_noun(kind: JobKind): string {
  const nouns: Partial<Record<JobKind, string>> = {
    collect: "collection", "next-boot": "next boot", boot: "switch for the next boot", test: "test switch", "dry-activate": "dry activation",
    diff: "closure diff",
  };
  return nouns[kind] ?? kind;
}

export function capitalise(word: string): string {
  return word.charAt(0).toUpperCase() + word.slice(1);
}
