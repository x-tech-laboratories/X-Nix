// The shapes the server keeps and answers its page with, which the server and the page both name.

import type { AgentStatus } from "@x-tech-laboratories/x-app-agent/server/agents/hub";

import type { LongRun } from "./agent_protocol.ts";

import type { ActionId, CacheActionId, FleetActionId, MediaFormat, metric_names } from "./action_ids.ts";
import type { Boot, BuildProduct, Profile } from "./facts.ts";
import type { PlannedPath } from "./build_plan.ts";

// ── Settings ───────────────────────────────────────────────────────────────────

export type Status = "online" | "info" | "unavailable" | "warning" | "failed";

// Where Build and a switch build: on the host it switches, on the server, or on the first of the ranked hosts that is there.
export type DirectOn = "host" | "server" | "ranked";

// ── Jobs, events, builds and samples ───────────────────────────────────────────

export const event_levels = ["info", "warning", "error"] as const;
export type EventLevel = (typeof event_levels)[number];

export const job_kinds = [
  "eval", "update", "build", "switch", "boot", "test", "dry-activate", "rollback", "diff", "reboot", "collect", "check", "build-target",
  "build-all", "push", "next-boot", "install", "media", "land",
] as const;
export type JobKind = (typeof job_kinds)[number];

// How a job ended, or that it still runs. A job a person stopped ends stopped, and one newer work made stale (a newer
// revision, or a person's newer action taking its place) ends superseded; neither is a failure.
export const job_states = ["running", "succeeded", "failed", "stopped", "superseded"] as const;
export type JobState = (typeof job_states)[number];

export interface Job {
  id: number;
  deployment_id: string;
  kind: JobKind;
  command: string;
  // The host whose agent runs it; the server's own when null.
  agent: string | null;
  run_id: string | null;
  state: JobState;
  exit_code: number | null;
  error: string | null;
  // The last line it printed, shown while it runs.
  progress: string | null;
  // A build's live progress as JSON, read from nix's structured log; null for any other job.
  live: string | null;
  // How many bytes of the run's output have been copied into the job.
  output_offset: number;
  // How long the job's output is, in characters as JavaScript counts them, and how many times its middle was cut, which
  // moves what follows; a page that reads the output from where it left off starts again when the count changes.
  output_length: number;
  output_cuts: number;
  // What started it: a person, a schedule, or an automatic switch.
  trigger: string;
  started_epoch: number;
  finished_epoch: number | null;
  // The force started job it is frozen for, or null while it runs freely.
  frozen_by: number | null;
  // The job whose end started it, such as the update a check evaluates or the check a Build all builds after; null when
  // a person, a schedule or a push started it, or its parent was pruned.
  parent_job_id: number | null;
  // The flake revision the job works on (FlakeRevision.id): the one an evaluation or check read, the one a build or
  // switch is fixed at, the one an update produced; null when none is known, as for a reboot or a job kept before
  // revisions were recorded.
  revision_id: number | null;
  // The one target of its owner the job acts on, such as the configuration or installable a cache's Build or Push (each
  // Build of a Build all among them) builds or pushes; null for a job that acts on its owner as a whole.
  target: string | null;
  // What the job is for, as a page names it, which the server adds where it answers jobs; absent elsewhere, where a page
  // names the owner by its id.
  for?: JobFor;
}

// The owner a job is for, by kind and the name its page shows, and the deployment its target is the configuration of,
// when one the owner serves names it.
export interface JobFor {
  kind: "deployment" | "cache" | "flake" | "host" | "provision";
  name: string;
  target_deployment: { id: string; name: string } | null;
}

// A job as list_jobs gives it: context is set when it is listed only because a job the list holds descends from it
// (parents 1), though the list's own filter or limit would leave it out, such as a job older than the newest asked for.
export interface ListedJob extends Job {
  context?: true;
}

// A job another started, as the job it came from lists it.
export type JobLink = Pick<Job, "id" | "deployment_id" | "kind" | "state" | "trigger" | "started_epoch" | "finished_epoch" | "target" | "for">;

export interface JobWithOutput extends Job {
  output: string;
}

// A job with its output from a point on.
export interface JobWithOutputFrom extends JobWithOutput {
  // Where the output given starts in the job's whole output.
  output_from: number;
  // The jobs it started, oldest first.
  children: JobLink[];
  // The revision its revision_id names, or null.
  revision: FlakeRevision | null;
  // The newer revision whose arrival stopped it, or null when none did; absent from a server older than superseding by
  // revision.
  superseded_by?: FlakeRevision | null;
}

// How X-Nix learnt of a revision first: a read of the flake's metadata (or an evaluation's or a check's), an update's
// end, the head watcher seeing the flake's branch move, or a push webhook.
export const revision_sources = ["read", "update", "head_watch", "push"] as const;
export type RevisionSource = (typeof revision_sources)[number];

// One revision of a declared flake: a commit of the branch it follows, or for a flake with no commit, such as a path:
// flake, its narHash.
export interface FlakeRevision {
  id: number;
  flake_id: string;
  // The locked git commit, or the narHash of a flake that has none.
  commit: string;
  nar_hash: string | null;
  last_modified_epoch: number | null;
  // When the commit was made, as GitHub says, or the flake's lastModified for a git flake; null when not known.
  committed_epoch: number | null;
  // Its order on the followed branch, larger being newer; null for a revision not placed on the branch, such as a
  // commit only a pinned deployment evaluated.
  position: number | null;
  parent_commit: string | null;
  seen_epoch: number;
  seen_by: RevisionSource;
  // The job whose end or read found it, such as the update that produced it, or null.
  seen_by_job_id: number | null;
  // Set once a force push or a reset took it off the branch; it is then never newer than any revision still on it.
  abandoned: boolean;
}

// One stage of a revision's rollout across its flake's deployments and caches.
export const rollout_stage_states = ["done", "running", "blocked", "failed", "waiting", "skipped"] as const;
export type RolloutStageState = (typeof rollout_stage_states)[number];

export interface RolloutStage {
  done: number;
  total: number;
  running: number;
  failed: number;
  held: number;
  state: RolloutStageState;
  note: string;
  // Direct click-through to the running, failed or blocked job, host, cache or flake.
  job_id: number | null;
  href_kind: "job" | "host" | "cache" | "flake" | null;
  href_id: string | null;
}

// Live progress of a single flake revision from being recorded through evaluation, build, cache and switch.
export interface RevisionRollout {
  recorded: RolloutStage;
  evaluated: RolloutStage;
  built: RolloutStage;
  cached: RolloutStage;
  switched: RolloutStage;
}

// The latest revision rollout of one flake, as the Overview dashboard and /api/rollouts list it.
export interface FlakeRollout {
  flake_id: string;
  flake_name: string;
  revision: FlakeRevision;
  rollout: RevisionRollout;
}

// A revision as the flake's page lists it, with how many kept jobs work on it, how its deployments' evaluations of
// it stand, and its rollout progress across evaluation, build, cache and switch.
export interface FlakeRevisionView extends FlakeRevision {
  job_count: number;
  evaluations_succeeded: number;
  evaluations_failed: number;
  evaluations_running: number;
  rollout?: RevisionRollout;
}

export const evaluation_states = ["running", "succeeded", "failed"] as const;
export type EvaluationState = (typeof evaluation_states)[number];

// One deployment's evaluation of one revision, for one evaluation operation: the system it names once it succeeded.
export interface RevisionEvaluation {
  id: number;
  revision_id: number;
  deployment_id: string;
  // A hash of what else shapes the evaluation (the attribute, the nix it runs, the pin, eval_timeout), so a change of
  // any of them asks for a new evaluation of the same revision.
  operation_hash: string;
  state: EvaluationState;
  drv_path: string | null;
  out_path: string | null;
  // The job that evaluated it: the deployment's own evaluation, or the check of the cache that evaluates for it.
  job_id: number | null;
  error: string | null;
  // The failed attempts counted towards the retry cap; an evaluation whose host never answered is not counted.
  attempts: number;
  started_epoch: number;
  finished_epoch: number | null;
}

// An evaluation as the deployment's page lists it, with its revision's commit.
export interface RevisionEvaluationView extends RevisionEvaluation {
  commit: string;
}

// A deployment's evaluations per revision: the revision it targets, the operation hash it evaluates with now, and how
// "due" is decided: by the absence of the target revision's evaluation, or every eval_interval for a deployment whose
// revisions are found only by evaluating (a plain flake reference or a path: flake).
export interface DeploymentEvaluations {
  mode: "revision" | "interval";
  target: FlakeRevision | null;
  operation_hash: string | null;
  evaluations: RevisionEvaluationView[];
}

export const system_build_states = ["running", "succeeded", "failed"] as const;
export type SystemBuildState = (typeof system_build_states)[number];

// A system built, being built or failed to build on one host, keyed by its store path and that host, whatever revision
// or deployment asked for it, so two deployments or two revisions with the same system share it.
export interface SystemBuild {
  out_path: string;
  // The host it was built on, by its agent's name; the server's own for a build the server ran.
  builder_host: string;
  drv_path: string | null;
  state: SystemBuildState;
  // The job that built it, or the check that found it in that host's store; null when the job is gone from the history,
  // or when the host's probe found it running.
  job_id: number | null;
  error: string | null;
  // The failed attempts at building it there, which the retry back-off counts.
  attempts: number;
  started_epoch: number;
  finished_epoch: number | null;
}

// "unknown" is an entry the cache server's garbage collection may have removed, until the next check says.
export const cache_entry_states = ["present", "absent", "pushing", "failed", "unknown"] as const;
export type CacheEntryState = (typeof cache_entry_states)[number];

// Whether a cache holds a store path's whole closure.
export interface CacheEntry {
  cache_id: string;
  out_path: string;
  state: CacheEntryState;
  // The job that learnt it: the check, build or push that found the path present or absent, or the push now running.
  job_id: number | null;
  // Why the last push of it failed, while it is failed.
  error: string | null;
  // The failed pushes since it was last present, which the retry back-off counts.
  attempts: number;
  checked_epoch: number;
}

// A cache entry as the cache's page lists it: its target's name there, when one of its targets is that path, and the
// revisions whose evaluations name it, newest first.
export interface CacheEntryView extends CacheEntry {
  name: string | null;
  revisions: { id: number; commit: string; deployment_id: string }[];
}

// What a deployment's target revision has come to: its evaluation, the builds of its system and each serving cache's
// entry for it, with what the reconciler does next about it.
export interface DeploymentTarget {
  revision: FlakeRevision | null;
  evaluation: RevisionEvaluation | null;
  // The hosts the deployment builds on, as direct_on says, most preferred first.
  build_hosts: string[];
  builds: SystemBuild[];
  // One per cache serving the deployment, with no entry when the cache has never been told of the path.
  caches: { cache_id: string; name: string; entry: CacheEntry | null }[];
  // What is absent and why it waits, or null when nothing is.
  absence: { kind: "build" | "push" | "none"; note: string };
  // Where the host stands against the target revision and what its switch absence is; absent from a server older than
  // host deployments per revision.
  host?: HostPlaceView;
}

export const host_deployment_states = ["waiting", "switching", "activated", "confirmed", "rolled_back", "failed"] as const;
export type HostDeploymentState = (typeof host_deployment_states)[number];

// One switch of a deployment's host to a revision's system that X-Nix ran, learnt of or waits to run: an automatic
// switch, one a person or a fleet run started, or one an agent in pull mode reported. A switch X-Nix waits to run is the
// one `waiting` row of its deployment, with the reason that holds it and no job.
export interface HostDeployment {
  id: number;
  deployment_id: string;
  // The revision whose system it switches to, null when no kept revision names it, such as a flake with no revisions.
  revision_id: number | null;
  out_path: string | null;
  // The kind of switch: switch, boot or test.
  kind: string;
  // What started it: automatic, manual, a fleet run, agent pull.
  trigger: string;
  state: HostDeploymentState;
  job_id: number | null;
  // Why a waiting switch is held, or why a switch failed or rolled back.
  reason: string | null;
  // When the absence was first found, or the switch started.
  started_epoch: number;
  // When its system was first found available where the switch takes it from, which auto_switch_after counts from.
  available_epoch: number | null;
  activated_epoch: number | null;
  finished_epoch: number | null;
}

// A host deployment as the host's page lists it, with its revision's commit and place on the branch.
export interface HostDeploymentView extends HostDeployment {
  commit: string | null;
  position: number | null;
}

// Where the host stands against its deployment's target: running the target's system, at an older revision (behind), at
// a newer one (ahead, never switched back), or on a system no revision names (unknown).
export type HostRelation = "target" | "behind" | "ahead" | "unknown";

// The deployment line of the host's Target system section.
export interface HostPlaceView {
  running: string | null;
  relation: HostRelation | null;
  // The revision the host is at, when one names its running system.
  at: FlakeRevision | null;
  target: FlakeRevision | null;
  auto_switch: boolean;
  // The switch absence: nothing to do, held with why, due now, or switching with its job.
  switch: { state: "none" | "held" | "due" | "switching"; note: string; job_id: number | null };
  // The automatic switch's attempts at the target's system while the host does not run it; absent or null when none
  // was made, and from servers older than retries.
  attempts?: SwitchAttemptsView | null;
}

// The automatic switches to the target's system that failed, rolled back or were undone by hand, counted since its
// target last changed, a person last switched the host or someone cleared them.
export interface SwitchAttemptsView {
  count: number;
  // How many attempts are made before the switch locks.
  limit: number;
  // The attempts reached the limit: no automatic switch to this system until a person acts or the target changes.
  locked: boolean;
  last_job_id: number | null;
  // How the last attempt ended: failed, rolled_back, or confirmed when the host was switched away from it afterwards.
  last_state: HostDeploymentState;
  last_reason: string | null;
  // When the next attempt is due, while not locked.
  retry_epoch: number | null;
}

// One target a build job built, or tried to.
export interface BuildRecord {
  id: number;
  job_id: number;
  // The deployment or cache the job ran for.
  owner_id: string;
  target: string;
  agent: string | null;
  store_path: string | null;
  succeeded: boolean;
  started_epoch: number;
  finished_epoch: number;
  products: BuildProduct[];
}

export type Metric = (typeof metric_names)[number];

export interface Sample {
  owner_id: string;
  metric: Metric;
  epoch: number;
  value: number;
}

export interface EventRow {
  id: number;
  deployment_id: string;
  epoch: number;
  level: EventLevel;
  message: string;
}

// The agent key of a host X-Nix installed, accepted beside the keys the config declares.
export interface ProvisionedAgent {
  host: string;
  public_line: string;
  job_id: number;
  added_epoch: number;
}

// ── Deployments ────────────────────────────────────────────────────────────────

export interface Message {
  level: EventLevel;
  text: string;
}

// What the last cycle read from the host and made of it.
export interface Reading {
  status: Status;
  checked_epoch: number;
  messages: Message[];
  hostname: string | null;
  current: string | null;
  booted: string | null;
  version: string | null;
  generation: number | null;
  switched_epoch: number | null;
  up_to_date: boolean | null;
  // The host runs a revision placed later on the branch than its (unpinned) target, which counts as in sync, so
  // up_to_date is true; absent when not, and from readings made before it was kept.
  ahead?: boolean;
  reboot_required: boolean | null;
  flake_reachable: boolean | null;
}

export type ScheduledKind = "build";

// The last evaluation and what the deployment remembers between cycles.
export interface Evaluation {
  evaluated_epoch: number | null;
  target: string | null;
  // The derivation that builds target, when the evaluating host named it; absent from agents and checks that do not.
  target_drv?: string | null;
  eval_error: string | null;
  // The evaluating host never answered, which measures nothing, unlike an evaluation that ran and failed.
  eval_unreachable: boolean;
  metadata_error: string | null;
  flake_revision: string | null;
  // The host that read flake_revision, the server's own when null; absent when unknown.
  evaluated_on?: string | null;
  flake_last_modified_epoch: number | null;
  oldest_input: string | null;
  inputs_last_modified_epoch: number | null;
  drift_target: string | null;
  drift_since_epoch: number | null;
  // The job that first evaluated to target, its own evaluation or the cache's check or Build all, which an automatic
  // switch to it names as its parent; absent or null when unknown.
  target_found_by?: number | null;
  // The last slot of each daily job that has been handled.
  scheduled: Partial<Record<ScheduledKind, number>>;
  // The pin set on the page, null to follow the branch head, or absent to use the settings' pin.
  pin_override?: string | null;
  // The last package diff between a running closure and a built one.
  last_diff: ClosureDiff | null;
  // A switch waiting on what it depends on before its run starts; absent when none waits.
  switch_wait?: SwitchWait;
  // The Build job held until no other system builds on its host; absent when none is held.
  held_build?: number;
  // The evaluation's operation as JSON when it was launched, so a change of what is evaluated is evaluated afresh; absent
  // from evaluations made before it was kept.
  evaluated_operation?: string;
  // A switch set for the next boot, and the system running when it was, until the host runs another; absent when none waits.
  deferred_switch?: { reason: string; running: string | null };
  // The units that failed to start in the system a switch kept, until the host runs another; running is that system once read.
  units_failed?: { units: string; running: string | null };
  // The revision the host has run in sync with since when; absent while it drifts.
  in_sync?: { revision: string | null; since_epoch: number };
  // The revision the last switch failed or rolled back at, and why; absent once a switch succeeds.
  switch_failure?: { revision: string | null; reason: string };
  // The target store path already pre-fetched onto the switching host while waiting on a soak, window or auto_switch_after.
  prefetched_system?: string | null;
  // The target an automatic switch was last noted as held for, so each hold is noted once.
  auto_switch_held?: string;
  // Where the automatic switch's attempts at a system are counted from: the host deployments after the row after_id, of
  // those to out_path (a target that changes starts afresh, and so does Clear on the page), and the host deployment
  // whose attempt locked the switch once that was noted; absent until the first switch absence after it was kept, which
  // counts every row.
  switch_attempts_from?: { out_path: string; after_id: number; locked_at?: number };
  // The system the flake was last seen to build, at the revision it was evaluated at: recorded when the host runs the
  // evaluated target or a switch succeeds, the system then filled in from the next reading. Absent when never seen.
  flake_system?: { system: string | null; revision: string | null };
}

// What a switch waits on: a build on another host, or the system it built reaching the cache.
export type SwitchStep = "build" | "push";

// A switch job whose run starts once the steps it depends on have succeeded.
export interface SwitchWait {
  job_id: number;
  step: SwitchStep;
  // The step's own job, null until it starts or for a step that has none.
  step_job_id: number | null;
  // The store path the switch fetches from the cache, null until its build names it.
  target: string | null;
  // When the step began, so a wait for the cache gives up in time.
  since_epoch: number;
  // How much of the step's job output the switch's job already shows; absent for none.
  copied?: number;
}

// What a request for the package diff answers: the diff, or why there is none.
export interface DiffOutcome {
  diff: ClosureDiff | null;
  message: string | null;
}

export interface ActionOutcome {
  ok: boolean;
  message: string;
  job_id: number | null;
}

// A generation's whole closure size, as a host's generations page charts it.
export interface GenerationSize {
  generation: number;
  closure_size_bytes: number;
}

// ── Stores and collections ─────────────────────────────────────────────────────

// What the last cycle read of the host's store and made of it.
export interface StoreReading {
  status: Status;
  checked_epoch: number;
  messages: Message[];
  store: string;
  size_bytes: number | null;
  used_bytes: number | null;
  avail_bytes: number | null;
  used_percent: number | null;
  paths: number | null;
  roots: number | null;
  profiles: Profile[];
  generations: number | null;
  oldest_generation_epoch: number | null;
  collecting: boolean;
  timer_loaded: boolean;
  timer_active: boolean;
  next_epoch: number | null;
}

// One collection, from the journal or from a job X-Nix ran.
export interface Collection {
  epoch: number;
  succeeded: boolean;
  deleted: number | null;
  freed_bytes: number | null;
  error: string | null;
}

// ── Closures ───────────────────────────────────────────────────────────────────

export interface PackageChange {
  name: string;
  from: string[];
  to: string[];
  // How much the package's own paths grew, in bytes; negative when they shrank.
  size_delta_bytes: number | null;
}

export interface ClosureDiff {
  from: string;
  to: string;
  checked_epoch: number;
  // The job that holds the diff's whole output.
  job_id: number | null;
  // Whether the new closure is in the host's store, without which nothing could be compared.
  built: boolean;
  added: PackageChange[];
  removed: PackageChange[];
  changed: PackageChange[];
  // Packages whose version stayed but whose size changed.
  resized: PackageChange[];
  closure_before_bytes: number | null;
  closure_after_bytes: number | null;
  // nix-diff's account of the derivations, when no package changed but the paths differ.
  derivation_diff: string | null;
  // Why something could not be compared, such as nix-diff missing.
  note: string | null;
  error: string | null;
}

export interface ClosurePath {
  path: string;
  nar_size: number;
  closure_size: number;
  // The paths it refers to, as indexes into the list, itself left out.
  references: number[];
}

export interface ClosureTree {
  root: string;
  paths: ClosurePath[];
}

// ── Live builds ────────────────────────────────────────────────────────────────

export interface Activity {
  type: number;
  name: string;
  // The derivation it builds or the path it fetches; absent from progress read before builds kept it.
  path?: string;
  phase: string | null;
}

export interface BuildProgress {
  // Builds and downloads that have ended, whether or not they succeeded.
  builds_done: number;
  builds_failed: number;
  builds_expected: number | null;
  downloads_done: number;
  downloads_expected: number | null;
  // What is going on now, by nix's activity id; only builds and downloads are kept.
  activities: Record<string, Activity>;
  // The ids of the activities whose progress counts the whole build's builds or downloads.
  totals: Record<string, "builds" | "downloads">;
  // What nix plans to build and fetch, by store path.
  planned: Record<string, PlannedPath>;
  // Which of nix's plan lists the messages are going through.
  listing: "build" | "fetch" | null;
  // The start of a line not yet ended by a newline.
  carry: string;
}

// ── Hosts ──────────────────────────────────────────────────────────────────────

// What the last cycle read from the host.
export interface HostReading {
  // The store's status, or online when the store is not watched.
  status: Status;
  checked_epoch: number;
  // Null when the store is not watched.
  store: StoreReading | null;
  // Null when the boot entries are not read, or never could be.
  boot: Boot | null;
}

// What the host remembers between cycles.
export interface HostState {
  // The last garbage collection seen, kept after the journal has rotated past it.
  last_collection: Collection | null;
  // The last daily collection slot handled.
  scheduled_collection?: number;
}

// ── Fleet runs ─────────────────────────────────────────────────────────────────

// Verifying is a switched host waiting to read as in sync before a staged rollout moves on.
export type FleetHostState = "queued" | "running" | "verifying" | "succeeded" | "failed" | "skipped";

export type FleetRunState = "running" | "succeeded" | "failed" | "stopped";

export interface FleetHost {
  deployment_id: string;
  name: string;
  // The index of the stage the host belongs to; every host is in stage 0 of a run that is not staged.
  stage: number;
  state: FleetHostState;
  job_id: number | null;
  message: string | null;
  started_epoch: number | null;
  // When the switch ended, from which the host must read as in sync.
  verify_since_epoch: number | null;
  finished_epoch: number | null;
  // The host's jobs a newer revision superseded, oldest first; the host is tried again at the new revision, each try's job
  // naming the last of these as its parent. Absent while none was.
  superseded_jobs?: number[];
}

// A finished stage the run holds at before the next: soaking until a time, and waiting for approval when the run needs it.
export interface StageGate {
  stage: number;
  soak_until_epoch: number;
  approved: boolean;
  approved_by: string | null;
}

export interface FleetRun {
  id: number;
  action: FleetActionId;
  // What picked the hosts, as a selector or the list of ids.
  selector: string;
  staged: boolean;
  // The stage selectors in order, and a last stage for hosts no selector named when there are any.
  stages: string[];
  parallel: number;
  state: FleetRunState;
  current_stage: number;
  stop_requested: boolean;
  // The jobs a stop ended while they ran, whose hosts read as skipped rather than failed; absent before any was.
  stopped_jobs?: number[];
  // How long each finished stage soaks, and whether the next needs approval; absent from runs started before either was kept.
  soak?: number;
  approve?: boolean;
  // The finished stage the run holds at, or null while none does.
  gate?: StageGate | null;
  // Who started it; absent from runs started before it was kept.
  started_by?: string;
  started_epoch: number;
  finished_epoch: number | null;
  message: string | null;
  hosts: FleetHost[];
}

export interface FleetOutcome {
  ok: boolean;
  message: string;
  run: FleetRun | null;
}

// ── Caches ─────────────────────────────────────────────────────────────────────

export interface TargetRow {
  name: string;
  target: string | null;
  // The derivation that builds `target`, when the check evaluated a system toplevel.
  drv?: string | null;
  // Null until checked.
  built: boolean | null;
  // False once the closure is kept only in the cache.
  local: boolean;
  own: number | null;
  missing_count: number;
  missing: string[];
  pushed_ok: boolean;
  // The Pushed column, such as "All 12" or "2 of 12 missing".
  pushed: string;
  status: Status;
  summary: string;
  // Why the target's evaluation failed, or null when it evaluated or was not checked.
  eval_error: string | null;
  // The host whose store the row was read from, the server's own when null; absent from older readings.
  host?: string | null;
}

export interface CheckedFlake {
  last_modified_epoch: number | null;
  oldest_input: string | null;
  inputs_last_modified_epoch: number | null;
}

// How the last Build all ended for each target: ok, failed, push_failed, eval_failed or not_reported.
export interface BuildAllOutcome {
  job_id: number;
  finished_epoch: number;
  // How each target ended (ok, present, failed, push_failed, superseded, stopped or not_started; eval_failed and
  // not_reported from a Build all an older server ran as one run), how long its Build took, and that Build's job,
  // absent from a Build all run as one job.
  results: { name: string; result: string; seconds: number | null; job_id?: number | null }[];
}

// What the last finished check found.
export interface CacheReading {
  status: Status;
  checked_epoch: number;
  messages: Message[];
  revision: string | null;
  rows: TargetRow[];
  // Absent from readings saved before Build all existed.
  build_all?: BuildAllOutcome | null;
  // When the rows were last evaluated, which a check that could not run leaves alone; absent from older readings.
  evaluated_epoch?: number | null;
  // When the flake last changed and its oldest locked input, from the last check's metadata.
  flake?: CheckedFlake | null;
  // The check, Build all or build job whose end saved these rows; absent from older readings.
  checked_by?: number | null;
}

export interface MetricSample {
  // The metric's name with its labels, as the server printed them.
  name: string;
  value: number;
}

export interface CacheServerReading {
  status: Status;
  checked_epoch: number;
  messages: Message[];
  // The fields of `/nix-cache-info`, such as StoreDir and Priority; null when it was not read.
  info: Record<string, string> | null;
  // Whether `/health` answered with success; null when it is not asked.
  healthy: boolean | null;
  // The sum of `size_metric`'s samples; null when there is none.
  size_bytes: number | null;
  // The samples of byte-sized metrics and of `size_metric`.
  metrics: MetricSample[];
  // Its storage and garbage collection, read on the cache's first host; null or absent when none is set.
  storage?: CacheStorage | null;
}

// The last run of the cache server's garbage collection unit.
export interface CacheCollection {
  unit: string;
  // Whether the unit is running now.
  running: boolean;
  // systemd's Result of the last run, such as success or exit-code.
  result: string;
  started_epoch: number | null;
  // When the last run ended; null while the first one runs, or when it never ran.
  finished_epoch: number | null;
  exit_status: number | null;
}

// The cache server's storage: how full its filesystem is, how long it keeps paths and its last garbage collection.
export interface CacheStorage {
  retention: string | null;
  used_bytes: number | null;
  size_bytes: number | null;
  // Null when no gc_unit is set or it could not be read.
  gc: CacheCollection | null;
  // Why part of it could not be read, or null.
  error: string | null;
}

// ── Flakes ─────────────────────────────────────────────────────────────────────

export interface InputRemote {
  url: string;
  // The branch or tag, or null for the remote's default branch.
  ref: string | null;
  // The directory holding the flake, as in `?dir=nix`, or null for the repository's root; absent in a reading saved before
  // X-Nix kept it, which cannot say where the flake sits.
  dir?: string | null;
}

export interface LockedInput {
  name: string;
  // Where it comes from, such as github:NixOS/nixpkgs, or the input it follows, such as nixpkgs.
  source: string | null;
  follows: string | null;
  revision: string | null;
  last_modified_epoch: number | null;
  // The Git remote and ref the input follows, or null for one that follows nothing a remote can be asked about.
  remote?: InputRemote | null;
}

// What the last read of the flake found.
export interface FlakeReading {
  status: Status;
  checked_epoch: number;
  messages: Message[];
  revision: string | null;
  last_modified_epoch: number | null;
  oldest_input: string | null;
  inputs_last_modified_epoch: number | null;
  inputs: LockedInput[];
  // Why the last read failed, or null when it worked.
  metadata_error: string | null;
  // The host that read it, the server's own when null; absent from older readings.
  host?: string | null;
}

// The latest head X-Nix saw on an input's branch, from GitHub's GraphQL API or from `git ls-remote`.
export interface InputHead {
  revision: string;
  // When GitHub says the head commit was made; null from `git ls-remote`, which does not say.
  committed_epoch: number | null;
  // When this head was first seen.
  seen_epoch: number;
  // When the input was first seen past the revision its lock holds, or null while the lock holds the head.
  moved_epoch: number | null;
  // The revision the lock held when the head was last compared with it.
  locked: string | null;
  via: "graphql" | "ls-remote";
}

// An input's latest head as the flake's page shows it.
export interface InputHeadView extends InputHead {
  name: string;
  // Whether the head moved past the locked revision.
  moved: boolean;
  // When a move is taken: at once (watch_inputs), with the others on a schedule, or only by hand.
  pace: "at_once" | "scheduled" | "by_hand";
  // When the scheduled update takes it, or null when it is not waiting on one.
  due_epoch: number | null;
  // Why a move taken at once is held for its binary cache (wait_for_cache), or null when it is not held.
  held: CacheHold | null;
}

// A move held until the GitHub Actions runs publishing the input's binary cache finished on its new commit.
export interface CacheHold {
  // waiting: no matching run on the commit yet; running: one is queued or running; failed: one failed or was cancelled.
  state: "waiting" | "running" | "failed";
  // In a few words, such as "nix-cache.yml is in progress".
  reason: string;
  // When the input first moved past its lock.
  since_epoch: number;
  // When the move is taken anyway (max_wait), or, while no run appeared, when it is taken without one (grace).
  until_epoch: number;
}

// How the server watches branch heads through its GitHub App.
export interface HeadWatchView {
  // Off (no App, no installation or X_NIX_HEAD_POLL off), watching, or backing off after a failed query.
  state: "off" | "watching" | "backing_off";
  // Why it is off or backing off, or null.
  detail: string | null;
  // How often it asks, in seconds, or null when X_NIX_HEAD_POLL is off.
  interval: number | null;
  // When a query last succeeded, and when the next one is sent.
  polled_epoch: number | null;
  next_epoch: number | null;
  // How many branches the last query asked for, and the repositories GitHub would not read, which `git ls-remote` asks instead.
  branches: number;
  refused: string[];
  // The points left of the token's hourly budget, as the last query said.
  rate_remaining: number | null;
}

// How the last update ended.
export interface UpdateOutcome {
  job_id: number;
  succeeded: boolean;
  finished_epoch: number;
  // Its last line: the commit it pushed, or that every input was already current.
  summary: string;
}

// ── Provisioning ───────────────────────────────────────────────────────────────

// What a person asks to install, checked by `parse_install_request`.
export interface InstallRequest {
  // The new host's name, which its agent logs in as and its deployment would be called.
  host: string;
  // The target's SSH address, a hostname or an IP address.
  address: string;
  user: string;
  port: number;
  flake: string;
  configuration: string;
  // The host that runs nixos-anywhere; the server's own host when null.
  agent: string | null;
  stop_after_partitioning: boolean;
  generate_hardware_config: boolean;
  // The target's SSH host key line, which every SSH connection of the install must find, or null when trust_unknown_host.
  host_key: string | null;
  // Whether the install goes ahead with no host key, trusting whatever host key answers; never set with a host key.
  trust_unknown_host: boolean;
}

// What the install operation records, so the job's own command says what it installs.
export interface InstallRecord extends InstallRequest {
  // The new agent's public key line, or null when the install stops after partitioning and places no key.
  public_line: string | null;
  agent_key_path: string;
}

export interface MediaFile {
  // The file's path inside the built store path.
  path: string;
  size: number;
}

export interface InstallView {
  job: Job;
  record: InstallRecord | null;
  hardware_config: string | null;
  // Whether the new host's key is accepted now.
  key_accepted: boolean;
  snippets: { config_json: string; module_nix: string; host_nix: string } | null;
}

export interface MediaView {
  job: Job;
  format: MediaFormat | null;
  flake: string | null;
  configuration: string | null;
  store_path: string | null;
  // The files to download, or null when the build is not done or its result is gone.
  files: MediaFile[] | null;
}

export interface ProvisionedAgentView extends ProvisionedAgent {
  fingerprint: string;
  // Whether a key the config declares for the same host overrides this one.
  overridden: boolean;
}

// The server's public key as an operator copies it into each agent's serverPublicKeys.
export interface ServerKeyView {
  public_line: string;
  fingerprint: string;
}

// ── Agents ───────────────────────────────────────────────────────────────────

// A host with a declared agent key, and its agent when connected.
export interface AgentEntry {
  host: string;
  status: AgentStatus | null;
}

// ── Agent runs ─────────────────────────────────────────────────────────────────

// A long run on a host's agent, with the job that follows it, or null for a run no job knows, such as one left behind.
export interface AgentRunView extends LongRun {
  job: Pick<Job, "id" | "deployment_id" | "kind" | "state"> | null;
}

// ── Views ──────────────────────────────────────────────────────────────────────

export interface ProvisioningView {
  own_host: string;
  // Why no install can start, or null when one can.
  install_refusal: string | null;
  install_agent: string | null;
  ssh_key: string | null;
  agent_key_path: string;
  media_root_dir: string;
  // What the new host's configuration needs for its agent, with its name left as a placeholder.
  agent_snippet: string;
  // The server's public key, which every agent lists to check the server, or null when the server signs nothing.
  server_key: ServerKeyView | null;
  installs: InstallView[];
  media: MediaView[];
  provisioned_agents: ProvisionedAgentView[];
}

export interface BuildsAnswer {
  builds: BuildRecord[];
  // Every deployment or cache with a build, and the targets each built, for the page's filters.
  targets: { owner_id: string; target: string }[];
}

export interface HealthAnswer {
  name: string;
  version: string;
  server_name: string;
  started_epoch: number;
}

export interface ActionView {
  id: ActionId;
  label: string;
  // Why it cannot run now, or null when it can.
  refusal: string | null;
  // The question a person answers before it runs, or null for none.
  confirm: string | null;
}

// What names a flake: a deployment or a cache.
export interface FlakeUser {
  id: string;
  name: string;
}

export interface FlakeView {
  id: string;
  name: string;
  host: string | null;
  url: string;
  interval: number;
  // When the daily update runs, and the last slot handled.
  update_at: string | null;
  scheduled_update: number | null;
  // How often the inputs not taken at once are updated together, in seconds, or null for never.
  update_every: number | null;
  // Each input's latest head, and how the server watches them.
  input_heads: InputHeadView[];
  head_watch: HeadWatchView;
  // Why Update cannot run now, or null when it can.
  update_refusal: string | null;
  // The repository an update pushes to, or null when it writes a local checkout or cannot update.
  pushes_to: string | null;
  commit_author: string;
  commit_message: string;
  max_input_age: number | null;
  reading: FlakeReading | null;
  last_update: UpdateOutcome | null;
  running_job: Job | null;
  deployments: FlakeUser[];
  caches: FlakeUser[];
}

// How the store is watched: its units, path, limits and the collection Collect Garbage runs.
export interface GcView {
  unit: string;
  timer: string;
  store: string;
  max_age: number;
  warning: number | null;
  threshold: number | null;
  command: string;
  // When X-Nix collects each day, as "HH:MM", or null when the timer does.
  collect_at: string | null;
}

export interface HostView {
  name: string;
  display_name: string;
  // Whether it is the server's own host served by the server itself, which needs no agent.
  own: boolean;
  agent_key: boolean;
  // Its agent's connection, with whether every message to it is signed with the server's key, or null when it is not connected.
  agent: { agent_version: string; connected_epoch: number; signed_messages: boolean } | null;
  // Since when its agent has not been connected, or null while it is or when that is not known.
  agent_gone_epoch: number | null;
  // Whether its last wake failed and its agent has not dialled in since.
  wake_failed: boolean;
  wake: { mac: string; broadcast: string; via: string | null; timeout: number } | null;
  keep_awake: boolean;
  interval: number;
  gc: GcView | null;
  boot: boolean;
  reading: HostReading | null;
  state: HostState;
  running_job: Job | null;
  actions: ActionView[];
  // Why the next boot cannot be set now, or null when it can.
  next_boot_refusal: string | null;
  // The running and booted system, as its first deployment last read them.
  system: { current: string | null; booted: string | null; version: string | null; reboot_required: boolean | null } | null;
  deployments: FlakeUser[];
}

export interface DeploymentView {
  id: string;
  name: string;
  host: string | null;
  flake: string;
  flake_id: string | null;
  // The host it runs on, by its agent's name.
  host_name: string | null;
  // The cache that builds its system, or null when it builds on its own.
  cache_id: string | null;
  // The cache whose check evaluates its system in its place, or null when it evaluates on its own.
  evaluated_by: string | null;
  configuration: string | null;
  tags: string[];
  // The commit or tag evaluation, build and switch use, or null for the branch head.
  pin: string | null;
  // The pin the settings name, which the page's pin replaces until reset.
  configured_pin: string | null;
  pin_overridden: boolean;
  // Whether a fresh evaluation is running or due before the drift can be trusted.
  sync_pending: boolean;
  // The hosts other than the deployment's own that its jobs run on.
  agents: { eval: string | null; build: string | null; switch: string | null };
  // The hosts Build runs on, most preferred first.
  build_agents: string[];
  schedule: { build: string | null };
  auto_switch: boolean;
  // Whether a switch activates the evaluated closure from the cache rather than rebuilding.
  direct_on: DirectOn;
  // How the store is watched, or null when it is not.
  reading: Reading | null;
  evaluation: Evaluation;
  evaluating: boolean;
  running_job: Job | null;
  actions: ActionView[];
  // Why the next boot cannot be set now, or null when it can.
  // What guards a switch.
  safety: {
    pre_switch_checks: string[];
    magic_rollback: boolean;
    activation_timeout: number;
    confirm_timeout: number;
    health_commands: string[];
    health_urls: string[];
    health_period: number;
    health_timeout: number;
    inhibit_sleep: boolean;
    close_nix_lock_holders: boolean;
  };
}

// The owner's freeze of every automatic switch, scheduled Build, Build all and flake update across the fleet.
export interface FleetFreeze {
  reason: string;
  // Who froze it, as a job's history names who started it.
  by: string;
  since_epoch: number;
}

export interface FleetView {
  // The fleet's freeze, or null while automatic work runs.
  freeze: FleetFreeze | null;
  parallel: number;
  stages: string[];
  sync_timeout: number;
  soak: number;
  approve_stages: boolean;
  tags: string[];
  runs: FleetRun[];
}

export interface CacheView {
  id: string;
  name: string;
  // The host its next job runs on, picked from hosts.
  host: string | null;
  // The hosts it builds on, most preferred first; this server when empty.
  hosts: string[];
  flake: string;
  flake_id: string | null;
  cache_url: string;
  interval: number;
  // When Build all runs daily, and the last slot handled.
  build_at: string | null;
  scheduled_build: number | null;
  // The deployments whose systems it builds.
  deployments: FlakeUser[];
  can_push: boolean;
  // Why Build all cannot run now, or null when it can.
  build_all_refusal: string | null;
  // The cache server's garbage collection unit, and why Collect now cannot start it now, or null when it can.
  gc_unit: string | null;
  collect_refusal: string | null;
  reading: CacheReading | null;
  // The cache server's endpoints, and what they last answered.
  server_urls: { info: string | null; health: string | null; metrics: string | null };
  server: CacheServerReading | null;
  running_job: Job | null;
  // Each tracked target with where its build is rooted and why each action cannot run on it now.
  targets: { name: string; installable: string; build_link: string | null; kept_only_in_cache: boolean; refusals: Record<CacheActionId, string | null> }[];
}

// ── GitHub App ───────────────────────────────────────────────────────────────

// The GitHub App as Settings shows it, in X-App's shapes.
export type { GithubAppView, GithubInstallation, PublicRead } from "@x-tech-laboratories/x-app/github_app_protocol";
