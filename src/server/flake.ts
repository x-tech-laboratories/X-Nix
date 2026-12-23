// One flake: its lock's inputs and how old they are, and the Update that moves them on, for every deployment and cache naming it.
//
// Every `interval` the flake's host reads `nix flake metadata`, which gives the revision, when the flake last changed and
// each locked input. Update runs as a long run on that host that outlives a restart of the server: a local checkout's
// lock is written in place, and a github: flake is cloned, updated and pushed back, each only once every deployment and
// cache naming the flake evaluates against the new lock (check_update "evaluate", the default). With check_update
// "build" a github: flake's update leaves its commit as a candidate and goes on past its run as the parent of one Build
// per deployment naming the flake, landing only once they all pass (see Update builds below); a local checkout's update
// builds what it checks itself. A github: flake pushes over HTTPS with a token of
// the server's GitHub App when the App is installed on its repository, else with its `push_ssh_key`; every job that
// reaches GitHub is handed such a token on its run's stdin, never in the operation the job keeps. With
// `update_at` it also runs daily. Every `input_check_interval` the host asks each input's Git remote where its branch
// points, with `git ls-remote` rather than a forge's API, and updates as soon as one moved. Once an update ends well, or
// a read finds the flake changed since the last one, every deployment and cache naming the flake evaluates afresh.
//
// With the server's GitHub App connected, the head watcher (head_watch.ts) asks GitHub for the head of the flake's own
// branch and of every input's branch every few seconds and hands them to the flake: a move of its own branch reads the
// flake at once, a move of an input it takes at once updates only the inputs that moved, with every move still pending
// until an update carrying it lands (see Pending moves below), and a move of any other input is noted and updated with
// the others every `update_every`. The inputs GitHub answered for are no longer asked with
// `git ls-remote`, and those it refused are asked that way every few minutes instead.
//
// With `wait_for_cache`, a move of an input taken at once is held until the GitHub Actions runs that publish the input's
// binary cache finished well on its new commit, so hosts substitute the new packages rather than build them (see Waiting
// for caches below).

// ── Imports ──────────────────────────────────────────────────────────────────

import { format_age, format_duration } from "@x-tech-laboratories/x-app/durations";

import type { AgentPool } from "./agents/agent.ts";
import { level_of_status, worse, type FlakeSettings, type Status } from "./config.ts";
import { fleet_frozen } from "./fleet_freeze.ts";
import { due_slot, latest_slot } from "./schedule.ts";
import type { CandidateBuilder } from "./deployment/jobs.ts";
import { build_host_gate } from "./deployment/build_gate.ts";
import { build_translation } from "./live_builds.ts";
import { candidate_line, type RemoteHeads, type TendedPullRequest } from "../shared/operations.ts";
import { clip, last_output_line } from "../shared/text.ts";
import type { JobToken, WorkflowRun } from "./github_app.ts";
import { input_branch } from "./head_watch.ts";
import {
  builds_candidate, can_update, land_operation, metadata_operation, pushes_to_github, remote_heads_operation, tend_pull_request_operation, tends_pull_request, update_operation,
  wants_run_token, type AppAccess,
} from "./nixos/commands.ts";
import { github_repository, parse_metadata, pin_reference, resolve_ref, short_revision, type LockedInput } from "./nixos/flake.ts";
import { follow_job, launch_job, record_failed_job, stop_job, type LaunchRequest, type Launched } from "./runs.ts";
import { sighting_of, type Sighting } from "./revisions.ts";
import type { FlakeRevision, Job, JobWithOutput, RevisionSource, Store } from "./store.ts";
import type { CacheHold, FlakeReading, InputHead, InputHeadView, UpdateOutcome, Message } from "../shared/api_types.ts";
import { array_of, is_number, is_string, record_of, shape } from "../shared/guards.ts";
export type { FlakeReading, UpdateOutcome } from "../shared/api_types.ts";

// ── Shapes ───────────────────────────────────────────────────────────────────

// How often a watched update pull request is looked at, at most.
const watched_pull_request_interval_in_seconds = 60;

// The longest wait before pending moves whose updates keep failing are carried again: the wait starts at the flake's
// `interval` and doubles with each failure, up to this.
export const pending_retry_cap_in_seconds = 86400;

// How often the inputs GitHub would not answer for are asked with `git ls-remote` instead.
export const refused_check_interval_in_seconds = 300;

// How often GitHub is asked, at most, how the cache runs of an input's held move stand.
export const cache_check_interval_in_seconds = 60;

// How a completed run may end and still count as done: it published its cache, or it had nothing to do.
const passed_conclusions = ["success", "skipped", "neutral"];

// What the flake remembers between cycles.
export interface FlakeState {
  // The last daily update slot handled.
  scheduled_update?: number;
  last_update?: UpdateOutcome;
  // The commit each input's remote was at when an update last carried it, so a move starts an update once, and an
  // update that fails is tried again only by a later move or a retry, not by every check.
  input_heads_tried?: Record<string, string>;
  // How many updates carrying the pending moves failed or were closed since one last landed, and when to carry them again
  // (null while an update carries them, or when only a later move or update does); null or absent when none failed.
  pending_retry?: PendingRetry | null;
  // The latest head seen on each input's branch, by input name.
  input_heads?: Record<string, InputHead>;
  // The head of the flake's own branch the head watcher last read the flake for, so a read that finds another revision
  // is not repeated every poll.
  branch_head_read?: string | null;
  // When the inputs not taken at once were last updated together by update_every.
  inputs_updated_epoch?: number | null;
  // When the inputs GitHub refused were last asked with `git ls-remote`.
  refused_checked_epoch?: number | null;
  // Why the last check of the inputs failed, so one failure is logged once.
  input_check_error?: string | null;
  // When to update again, after X-Nix closed the update's pull request; null or absent when none is due.
  retry_update_epoch?: number | null;
  // Why the last look after the update's pull request failed, so one failure is logged once.
  tend_error?: string | null;
  // Why the server's GitHub App last gave no token, so one failure is logged once.
  github_token_error?: string | null;
  // The update pull request X-Nix last saw open, null until a look finds its number, and the update job that last opened
  // or updated it, which what its merge starts names as its parent; null or absent when none is watched. A held one, whose
  // candidate's Builds failed, is looked after but never set to merge.
  watched_pull_request?: { number: number | null; update_job_id: number; held?: boolean } | null;
  // The running update whose candidate its Builds build, kept so a restart of the server carries it on.
  update_builds?: UpdateBuildsMemory | null;
  // How the cache runs of each input's latest head stood when last asked (wait_for_cache), by input name, kept so a
  // restart of the server neither takes a held move early nor holds a ready one again.
  cache_waits?: Record<string, CacheWait>;
}

// What the flake last found of the runs publishing an input's cache on one head: ready once they passed, or once grace
// or max_wait ran out; else waiting for a run to appear, running, or failed.
interface CacheWait {
  revision: string;
  state: "waiting" | "running" | "failed" | "ready";
  reason: string;
  checked_epoch: number;
  // Why GitHub could not be asked about this head, so one failure is logged once.
  error: string | null;
}

// When the pending moves are carried again after an update carrying them did not land.
interface PendingRetry {
  failures: number;
  epoch: number | null;
}

// What an update building its candidate keeps between cycles: its job, the candidate commit and the branch it was left
// on, the deployments it builds, whether it lands by a push (a Land job) rather than its pull request, and who stopped it.
interface UpdateBuildsMemory {
  job_id: number;
  commit: string;
  branch: string;
  deployments: string[];
  lands: boolean;
  stopped_by: string | null;
}

export interface FlakeActionOutcome {
  ok: boolean;
  message: string;
  job_id: number | null;
}

export interface FlakeOptions {
  store: Store;
  agents: AgentPool;
  // Tells every deployment and cache naming the flake to evaluate afresh, once an update or a push has changed it; job_id
  // is the update job that changed it, which the evaluations it causes name as their parent, or null for a read.
  on_updated?: (flake: Flake, job_id: number | null) => void;
  // The attributes of the flake that deployments and caches naming it build, which an update checks before it writes the lock.
  checked_attributes?: (flake: Flake) => string[];
  // The names of the deployments naming the flake that switch to it by themselves.
  auto_switched_by?: (flake: Flake) => string[];
  // The deployments naming the flake whose systems an update with check_update "build" builds, one Build each, before it lands.
  candidate_builders?: (flake: Flake) => CandidateBuilder[];
  // The server's GitHub App, which hands each job reaching GitHub a token of its own; absent leaves every flake to its own settings.
  github?: FlakeGithub;
  // Keeps each revision the flake's reads, updates and head watch find; absent keeps none.
  revisions?: FlakeRevisions;
  // The time in seconds, which tests set.
  now?: () => number;
}

// What a flake asks of the revision recorder (revisions.ts).
export interface FlakeRevisions {
  record(sighting: Sighting): Promise<FlakeRevision>;
}

// What a read of the flake found: whether it changed since the last good read, and the revision it found, when it
// found one and revisions are kept.
interface ReadOutcome {
  changed: boolean;
  revision: FlakeRevision | null;
}

// What the server's GitHub App: whether it holds one, and a token for one run.
export interface FlakeGithub {
  connected(): boolean;
  job_token(repository: string | null, lasting?: number): Promise<JobToken | null>;
  // The GitHub Actions runs on a commit of a repository, newest first; throws when GitHub would not say.
  workflow_runs?(repository: string, commit: string): Promise<WorkflowRun[]>;
}

const flake_job_kinds: Job["kind"][] = ["update"];

// How each deployment's Build of an update's candidate ended, as the update's output names it.
type CandidateResult = "built" | "failed" | "stopped" | "not started";

// A head the head watcher found on GitHub.
export interface WatchedHead {
  revision: string;
  committed_epoch: number | null;
}

// What one of the head watcher's polls found for the flake: its own branch's head, each input's head GitHub answered
// for, and the inputs GitHub would not answer for.
export interface WatchedHeads {
  own: WatchedHead | null;
  inputs: Map<string, WatchedHead>;
  refused: Set<string>;
}

// A head found for one input, and how.
interface FoundHead extends WatchedHead {
  name: string;
  via: InputHead["via"];
}

// ── Flake ────────────────────────────────────────────────────────────────────

export class Flake {
  // Replaced as a whole when the config is read again.
  settings: FlakeSettings;
  private readonly store: Store;
  private readonly agents: AgentPool;
  private readonly on_updated: (flake: Flake, job_id: number | null) => void;
  private readonly checked_attributes: (flake: Flake) => string[];
  private readonly auto_switched_by: (flake: Flake) => string[];
  private readonly candidate_builders: (flake: Flake) => CandidateBuilder[];
  private readonly github: FlakeGithub | null;
  private readonly revisions: FlakeRevisions | null;
  private readonly now: () => number;
  // Set when a push webhook asked for the next read, so the revision it finds is recorded as the push's.
  private pushed = false;
  // How the update last launched reached GitHub, so one that could not start is kept as it was asked for.
  private launch_access: AppAccess | null = null;
  // Cycles and actions run one at a time.
  private queue: Promise<unknown> = Promise.resolve();
  // The inputs the head watcher's last poll answered for, and those it was refused; empty while it is off.
  private covered = new Set<string>();
  private refused = new Set<string>();

  constructor(settings: FlakeSettings, options: FlakeOptions) {
    this.settings = settings;
    this.store = options.store;
    this.agents = options.agents;
    this.on_updated = options.on_updated ?? (() => {});
    this.checked_attributes = options.checked_attributes ?? (() => []);
    this.auto_switched_by = options.auto_switched_by ?? (() => []);
    this.candidate_builders = options.candidate_builders ?? (() => []);
    this.github = options.github ?? null;
    this.revisions = options.revisions ?? null;
    this.now = options.now ?? (() => Math.floor(Date.now() / 1000));
  }

  get id(): string {
    return this.settings.id;
  }

  reading(): FlakeReading | null {
    return this.store.reading<FlakeReading>(this.id);
  }

  state(): FlakeState {
    return this.store.evaluation<FlakeState>(this.id) ?? {};
  }

  running_job(): Job | null {
    return this.store.running_job(this.id, flake_job_kinds);
  }

  // Whether the flake is waiting on a long run, so the poller looks again sooner.
  busy(): boolean {
    return this.running_job() !== null;
  }

  // How often the poller cycles the flake while no update runs: when its next read is due, `interval` after the last
  // (the slow resync that finds a new revision without the GitHub App or a webhook), or sooner for its input checks, and
  // at least every minute while its update pull request is watched, so its merge is seen soon.
  idle_interval(): number {
    let interval = this.checks_inputs() ? Math.min(this.settings.interval, this.settings.input_check_interval!) : this.settings.interval;
    const read = this.reading()?.checked_epoch;
    if (read !== undefined) interval = Math.min(interval, Math.max(1, read + this.settings.interval - this.now()));
    if (this.refused_inputs().length > 0) interval = Math.min(interval, refused_check_interval_in_seconds);
    // A scheduled update of the inputs not taken at once is started by a cycle, so one comes soon after it is due.
    const due = this.inputs_update_due_epoch();
    if (due !== null) interval = Math.max(1, Math.min(interval, due - this.now()));
    const retry = this.pending_retry_epoch();
    if (retry !== null) interval = Math.max(1, Math.min(interval, retry - this.now()));
    const watching = tends_pull_request(this.settings, this.app()) && (this.state().watched_pull_request ?? null) !== null;
    return watching ? Math.min(interval, watched_pull_request_interval_in_seconds) : interval;
  }

  checks_inputs(): boolean {
    return this.settings.input_check_interval !== null && can_update(this.settings, this.app());
  }

  // The locked inputs whose remotes are watched, from the last read.
  watched_inputs(): LockedInput[] {
    const names = this.settings.watch_inputs;
    return (this.reading()?.inputs ?? []).filter((input) => input.remote != null && (names === null || names.includes(input.name)));
  }

  // Whether a move of the input is taken at once: it is watched by the input check, or by watch_inputs when that names it.
  takes_at_once(name: string): boolean {
    const names = this.settings.watch_inputs;
    return this.checks_inputs() && (names === null || names.includes(name));
  }

  // The locked inputs GitHub would not answer the head watcher for, which `git ls-remote` asks every few minutes.
  private refused_inputs(): LockedInput[] {
    if (!can_update(this.settings, this.app())) return [];
    return (this.reading()?.inputs ?? []).filter((input) => input.remote != null && this.refused.has(input.name));
  }

  // Why Update cannot run now, or null when it can.
  update_refusal(): string | null {
    if (!can_update(this.settings, this.app())) {
      return `Cannot update ${this.settings.url}: only a local checkout, or a github: flake with a push_ssh_key or the server's GitHub App, has a lock file X-Nix can write`;
    }
    if (this.running_job() !== null) return "An update is already running for this flake";
    return null;
  }

  // ── Cycle ────────────────────────────────────────────────────────────────

  // Follows the running update, starts a daily one that is due, or reads the flake's metadata when due and checks its inputs.
  cycle(options: { force_eval?: boolean } = {}): Promise<void> {
    return this.serial(async () => {
      const job = this.running_job();
      if (job !== null) return this.poll_job(job);
      const slot = this.update_due();
      if (slot !== null) return this.launch_scheduled(slot);
      if (this.retry_due()) return this.retry_update();
      if (this.pending_retry_due()) return this.retry_pending();
      if (options.force_eval || this.read_due()) {
        const by: RevisionSource = this.pushed ? "push" : "read";
        this.pushed = false;
        if ((await this.read(by)).changed) this.on_updated(this, null);
      }
      if (this.inputs_update_due()) return this.update_moved_inputs();
      // A frozen fleet asks no remote, so an input that moved meanwhile starts its update once the fleet thaws.
      if (fleet_frozen(this.store) === null) await this.check_inputs();
      if (tends_pull_request(this.settings, this.app()) && this.running_job() === null) await this.tend_pull_request();
    });
  }

  // Whether `interval` has passed since the last read, or the last read is out of date (stale_reading).
  private read_due(): boolean {
    const reading = this.reading();
    if (reading === null || stale_reading(reading)) return true;
    return this.now() - reading.checked_epoch >= this.settings.interval;
  }

  // Reads the flake first when wait_for_cache may pin its inputs and the last reading cannot say where their flakes sit,
  // so the update about to start pins them from a fresh reading rather than from one an earlier version saved.
  private async read_if_stale(): Promise<void> {
    const reading = this.reading();
    if (this.settings.wait_for_cache === null || reading === null || !stale_reading(reading)) return;
    if ((await this.read("read")).changed) this.on_updated(this, null);
  }

  // Whether the server holds a GitHub App, which may push a github: flake's lock in place of its push_ssh_key.
  private app(): boolean {
    return this.github?.connected() ?? false;
  }

  // The server App's token for the next run, lasting at least `lasting` seconds where GitHub allows, or null to use the
  // flake's own settings; a failure to take one is logged once, and the flake's own settings are used instead.
  private async run_token(lasting?: number): Promise<JobToken | null> {
    if (this.github === null) return null;
    try {
      const token = await this.github.job_token(github_repository(this.settings.url)?.name ?? null, lasting);
      this.note_token_error(null);
      return token;
    } catch (error) {
      this.note_token_error(error instanceof Error ? error.message : String(error));
      return null;
    }
  }

  private note_token_error(error: string | null): void {
    const state = this.state();
    if ((state.github_token_error ?? null) === error) return;
    this.store.save_evaluation(this.id, { ...state, github_token_error: error });
    if (error !== null) this.store.add_event(this.id, this.now(), "warning", `Could not take a token from the server's GitHub App, so the flake's own settings are used: ${error}`);
    else this.store.add_event(this.id, this.now(), "info", "Taking tokens from the server's GitHub App works again");
  }

  private serial<Answer>(work: () => Promise<Answer>): Promise<Answer> {
    const next = this.queue.then(work, work);
    this.queue = next.catch(() => {});
    return next;
  }

  // Has the next read record the revision it finds as one a push announced; the webhook then has the flake read.
  note_push(): void {
    this.pushed = true;
  }

  // Reads the metadata and lock, keeping the last good values when the read fails and recording the revision found as
  // the branch's head, seen by `by` and the job named; answers whether the flake changed since the last good read.
  private async read(by: RevisionSource = "read", job_id: number | null = null): Promise<ReadOutcome> {
    const token = await this.run_token();
    const result = await this.agents.get(this.settings.host).run(metadata_operation(this.settings, token), {
      timeout_in_seconds: this.settings.timeout, stdin: token?.nix === true ? token.token : null,
    });
    const metadata = result.exit_code === 0 ? parse_metadata(result.stdout) : null;
    const previous = this.reading();
    const timed_out = result.exit_code === -1 && result.stderr.startsWith("Timed out") ? `Timed out after ${format_duration(this.settings.timeout)}` : null;
    const error = metadata !== null ? null : timed_out ?? (clip(result.stderr || result.stdout, 400) || `nix flake metadata exited ${result.exit_code}`);
    this.save_reading({
      status: "online",
      checked_epoch: this.now(),
      messages: [],
      revision: metadata?.revision ?? previous?.revision ?? null,
      last_modified_epoch: metadata?.last_modified_epoch ?? previous?.last_modified_epoch ?? null,
      oldest_input: metadata?.oldest_input ?? previous?.oldest_input ?? null,
      inputs_last_modified_epoch: metadata?.inputs_last_modified_epoch ?? previous?.inputs_last_modified_epoch ?? null,
      inputs: metadata?.inputs ?? previous?.inputs ?? [],
      metadata_error: error,
      host: this.settings.host,
    });
    const sighting = metadata === null ? null : sighting_of(this.id, metadata, by, job_id, true);
    const revision = sighting === null || this.revisions === null ? null : await this.revisions.record(sighting);
    const changed = metadata !== null && previous !== null
      && (metadata.revision !== previous.revision || metadata.last_modified_epoch !== previous.last_modified_epoch);
    return { changed, revision };
  }

  // Judges the reading's status and messages from its facts and the last update, then saves it.
  private save_reading(facts: FlakeReading): void {
    const now = this.now();
    const messages: Message[] = [];
    let status: Status = "online";
    const raise = (next: Status) => (status = worse(status, next));
    if (facts.metadata_error !== null) {
      raise("unavailable");
      messages.push({ level: "warning", text: `Could not read the flake: ${facts.metadata_error}` });
    }
    if (facts.last_modified_epoch !== null) {
      const at = facts.revision ? ` at ${short_revision(facts.revision)}` : "";
      messages.push({ level: "info", text: `Last changed ${format_age(now - facts.last_modified_epoch)}${at}` });
    }
    if (facts.inputs_last_modified_epoch !== null) {
      const age = now - facts.inputs_last_modified_epoch;
      const stale = this.settings.max_input_age !== null && age > this.settings.max_input_age;
      if (stale) raise("warning");
      messages.push({
        level: stale ? "warning" : "info",
        text: `Oldest locked input ${facts.oldest_input ?? "?"} is ${format_age(age)}${stale ? `, over the ${format_duration(this.settings.max_input_age!)} limit` : ""}`,
      });
    }
    const last = this.state().last_update;
    if (last !== undefined && !last.succeeded) {
      raise("warning");
      messages.push({ level: "warning", text: `The last update failed ${format_age(now - last.finished_epoch)}: ${last.summary}` });
    }
    if (this.settings.update_at !== null && !can_update(this.settings, this.app())) {
      raise("warning");
      messages.push({ level: "warning", text: `Scheduled update never runs: ${this.settings.url} has no lock file X-Nix can write` });
    }
    messages.push(...this.exposure(raise));
    const reading = { ...facts, status, messages };
    const previous = this.reading();
    this.store.save_reading(this.id, reading);
    if (previous?.status === reading.status) return;
    const level = level_of_status[reading.status];
    const reason = messages.find((message) => message.level === level && level !== "info");
    this.store.add_event(this.id, reading.checked_epoch, level, reason ? `Now ${reading.status}: ${reason.text}` : `Now ${reading.status}`);
  }

  // What the update settings let reach the deployments without a person, as warnings and notes.
  private exposure(raise: (next: Status) => void): Message[] {
    const automatic = can_update(this.settings, this.app()) && (this.settings.input_check_interval !== null || this.settings.update_at !== null);
    const messages: Message[] = [];
    const switching = automatic && this.settings.check_update === "none" ? this.auto_switched_by(this) : [];
    if (switching.length > 0) {
      raise("warning");
      messages.push({ level: "warning", text: `Updates land unchecked, and ${switching.join(", ")} switch to them automatically: set check_update to evaluate or build` });
    }
    if (this.checks_inputs() && this.settings.watch_inputs === null && this.settings.land_update !== "pull_request") {
      const review = this.settings.url.startsWith("github:") ? ", or land_update to pull_request to review each one" : "";
      messages.push({ level: "info", text: `Any input that moves upstream is updated and lands on the branch at once: set watch_inputs to pick which${review}` });
    }
    return messages;
  }

  // ── Input check ──────────────────────────────────────────────────────────

  // Asks each watched input's remote the head watcher does not answer for where it points, every
  // `input_check_interval`, and each input GitHub refused the head watcher every few minutes, and takes what moved.
  private async check_inputs(): Promise<void> {
    const watched = this.checks_inputs() ? this.watched_inputs().filter((input) => !this.covered.has(input.name) && !this.refused.has(input.name)) : [];
    const refused_due = this.now() - (this.state().refused_checked_epoch ?? 0) >= refused_check_interval_in_seconds;
    const refused = refused_due ? this.refused_inputs() : [];
    if (refused.length > 0) this.store.save_evaluation(this.id, { ...this.state(), refused_checked_epoch: this.now() });
    const inputs = [...watched, ...refused];
    if (inputs.length === 0) return;
    const operation = remote_heads_operation(inputs.map((input) => input.remote!));
    const result = await this.agents.get(this.settings.host).run(operation, { timeout_in_seconds: this.settings.timeout });
    const answers = result.exit_code === 0 ? parse_heads(result.stdout) : null;
    if (answers === null) return this.note_check_error(clip(result.stderr || result.stdout, 400) || `The check exited ${result.exit_code}`);
    const failed = inputs.flatMap((input, index) => (answers[index]?.exit_code === 0 ? [] : [`${input.name}: ${answers[index]?.error || "no answer"}`]));
    this.note_check_error(failed.length === 0 ? null : clip(failed.join("; "), 400));
    const found = inputs.flatMap((input, index): FoundHead[] => {
      const head = resolve_ref(input.remote!.ref, answers[index]?.heads ?? {});
      return head === null ? [] : [{ name: input.name, revision: head, committed_epoch: null, via: "ls-remote" }];
    });
    await this.take_input_heads(found);
  }

  // Notes each input's head, and updates at once the inputs taken at once that moved past their locked revision, were
  // not carried at that head already and are not held for their cache, with every other move still pending
  // (start_update). Nothing starts while an update runs or the fleet is frozen, so a later poll or check takes the move
  // once it can.
  private async take_input_heads(found: FoundHead[]): Promise<void> {
    const locked = new Map((this.reading()?.inputs ?? []).map((input) => [input.name, input.revision]));
    this.note_input_heads(found, locked);
    await this.judge_caches();
    if (this.running_job() !== null || fleet_frozen(this.store) !== null || !can_update(this.settings, this.app())) return;
    const tried = this.state().input_heads_tried ?? {};
    const held = this.held_inputs();
    const moved = found.filter((head) => locked.has(head.name) && head.revision !== locked.get(head.name) && head.revision !== tried[head.name] && this.takes_at_once(head.name) && !held.has(head.name));
    if (moved.length === 0) return;
    const names = moved.map((head) => head.name);
    this.store.add_event(this.id, this.now(), "info", `${names.join(", ")} moved upstream; updating`);
    await this.start_update(`input ${names.join(", ")}`, false, names);
  }

  // Keeps the latest head seen for each input, saving only what changed, so a poll that finds nothing new writes nothing.
  private note_input_heads(found: FoundHead[], locked: Map<string, string | null>): void {
    const kept = this.state().input_heads ?? {};
    const next = { ...kept };
    let changed = false;
    for (const head of found) {
      if (!locked.has(head.name)) continue;
      const lock = locked.get(head.name) ?? null;
      const previous = kept[head.name];
      const moved = head.revision !== lock;
      if (previous !== undefined && previous.revision === head.revision && previous.locked === lock && previous.via === head.via) continue;
      const moved_epoch = !moved ? null : previous?.moved_epoch != null && previous.locked === lock ? previous.moved_epoch : this.now();
      next[head.name] = {
        revision: head.revision,
        committed_epoch: head.committed_epoch ?? (previous?.revision === head.revision ? previous.committed_epoch : null),
        seen_epoch: previous?.revision === head.revision ? previous.seen_epoch : this.now(),
        moved_epoch, locked: lock, via: head.via,
      };
      changed = true;
    }
    if (changed) this.store.save_evaluation(this.id, { ...this.state(), input_heads: next });
  }

  // ── Head watcher ─────────────────────────────────────────────────────────

  // Takes what the head watcher's poll found, or null once it stops answering, which hands every input back to
  // `git ls-remote`. A move of the flake's own branch reads the flake at once, unless an update is running, whose end
  // reads it anyway; a head it read for already is not read for again.
  take_watched_heads(heads: WatchedHeads | null): Promise<void> {
    this.covered = new Set(heads?.inputs.keys() ?? []);
    this.refused = heads?.refused ?? new Set();
    if (heads === null) return Promise.resolve();
    return this.serial(async () => {
      const own = heads.own;
      const state = this.state();
      if (own !== null && this.running_job() === null && own.revision !== this.reading()?.revision && own.revision !== state.branch_head_read) {
        this.store.save_evaluation(this.id, { ...state, branch_head_read: own.revision });
        this.store.add_event(this.id, this.now(), "info", `The flake's branch moved to ${short_revision(own.revision)}; reading the flake`);
        await this.revisions?.record({ flake_id: this.id, commit: own.revision, committed_epoch: own.committed_epoch, seen_by: "head_watch", head: true });
        if ((await this.read("head_watch")).changed) this.on_updated(this, null);
      }
      await this.take_input_heads([...heads.inputs].map(([name, head]) => ({ name, ...head, via: "graphql" })));
    });
  }

  // The inputs a move of which waits for the scheduled update: noted past their locked revision and not taken at once.
  private waiting_inputs(): { name: string; moved_epoch: number }[] {
    const heads = this.state().input_heads ?? {};
    return (this.reading()?.inputs ?? []).flatMap((input) => {
      const head = heads[input.name];
      const waiting = head !== undefined && head.moved_epoch !== null && head.revision !== input.revision && !this.takes_at_once(input.name);
      return waiting ? [{ name: input.name, moved_epoch: head.moved_epoch! }] : [];
    });
  }

  // When update_every next updates the inputs waiting for it, or null when none waits or update_at schedules updates.
  private inputs_update_due_epoch(): number | null {
    if (this.settings.update_at !== null || this.settings.update_every === null || !can_update(this.settings, this.app())) return null;
    const waiting = this.waiting_inputs();
    if (waiting.length === 0) return null;
    const last = this.state().inputs_updated_epoch ?? null;
    return (last ?? Math.min(...waiting.map((input) => input.moved_epoch))) + this.settings.update_every;
  }

  private inputs_update_due(): boolean {
    const due = this.inputs_update_due_epoch();
    return due !== null && this.now() >= due;
  }

  // Updates together the inputs that waited for update_every, only those; a frozen fleet skips it to the next one.
  private async update_moved_inputs(): Promise<void> {
    const names = this.waiting_inputs().map((input) => input.name);
    this.store.save_evaluation(this.id, { ...this.state(), inputs_updated_epoch: this.now() });
    const frozen = fleet_frozen(this.store);
    if (frozen !== null) {
      this.store.add_event(this.id, this.now(), "info", `Scheduled update of ${names.join(", ")} skipped: ${frozen}`);
      return;
    }
    await this.start_update(`schedule of ${names.join(", ")}`, false, names);
  }

  // ── Pending moves ────────────────────────────────────────────────────────
  //
  // A move of an input taken at once stays pending until an update carrying it lands: its lock written or pushed, or its
  // pull request merged, after which the read finds the input locked at the head and nothing is pending. The move is
  // derived from the noted head and the lock, both kept, so a restart of the server keeps it. Every update that starts
  // carries every pending move, whatever started it. One that fails, is stopped, leaves a candidate whose Builds fail,
  // or whose pull request closes unmerged leaves its moves pending; they go with the next update, started by any later
  // move or by a retry: after a failure the retry comes `interval` later, doubling with each failure in a row up to a
  // day, while a person's stop or close waits for the next move or update. A carried head is never started for again
  // by the head watch or input check alone, so nothing loops.

  // The inputs taken at once whose noted head is past their locked revision, with that head; a move held for its cache
  // is not pending until it is ready.
  pending_moves(): { name: string; revision: string }[] {
    const heads = this.state().input_heads ?? {};
    const held = this.held_inputs();
    return (this.reading()?.inputs ?? []).flatMap((input) => {
      const head = heads[input.name];
      return head !== undefined && head.revision !== input.revision && this.takes_at_once(input.name) && !held.has(input.name) ? [{ name: input.name, revision: head.revision }] : [];
    });
  }

  // When the pending moves are next carried by a retry, or null when no retry is due.
  private pending_retry_epoch(): number | null {
    const epoch = this.state().pending_retry?.epoch ?? null;
    return epoch !== null && this.pending_moves().length > 0 ? epoch : null;
  }

  private pending_retry_due(): boolean {
    const epoch = this.pending_retry_epoch();
    return epoch !== null && this.now() >= epoch && fleet_frozen(this.store) === null;
  }

  private async retry_pending(): Promise<void> {
    const names = this.pending_moves().map((move) => move.name);
    this.store.add_event(this.id, this.now(), "info", `Trying ${names.join(", ")} again, still pending`);
    await this.start_update(`retry of ${names.join(", ")}`, true, names);
  }

  // Notes that an update now carries the pending moves, so the head watch and input check do not start for them again.
  private carry(moves: { name: string; revision: string }[]): void {
    const state = this.state();
    const tried = { ...state.input_heads_tried, ...Object.fromEntries(moves.map((move) => [move.name, move.revision])) };
    const retry = state.pending_retry ?? null;
    this.store.save_evaluation(this.id, { ...state, input_heads_tried: tried, pending_retry: retry === null ? null : { ...retry, epoch: null } });
  }

  // Leaves the moves an update carried pending after it did not land, trying them again after a back-off when it failed,
  // and with the next update only when a person stopped or closed it.
  private put_back(why: string, retry: boolean): void {
    const pending = this.pending_moves();
    if (pending.length === 0) return this.store.save_evaluation(this.id, { ...this.state(), pending_retry: null });
    const failures = (this.state().pending_retry?.failures ?? 0) + (retry ? 1 : 0);
    const wait = Math.min(this.settings.interval * 2 ** Math.max(0, failures - 1), pending_retry_cap_in_seconds);
    this.store.save_evaluation(this.id, { ...this.state(), pending_retry: { failures, epoch: retry ? this.now() + wait : null } });
    const names = pending.map((move) => move.name).join(", ");
    const next = retry ? `trying again in ${format_duration(wait)}` : "they go with the next update";
    this.store.add_event(this.id, this.now(), "info", `${names} still pending, as ${why}; ${next}`);
  }

  // Forgets the failures once an update landed; a move noted since stays pending with any retry it had.
  private landed(): void {
    const retry = this.state().pending_retry ?? null;
    if (retry === null) return;
    this.store.save_evaluation(this.id, { ...this.state(), pending_retry: this.pending_moves().length === 0 ? null : { failures: 0, epoch: retry.epoch } });
  }

  // Each input's latest head and when its move is taken, for the flake's page.
  input_heads(): InputHeadView[] {
    const heads = this.state().input_heads ?? {};
    const holds = this.cache_holds();
    const due = this.inputs_update_due_epoch();
    const daily = this.settings.update_at !== null && can_update(this.settings, this.app()) ? latest_slot(this.settings.update_at, this.now()) + 86400 : null;
    return (this.reading()?.inputs ?? []).flatMap((input): InputHeadView[] => {
      const head = heads[input.name];
      if (head === undefined) return [];
      const moved = head.revision !== input.revision;
      const pace = this.takes_at_once(input.name) ? "at_once" : daily !== null || (this.settings.update_every !== null && can_update(this.settings, this.app())) ? "scheduled" : "by_hand";
      return [{ ...head, name: input.name, moved, pace, due_epoch: moved && pace === "scheduled" ? daily ?? due : null, held: holds.get(input.name) ?? null }];
    });
  }

  // Logs a check's failure once, and once more when checks work again.
  private note_check_error(error: string | null): void {
    const state = this.state();
    if ((state.input_check_error ?? null) === error) return;
    this.store.save_evaluation(this.id, { ...state, input_check_error: error });
    if (error !== null) this.store.add_event(this.id, this.now(), "warning", `Could not check the inputs: ${error}`);
    else this.store.add_event(this.id, this.now(), "info", "Checking the inputs works again");
  }

  // ── Waiting for caches ───────────────────────────────────────────────────
  //
  // With wait_for_cache, a move of an input taken at once whose remote is on GitHub is held until the GitHub Actions
  // runs on its new head that wait_for_cache names (by workflow file name or workflow name, the latest run of each) all
  // finished well: while one is queued or running, and while one failed or was cancelled (logged once), the move is
  // neither updated nor carried by any other update, the daily one and one a person starts included, which name every
  // other input instead. With no matching run within `grace` of the head first being seen, the move is taken, as for a
  // repository whose cache workflow did not run on that commit; a lookup that fails counts as no run, so a GitHub that
  // will not answer delays a move by `grace` and no more. Once `max_wait` has passed since the input first moved past
  // its lock, the move is taken anyway, with a warning. An input outside GitHub is taken at once. What GitHub answered
  // is kept with the head, and asked again at most every minute, so a restart of the server holds what was held.
  //
  // An update locks what each input's remote points at when it runs, which may be past the head judged. So every update
  // pins each waiting input it moves at the head found ready (update_plan), and leaves out every other one, a held one
  // and one at its lock when last seen alike, even an update naming no input: such an input is only ever locked where it
  // was, or at a head whose cache was found ready. A head that moved on since is judged afresh by the next poll.

  // Whether a move of the input waits for its cache.
  private waits_for_cache(name: string): boolean {
    return this.settings.wait_for_cache !== null && this.takes_at_once(name);
  }

  // The inputs whose move is held now: waiting for their cache, past their lock at a head not found ready.
  held_inputs(): Set<string> {
    if (this.settings.wait_for_cache === null) return new Set();
    const heads = this.state().input_heads ?? {};
    const waits = this.state().cache_waits ?? {};
    return new Set((this.reading()?.inputs ?? []).flatMap((input) => {
      const head = heads[input.name];
      if (head === undefined || head.revision === input.revision || !this.waits_for_cache(input.name)) return [];
      const wait = waits[input.name];
      return wait?.revision === head.revision && wait.state === "ready" ? [] : [input.name];
    }));
  }

  // Asks GitHub how the cache runs on each held head stand, at most every minute per input, and keeps the answers,
  // forgetting those of inputs no longer past their lock.
  private async judge_caches(): Promise<void> {
    const wait = this.settings.wait_for_cache;
    const kept = this.state().cache_waits ?? {};
    if (wait === null) {
      if (Object.keys(kept).length > 0) this.store.save_evaluation(this.id, { ...this.state(), cache_waits: {} });
      return;
    }
    const heads = this.state().input_heads ?? {};
    const next: Record<string, CacheWait> = {};
    let changed = false;
    for (const input of this.reading()?.inputs ?? []) {
      const head = heads[input.name];
      if (head === undefined || head.revision === input.revision || !this.waits_for_cache(input.name)) {
        changed ||= kept[input.name] !== undefined;
        continue;
      }
      const previous = kept[input.name]?.revision === head.revision ? kept[input.name]! : null;
      // A move whose grace or max_wait ran out is judged again at once, so it is taken on time.
      const out_of_time = this.now() >= (head.moved_epoch ?? head.seen_epoch) + wait.max_wait || (previous?.state === "waiting" && this.now() >= head.seen_epoch + wait.grace);
      const recent = previous !== null && this.now() - previous.checked_epoch < cache_check_interval_in_seconds;
      if (previous !== null && (previous.state === "ready" || (recent && !out_of_time))) {
        next[input.name] = previous;
        continue;
      }
      next[input.name] = await this.judge_cache(input, head, previous);
      changed = true;
    }
    if (changed) this.store.save_evaluation(this.id, { ...this.state(), cache_waits: next });
  }

  // How the cache runs on one input's head stand now, logging what changed.
  private async judge_cache(input: LockedInput, head: InputHead, previous: CacheWait | null): Promise<CacheWait> {
    const wait = this.settings.wait_for_cache!;
    const short = short_revision(head.revision);
    const since = head.moved_epoch ?? head.seen_epoch;
    const now = this.now();
    const event = (level: "info" | "warning", text: string) => this.store.add_event(this.id, now, level, `${input.name}: ${text}`);
    const ready = (reason: string, error: string | null = null): CacheWait => ({ revision: head.revision, state: "ready", reason, checked_epoch: now, error });
    if (now - since >= wait.max_wait) {
      event("warning", `held ${format_duration(wait.max_wait)} for its cache at ${short}${previous === null ? "" : ` (${previous.reason})`}; taking it anyway`);
      return ready(`max_wait of ${format_duration(wait.max_wait)} passed`);
    }
    const branch = input.remote == null ? null : input_branch(input.remote);
    if (branch === null) return ready("not on GitHub");
    let runs: WorkflowRun[] = [];
    let error: string | null = null;
    try {
      if (this.github?.workflow_runs === undefined) throw new Error("the server has no GitHub client");
      runs = await this.github.workflow_runs(`${branch.owner}/${branch.name}`, head.revision);
    } catch (failure) {
      error = clip(failure instanceof Error ? failure.message : String(failure), 300);
    }
    if (error !== null && error !== previous?.error) event("warning", `could not ask GitHub for the cache runs on ${short}: ${error}`);
    const matching = latest_matching(runs, wait.workflows);
    const workflows = wait.workflows.join(", ");
    if (matching.length === 0) {
      if (now - head.seen_epoch >= wait.grace) {
        event("info", `no ${workflows} run appeared on ${short} within ${format_duration(wait.grace)}; taking it`);
        return ready(`no ${workflows} run`, error);
      }
      const held: CacheWait = { revision: head.revision, state: "waiting", reason: `no ${workflows} run on ${short} yet`, checked_epoch: now, error };
      if (previous === null) event("info", `moved to ${short}; waiting for its cache (${held.reason})`);
      return held;
    }
    const names = (some: WorkflowRun[]) => some.map(run_label).join(", ");
    const running = matching.filter((run) => run.status !== "completed");
    if (running.length > 0) {
      const held: CacheWait = { revision: head.revision, state: "running", reason: `${running.map((run) => `${run_label(run)} ${run.status === "in_progress" ? "running" : run.status}`).join(", ")} on ${short}`, checked_epoch: now, error };
      if (previous === null || previous.state === "ready") event("info", `moved to ${short}; waiting for its cache (${held.reason})`);
      return held;
    }
    const failed = matching.filter((run) => !passed_conclusions.includes(run.conclusion ?? ""));
    if (failed.length > 0) {
      const reason = failed.map((run) => `${run_label(run)} ${run.conclusion ?? "failed"}`).join(", ");
      if (previous?.state !== "failed") event("warning", `cache run for ${short} did not pass (${reason}); holding`);
      return { revision: head.revision, state: "failed", reason: `${reason} on ${short}`, checked_epoch: now, error };
    }
    if (previous !== null) event("info", `cache runs on ${short} passed (${names(matching)})`);
    return ready(`${names(matching)} passed`, error);
  }

  // What an update of the inputs named, or of every input when none is, names and pins. Without wait_for_cache it names
  // those, with every pending move, or none for every input. With it, each waiting input whose head was found ready is
  // pinned at that head, and every other waiting input is left out: held, at its lock when last seen, or with no
  // reference that fixes it at a commit. `inputs` empty with `skip` false updates every input.
  private update_plan(named: string[]): { inputs: string[]; pins: Record<string, string>; held: string[]; skip: boolean } {
    const pending = this.pending_moves().map((move) => move.name);
    if (this.settings.wait_for_cache === null) return { inputs: named.length === 0 ? [] : [...new Set([...named, ...pending])], pins: {}, held: [], skip: false };
    const heads = this.state().input_heads ?? {};
    const waits = this.state().cache_waits ?? {};
    const held = this.held_inputs();
    const pins: Record<string, string> = {};
    const kept: string[] = [];
    for (const input of this.reading()?.inputs ?? []) {
      if (input.follows !== null || !this.waits_for_cache(input.name)) continue;
      const head = heads[input.name];
      const ready = head !== undefined && head.revision !== input.revision && !held.has(input.name) && waits[input.name]?.revision === head.revision;
      const pin = ready ? pin_reference(input, head.revision) : null;
      if (pin === null) kept.push(input.name);
      else pins[input.name] = pin;
    }
    const inputs = named.length === 0
      ? (kept.length === 0 ? [] : this.inputs_but(kept))
      : [...new Set([...named, ...(named.some((name) => !kept.includes(name)) ? pending : [])])].filter((name) => !kept.includes(name));
    const moved = inputs.length === 0 ? Object.keys(pins) : inputs.filter((name) => pins[name] !== undefined);
    return { inputs, pins: Object.fromEntries(moved.map((name) => [name, pins[name]!])), held: [...held], skip: inputs.length === 0 && (named.length > 0 || kept.length > 0) };
  }

  // Logs what an update leaves out and pins for wait_for_cache, or why it is skipped, saying what started it; answers why
  // it is skipped, or null when it goes ahead.
  private note_plan(trigger: string, plan: { pins: Record<string, string>; held: string[]; skip: boolean }): string | null {
    const held = plan.held;
    const waits = held.length === 1 ? "waits" : "wait";
    const its = held.length === 1 ? "its" : "their";
    if (plan.skip) {
      const why = held.length > 0 ? `${held.join(", ")} ${waits} for ${its} cache` : "no input it names may move before its cache is found ready";
      this.store.add_event(this.id, this.now(), "info", `${trigger === "schedule" ? "Scheduled update" : `Update on ${trigger}`} skipped: ${why}`);
      return why;
    }
    if (held.length > 0) this.store.add_event(this.id, this.now(), "info", `The update leaves ${held.join(", ")} at ${its} lock, waiting for ${its} cache`);
    const pinned = Object.keys(plan.pins);
    const heads = this.state().input_heads ?? {};
    if (pinned.length > 0) {
      const at = pinned.map((name) => `${name} at ${short_revision(heads[name]?.revision ?? "")}`).join(", ");
      this.store.add_event(this.id, this.now(), "info", `The update pins ${at}, where ${pinned.length === 1 ? "its cache was" : "their caches were"} found ready`);
    }
    return null;
  }

  // Every root input of the lock that follows no other, but those named.
  private inputs_but(names: string[]): string[] {
    return (this.reading()?.inputs ?? []).filter((input) => input.follows === null && !names.includes(input.name)).map((input) => input.name);
  }

  // Why each held move is held and until when, by input name.
  private cache_holds(): Map<string, CacheHold> {
    const wait = this.settings.wait_for_cache;
    const holds = new Map<string, CacheHold>();
    if (wait === null) return holds;
    const heads = this.state().input_heads ?? {};
    const waits = this.state().cache_waits ?? {};
    for (const name of this.held_inputs()) {
      const head = heads[name]!;
      const kept = waits[name]?.revision === head.revision ? waits[name]! : null;
      const state = kept === null || kept.state === "ready" ? "waiting" : kept.state;
      const since_epoch = head.moved_epoch ?? head.seen_epoch;
      const until_epoch = since_epoch + wait.max_wait;
      holds.set(name, {
        state, reason: kept?.reason ?? `not asked yet about ${short_revision(head.revision)}`, since_epoch,
        until_epoch: state === "waiting" ? Math.min(until_epoch, head.seen_epoch + wait.grace) : until_epoch,
      });
    }
    return holds;
  }

  // The last reading with a note for each held move, as the flake's page and list_flakes show it.
  reading_view(): FlakeReading | null {
    const reading = this.reading();
    const holds = this.cache_holds();
    if (reading === null || holds.size === 0) return reading;
    const notes = [...holds].map(([name, hold]): Message => ({
      level: hold.state === "failed" ? "warning" : "info",
      text: `${name} waits for its cache: ${hold.reason}; taken within ${format_duration(Math.max(0, hold.until_epoch - this.now()))} at the latest`,
    }));
    return { ...reading, messages: [...reading.messages, ...notes] };
  }

  // ── Pull request upkeep ──────────────────────────────────────────────────

  // Looks after the update's open pull request each cycle: brings it up to date with its base, sets it to merge, or
  // closes it once its checks fail or it conflicts, and then updates afresh once `interval` has passed. Once the pull
  // request it watched merges, by GitHub's auto-merge or a person, the flake is read at once rather than after
  // `interval`, and what the new revision starts names the update job that opened it as its parent.
  private async tend_pull_request(): Promise<void> {
    const watched = this.state().watched_pull_request ?? null;
    const token = await this.run_token();
    // With neither the App's installation on the repository nor a push_ssh_key, no update opened a pull request to tend.
    if (token?.repository !== true && this.settings.push_ssh_key === null) return;
    const operation = tend_pull_request_operation(this.settings, watched?.number ?? null, token, watched?.held === true);
    const result = await this.agents.get(this.settings.host).run(operation, { timeout_in_seconds: this.settings.timeout, stdin: token?.repository === true ? token.token : null });
    const tended = result.exit_code === 0 ? parse_tended(result.stdout) : null;
    if (tended === null) return this.note_tend_error(clip(result.stderr || result.stdout, 400) || `Looking after the pull request exited ${result.exit_code}`);
    this.note_tend_error(null);
    const pull = `pull request #${tended.number}`;
    if (tended.action === "updated") this.store.add_event(this.id, this.now(), "info", `Brought ${pull} up to date with its base branch`);
    if ((tended.action === "waiting" || tended.action === "updated") && tended.number !== null) this.watch_pull_request(tended.number);
    if (tended.action === "merged") return this.read_merged(pull, watched?.update_job_id ?? null);
    if (tended.action === "unmerged") {
      this.store.save_evaluation(this.id, { ...this.state(), watched_pull_request: null });
      this.store.add_event(this.id, this.now(), "info", `${capitalise(pull)} was closed without merging`);
      return this.put_back(`${pull} was closed without merging`, false);
    }
    if (tended.action !== "closed") return;
    const retry = this.now() + this.settings.interval;
    this.store.save_evaluation(this.id, { ...this.state(), retry_update_epoch: retry, watched_pull_request: null });
    this.store.add_event(this.id, this.now(), "warning", `Closed ${pull} because ${tended.reason}; updating again in ${format_duration(this.settings.interval)}`);
    this.put_back(`X-Nix closed ${pull}`, true);
  }

  // Keeps the number of the pull request the last update opened, once a look finds it open.
  private watch_pull_request(number: number): void {
    const watched = this.state().watched_pull_request ?? null;
    if (watched === null || watched.number === number) return;
    this.store.save_evaluation(this.id, { ...this.state(), watched_pull_request: { ...watched, number } });
  }

  // Reads the flake at once after its update pull request merged, as a push does, and has everything naming it evaluate
  // when the revision moved, naming the update job as their parent.
  private async read_merged(pull: string, update_job_id: number | null): Promise<void> {
    this.store.save_evaluation(this.id, { ...this.state(), watched_pull_request: null });
    this.store.add_event(this.id, this.now(), "info", `${capitalise(pull)} merged; reading the flake`);
    const read = await this.read("update", update_job_id);
    this.landed();
    if (!read.changed) return;
    // The merged pull request landed the revision its update made.
    if (update_job_id !== null && read.revision !== null) this.store.set_job_revision(update_job_id, read.revision.id);
    this.on_updated(this, update_job_id);
  }

  private retry_due(): boolean {
    const retry = this.state().retry_update_epoch ?? null;
    return retry !== null && this.now() >= retry;
  }

  private async retry_update(): Promise<void> {
    this.store.save_evaluation(this.id, { ...this.state(), retry_update_epoch: null });
    await this.start_update("retry after its pull request closed", true);
  }

  // Logs a failure to look after the pull request once, and once more when it works again.
  private note_tend_error(error: string | null): void {
    const state = this.state();
    if ((state.tend_error ?? null) === error) return;
    this.store.save_evaluation(this.id, { ...state, tend_error: error });
    if (error !== null) this.store.add_event(this.id, this.now(), "warning", `Could not look after the update's pull request: ${error}`);
    else this.store.add_event(this.id, this.now(), "info", "Looking after the update's pull request works again");
  }

  // ── Daily update ─────────────────────────────────────────────────────────

  // The latest daily slot when it is newer than the one last handled; a schedule seen for the first time starts at its next slot.
  update_due(): number | null {
    if (this.settings.update_at === null || !can_update(this.settings, this.app())) return null;
    const state = this.state();
    return due_slot(this.settings.update_at, this.now(), state.scheduled_update, (slot) => this.store.save_evaluation(this.id, { ...state, scheduled_update: slot }));
  }

  private async launch_scheduled(slot: number): Promise<void> {
    const frozen = fleet_frozen(this.store);
    if (frozen !== null) {
      this.store.save_evaluation(this.id, { ...this.state(), scheduled_update: slot });
      this.store.add_event(this.id, this.now(), "info", `Scheduled update skipped: ${frozen}`);
      return;
    }
    // A move held for its cache stays at its lock: the daily update names every other input instead (update_plan).
    await this.read_if_stale();
    const plan = this.update_plan([]);
    const inputs = plan.inputs;
    if (this.note_plan("schedule", plan) !== null) {
      this.store.save_evaluation(this.id, { ...this.state(), scheduled_update: slot });
      return;
    }
    const launched = await this.launch("schedule", inputs, plan.pins);
    // A host that never answered started nothing, so a later cycle may try again.
    if (launched.unreachable) {
      this.store.add_event(this.id, this.now(), "warning", `Could not start the scheduled update: ${launched.error}`);
      return;
    }
    this.store.save_evaluation(this.id, { ...this.state(), scheduled_update: slot });
    if (launched.job_id === null) this.record_failed_launch("schedule", launched.error, inputs, plan.pins);
    else this.store.add_event(this.id, this.now(), "info", "Scheduled update started");
  }

  // ── Actions ──────────────────────────────────────────────────────────────

  // Updates the flake's lock, naming in the job what started it; one that starts by itself, as a push does, is refused
  // while the fleet is frozen.
  update(trigger = "manual", automatic = false): Promise<FlakeActionOutcome> {
    return this.serial(() => this.start_update(trigger, automatic));
  }

  // Starts an update of the inputs named, with every move still pending, or of every input when none is named.
  private async start_update(trigger: string, automatic = false, named: string[] = []): Promise<FlakeActionOutcome> {
    const frozen = automatic ? fleet_frozen(this.store) : null;
    if (frozen !== null) {
      this.store.add_event(this.id, this.now(), "info", `Update on ${trigger} skipped: ${frozen}`);
      return { ok: false, message: `Not updating: ${frozen}`, job_id: null };
    }
    const refusal = this.update_refusal();
    if (refusal !== null) return { ok: false, message: refusal, job_id: null };
    // A move held for its cache rides along with no update: one naming no input names every other one instead, leaving
    // the held ones at their lock, and each waiting input it moves is pinned at the head found ready (update_plan).
    await this.read_if_stale();
    const plan = this.update_plan(named);
    const inputs = plan.inputs;
    const skipped = this.note_plan(trigger, plan);
    if (skipped !== null) return { ok: false, message: `Not updating: ${skipped}`, job_id: null };
    const also = named.length === 0 ? [] : inputs.filter((name) => !named.includes(name));
    if (also.length > 0) this.store.add_event(this.id, this.now(), "info", `The update also carries ${also.join(", ")}, still pending`);
    const launched = await this.launch(trigger, inputs, plan.pins);
    if (launched.job_id === null) {
      const job_id = this.record_failed_launch(trigger, launched.error, inputs, plan.pins);
      return { ok: false, message: `Could not start the update: ${launched.error}`, job_id };
    }
    this.store.add_event(this.id, this.now(), "info", "Update started");
    return { ok: true, message: "Update started", job_id: launched.job_id };
  }

  // ── Jobs ─────────────────────────────────────────────────────────────────

  // Starts the update, handing its run the server App's token on stdin when it reaches GitHub through the App; the token
  // is taken to last the update's whole timeout where GitHub allows, as the push comes last.
  private async launch(trigger: string, inputs: string[] = [], pins: Record<string, string> = {}): Promise<Launched> {
    const token = await this.run_token(this.settings.update_timeout);
    const access: AppAccess | null = token === null ? null : { repository: token.repository, nix: token.nix };
    this.launch_access = access;
    const repository = github_repository(this.settings.url);
    if (pushes_to_github(this.settings, this.app()) && !pushes_to_github(this.settings, access?.repository === true)) {
      this.put_back("the update could not start", true);
      return { job_id: null, error: `The server's GitHub App is not installed on ${repository?.name ?? this.settings.url}, and the flake names no push_ssh_key`, unreachable: false };
    }
    const stdin = token !== null && wants_run_token(this.settings, access) ? token.token : null;
    const pending = this.pending_moves();
    const launched = await launch_job(this.store, this.agents, this.now, { ...this.update_request(trigger, inputs, access, pins), stdin });
    // Every update carries the pending moves it names: one naming inputs names them all (update_plan), and one naming none
    // updates every input.
    if (launched.job_id !== null) this.carry(inputs.length === 0 ? pending : pending.filter((move) => inputs.includes(move.name)));
    else if (!launched.unreachable) this.put_back("the update could not start", true);
    return launched;
  }

  // Keeps an update that could not start in the history, with why.
  private record_failed_launch(trigger: string, error: string, inputs: string[] = [], pins: Record<string, string> = {}): number {
    return record_failed_job(this.store, this.now, this.update_request(trigger, inputs, this.launch_access, pins), error);
  }

  // The update's job; its operation says how it reaches GitHub, while the token itself only ever travels on the run's stdin.
  // With check_update "build", a github: flake's update leaves a candidate for the deployments' Builds, when any names it.
  private update_request(trigger: string, inputs: string[], access: AppAccess | null, pins: Record<string, string> = {}): LaunchRequest {
    const candidate = builds_candidate(this.settings, access?.repository === true) && this.candidate_builders(this).length > 0;
    const operation = update_operation(this.settings, this.checked_attributes(this), inputs, access, candidate, pins);
    return { owner: this.id, kind: "update", noun: "update", agent: this.settings.host, operation, trigger };
  }

  // Follows the update's run, or, once the run left a candidate, the Builds of it.
  private async poll_job(job: Job): Promise<void> {
    if (job.run_id === null) return this.step_builds(job);
    const goes_on = (job_id: number) => candidate_of(this.store.job(job_id)) !== null;
    const followed = await follow_job(this.store, this.agents, job, this.now, { noun: "update", timeout_in_seconds: this.settings.update_timeout, goes_on });
    if (followed.outcome === "unreachable") return;
    const finished = this.store.job(job.id)!;
    const last_line = last_output_line(finished.output) ?? "";
    if (last_line !== "") this.store.set_progress(job.id, last_line);
    if (finished.state === "running" && finished.run_id === null) return this.begin_builds(finished);
    if (followed.outcome === "running") return;
    await this.ended(finished);
  }

  // Keeps how the update ended, has the flake read, and tells everything naming it when it changed. An update that opened
  // or updated its pull request is watched until that pull request merges or closes, held from merging when its
  // candidate's Builds failed.
  private async ended(finished: JobWithOutput, held = false): Promise<void> {
    const job = finished;
    const succeeded = finished.state === "succeeded";
    const summary = succeeded ? last_output_line(finished.output) || "Finished" : finished.error ?? "The update failed";
    const opened = succeeded || held ? opened_pull_request(finished.output) : undefined;
    const watching = opened === undefined ? {} : { watched_pull_request: { number: opened, update_job_id: job.id, ...(held ? { held } : {}) } };
    this.store.save_evaluation(this.id, { ...this.state(), last_update: { job_id: job.id, succeeded, finished_epoch: this.now(), summary }, ...watching });
    const stopped = finished.state === "stopped";
    this.store.add_event(this.id, this.now(), succeeded || stopped ? "info" : "error", succeeded ? `Update finished: ${summary}` : `Update ${stopped ? "stopped" : "failed"}: ${summary}`);
    const read = await this.read(succeeded ? "update" : "read", succeeded ? job.id : null);
    // An update that moved the flake made the revision the read finds.
    if (succeeded && read.changed && read.revision !== null) this.store.set_job_revision(job.id, read.revision.id);
    if (succeeded || read.changed) this.on_updated(this, job.id);
    // A direct push or write landed what the update carried; one that opened a pull request lands as that merges.
    if (succeeded && opened === undefined) this.landed();
    else if (!succeeded) {
      this.put_back(stopped ? `update #${job.id} was stopped` : held ? `the candidate of update #${job.id} did not build` : `update #${job.id} failed`, !stopped);
    }
    // A pull request whose candidate's Builds passed is set to merge now rather than on the next cycle.
    if (succeeded && opened !== undefined && candidate_of(finished) !== null && tends_pull_request(this.settings, this.app())) await this.tend_pull_request();
  }

  // ── Update builds ────────────────────────────────────────────────────────
  //
  // With check_update "build", a github: flake's update evaluates the new lock and leaves its commit on update_branch as
  // a candidate (with land_update "pull_request", as the head of its pull request, not set to merge). Its job then goes
  // on with no run of its own, as Build all does, as the parent of one Build per deployment naming the flake, each named
  // by the deployment as its target and built at the candidate commit as that deployment builds: on its build host, by
  // its cache's build, which pushes, when a cache builds it, one system build at a time on each host (build_gate.ts).
  // A failed Build fails only itself; once every Build ended, the update lands when all passed (its pull request is set
  // to merge, or a Land job puts the candidate's lock on the branch) and else fails naming the deployments that did not
  // build, leaving its pull request open but held from merging. Nothing supersedes the Builds, as no other update starts
  // while one runs; stopping the update stops its Builds. An older agent, which ignores the candidate, builds inside the
  // update as before and lands, and its update ends with its run.

  // The update's memory while it builds its candidate, rebuilt from its output when the server lost it.
  private update_builds_memory(parent: Job): UpdateBuildsMemory | null {
    const memory = this.state().update_builds ?? null;
    if (memory?.job_id === parent.id) return memory;
    const candidate = candidate_of(this.store.job(parent.id));
    if (candidate === null) return null;
    const deployments = [...new Set([
      ...this.store.child_jobs(parent.id).flatMap((child) => (child.kind === "build" && child.target !== null ? [child.target] : [])),
      ...this.candidate_builders(this).map((builder) => builder.id),
    ])];
    return { job_id: parent.id, ...candidate, deployments, lands: !candidate.pull_request, stopped_by: null };
  }

  private remember_builds(memory: UpdateBuildsMemory | null): void {
    this.store.save_evaluation(this.id, { ...this.state(), update_builds: memory });
  }

  // Starts the Builds of the candidate the update's run left.
  private async begin_builds(parent: JobWithOutput): Promise<void> {
    const memory = this.update_builds_memory(parent)!;
    this.remember_builds(memory);
    const names = memory.deployments.join(", ");
    this.store.append_output(parent.id, `The new lock lands once a Build of it passes for each deployment: ${names}\n`);
    this.store.add_event(this.id, this.now(), "info", `Update left candidate ${short_revision(memory.commit)} on ${memory.branch}; building it for ${names}`);
    await this.step_builds(parent);
  }

  // Takes the update one step: follows its running Builds and Land, starts the Build of each deployment waiting on a host
  // that builds nothing else, lands the candidate once every Build passed, and ends the update once nothing is left.
  private async step_builds(parent: Job): Promise<void> {
    const memory = this.update_builds_memory(parent);
    // An update with no run and no candidate, which no server leaves, has nothing to follow.
    if (memory === null) return this.end_builds(parent, null, "failed", "The update's candidate is gone");
    const builders = new Map(this.candidate_builders(this).map((builder) => [builder.id, builder]));
    for (const child of this.store.child_jobs(parent.id)) {
      if (child.state !== "running" || child.run_id === null) continue;
      await this.follow_child(parent, child, builders.get(child.target ?? ""));
    }
    const frozen = fleet_frozen(this.store);
    if (memory.stopped_by === null && frozen === null) await this.start_builds(parent, memory, builders);
    const children = this.store.child_jobs(parent.id);
    const build_of = (id: string) => children.findLast((child) => child.kind === "build" && child.target === id) ?? null;
    // A deployment gone from the config since the update began is not built.
    const deployments = memory.deployments.filter((id) => builders.has(id) || build_of(id) !== null);
    const results = deployments.map((id) => ({ id, result: candidate_result(build_of(id)) }));
    const running = children.filter((child) => child.state === "running");
    const waiting = memory.stopped_by === null ? deployments.filter((id) => build_of(id) === null) : [];
    if (running.length > 0 || waiting.length > 0) {
      const built = results.filter((entry) => entry.result === "built").length;
      const building = running.filter((child) => child.kind === "build").map((child) => child.target ?? `#${child.id}`);
      const progress = running.some((child) => child.kind === "land") ? "Landing the new lock" : [
        `${built} of ${results.length} Builds passed`, building.length > 0 ? `building ${building.join(", ")}` : null,
        waiting.length > 0 ? `${waiting.length} waiting${frozen === null ? "" : ` while ${frozen}`}` : null,
      ].filter((part) => part !== null).join("; ");
      this.store.set_progress(parent.id, progress);
      return;
    }
    const failed = results.filter((entry) => entry.result !== "built").map((entry) => `${entry.id} (${entry.result})`);
    const built = results.filter((entry) => entry.result === "built").map((entry) => entry.id);
    const summary = `${built.length} of ${results.length} Builds passed${built.length > 0 ? `: ${built.join(", ")}` : ""}`;
    if (memory.stopped_by !== null) return this.end_builds(parent, memory, "stopped", `Stopped by ${memory.stopped_by}: ${summary}`);
    if (failed.length > 0) {
      const left = memory.lands ? `left on ${memory.branch}` : "left in its pull request, which is not set to merge";
      return this.end_builds(parent, memory, "failed", `The new lock does not build for ${failed.join(", ")}, so it does not land; it is ${left}`);
    }
    if (!memory.lands) return this.end_builds(parent, memory, "succeeded", `${summary}; the pull request lands as it merges`);
    const land = children.findLast((child) => child.kind === "land") ?? null;
    if (land === null) return this.start_land(parent, memory);
    if (land.state === "succeeded") return this.end_builds(parent, memory, "succeeded", `${summary}; landed the new lock`);
    return this.end_builds(parent, memory, "failed", `${summary}, but the new lock could not land: ${land.error ?? "the Land failed"}`);
  }

  // Follows one running Build or Land, keeping what a Build built once it ends.
  private async follow_child(parent: Job, child: Job, builder: CandidateBuilder | undefined): Promise<void> {
    const translate = child.kind === "build" ? build_translation(this.store, child, this.now) : null;
    const timeout = child.kind === "land" ? this.settings.update_timeout : null;
    const followed = await follow_job(this.store, this.agents, child, this.now, { noun: child.kind === "land" ? "landing" : "build", timeout_in_seconds: timeout, translate });
    if (followed.outcome !== "ended") return;
    const finished = this.store.job(child.id)!;
    const what = child.kind === "land" ? "Land" : `${child.target}: Build`;
    this.store.append_output(parent.id, `${what} #${child.id} ${finished.state === "succeeded" ? "passed" : `${finished.state}: ${finished.error ?? "the job failed"}`}\n`);
    if (child.kind === "build") builder?.ended(finished);
  }

  // Starts the Build of each deployment waiting for one: one on each host that is up, or can be woken, and builds no
  // other system now.
  private async start_builds(parent: Job, memory: UpdateBuildsMemory, builders: Map<string, CandidateBuilder>): Promise<void> {
    const children = this.store.child_jobs(parent.id);
    const started = new Set(children.flatMap((child) => (child.kind === "build" && child.target !== null ? [child.target] : [])));
    const unreachable_hosts = new Set<string>();
    // The highest build_priority goes first, as the build host's gate would let it.
    const ranked = [...memory.deployments].sort((a, b) => (builders.get(b)?.priority() ?? 0) - (builders.get(a)?.priority() ?? 0));
    for (const id of ranked) {
      const builder = builders.get(id);
      if (builder === undefined || started.has(id)) continue;
      const agent = builder.agent();
      const host = builder.host_name(agent);
      const waiter = { key: `flake:${this.id}:${id}`, name: id, priority: builder.priority(), now: this.now(), asks_within: this.settings.job_poll };
      if (unreachable_hosts.has(host) || build_host_gate.blocker(this.store, host, this.agents.own_host, waiter) !== null) continue;
      const operation = builder.operation(memory.commit);
      const request = { owner: this.id, kind: "build" as const, noun: `build of ${id}`, agent, trigger: parent.trigger, parent_job_id: parent.id, target: id };
      if (operation === null) {
        record_failed_job(this.store, this.now, { ...request, operation: { kind: "programs", steps: [] } }, `${id}'s flake cannot be fixed at commit ${memory.commit}`);
        this.store.append_output(parent.id, `${id}: its flake cannot be fixed at the candidate commit\n`);
        continue;
      }
      const launched = await build_host_gate.hold(host, () => launch_job(this.store, this.agents, this.now, { ...request, operation }));
      // A host that never answered started nothing, so a later step tries again.
      if (launched.unreachable) {
        unreachable_hosts.add(host);
        continue;
      }
      if (launched.job_id === null) {
        record_failed_job(this.store, this.now, { ...request, operation }, launched.error);
        this.store.append_output(parent.id, `${id}: could not start its Build: ${launched.error}\n`);
        continue;
      }
      this.store.append_output(parent.id, `${id}: Build #${launched.job_id} started on ${host}\n`);
    }
  }

  // Starts the Land that puts the candidate's lock on the branch, once every Build passed.
  private async start_land(parent: Job, memory: UpdateBuildsMemory): Promise<void> {
    const token = await this.run_token(this.settings.update_timeout);
    const access: AppAccess | null = token === null ? null : { repository: token.repository, nix: token.nix };
    const operation = land_operation(this.settings, memory.commit, access);
    const request = { owner: this.id, kind: "land" as const, noun: "landing", agent: this.settings.host, operation, trigger: parent.trigger, parent_job_id: parent.id };
    const launched = await launch_job(this.store, this.agents, this.now, { ...request, stdin: access?.repository === true ? token!.token : null });
    if (launched.unreachable) return;
    if (launched.job_id === null) {
      record_failed_job(this.store, this.now, request, launched.error);
      return this.end_builds(parent, memory, "failed", `Every Build passed, but the Land could not start: ${launched.error}`);
    }
    this.store.append_output(parent.id, `Every Build passed; landing the new lock (Land #${launched.job_id})\n`);
    this.store.set_progress(parent.id, "Landing the new lock");
  }

  // Ends the update once its Builds, and its Land, have.
  private async end_builds(parent: Job, memory: UpdateBuildsMemory | null, state: "succeeded" | "failed" | "stopped", summary: string): Promise<void> {
    this.store.append_output(parent.id, `${summary}\n`);
    this.store.set_progress(parent.id, summary);
    this.store.finish_job(parent.id, state, state === "succeeded" ? 0 : null, state === "succeeded" ? null : summary, this.now());
    this.remember_builds(null);
    await this.ended(this.store.job(parent.id)!, state === "failed" && memory !== null && !memory.lands && memory.stopped_by === null);
  }

  // Stops an update building its candidate: its running Builds and Land are stopped, no more start, and it ends once they
  // have. Null for any other job, which is stopped as usual.
  stop_before_start(job_id: number, by: string): Promise<{ ok: boolean; message: string; job_id: number } | null> {
    return this.serial(async () => {
      const parent = this.running_job();
      if (parent?.id !== job_id || parent.run_id !== null) return null;
      const memory = this.update_builds_memory(parent);
      if (memory === null) return null;
      this.remember_builds({ ...memory, stopped_by: by });
      this.store.append_output(parent.id, `${by} stopped the update; its running Builds are stopped and no more start\n`);
      this.store.add_event(this.id, this.now(), "warning", `${by} stopped update #${parent.id}`);
      for (const child of this.store.child_jobs(parent.id)) {
        if (child.state === "running") await stop_job(this.store, this.agents, child.id, by, this.now);
      }
      await this.step_builds(parent);
      return { ok: true, message: `Stopping update #${parent.id}: its running Builds are stopped and no more start`, job_id };
    });
  }
}

// Whether a reading was saved by an earlier version that left out what reading the lock now keeps: an input's remote
// (absent where a fresh reading has null), or the directory its flake sits in (absent where a fresh one has null).
function stale_reading(reading: FlakeReading): boolean {
  return reading.inputs.some((input) => input.remote === undefined || (input.remote !== null && input.remote.dir === undefined));
}

// The candidate an update's run left, as its last lines name it, with whether it left it in a pull request; null when
// it left none, as an older agent's or one finding every input current does.
function candidate_of(job: JobWithOutput | null): { commit: string; branch: string; pull_request: boolean } | null {
  if (job === null) return null;
  const line = candidate_line.exec(job.output);
  if (line === null || !job.command.includes('"candidate":')) return null;
  return { commit: line[1]!, branch: line[2]!, pull_request: opened_pull_request(job.output) !== undefined };
}

// How one deployment's Build of the candidate ended, or that it never started, as for an update stopped first.
function candidate_result(child: Job | null): CandidateResult {
  if (child === null || child.state === "running") return "not started";
  if (child.state === "succeeded") return "built";
  return child.state === "stopped" || child.state === "superseded" ? "stopped" : "failed";
}

// ── Helpers ──────────────────────────────────────────────────────────────────

// The number of the pull request an update says it opened or updated, null when its line names none, or undefined
// when it opened none.
function opened_pull_request(output: string): number | null | undefined {
  const line = /^(?:Opened|Updated) pull request (\S+)$/m.exec(output);
  if (line === null) return undefined;
  const number = /\/pull\/(\d+)$/.exec(line[1]!)?.[1];
  return number === undefined ? null : Number(number);
}

// The latest run of each workflow wait_for_cache names, matched by its file's name (or path) or its name.
function latest_matching(runs: WorkflowRun[], workflows: string[]): WorkflowRun[] {
  const latest = new Map<string, WorkflowRun>();
  for (const run of runs) {
    const path = run.path.replace(/@.*$/, "");
    const file = path.split("/").at(-1) ?? path;
    if (!workflows.some((workflow) => workflow === file || workflow === path || workflow === run.name)) continue;
    const key = path || run.name;
    const known = latest.get(key);
    if (known === undefined || run.created_at > known.created_at) latest.set(key, run);
  }
  return [...latest.values()];
}

// A run as the flake's events name it: its workflow's file name, else its name.
function run_label(run: WorkflowRun): string {
  return run.path.replace(/@.*$/, "").split("/").at(-1) || run.name;
}

function capitalise(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function parse_heads(raw: string): RemoteHeads[] | null {
  try {
    const value: unknown = JSON.parse(raw);
    return array_of(is_remote_heads)(value) ? value : null;
  } catch {
    // Output that is not JSON reads as no heads.
    return null;
  }
}

// The last line of the agent's answer, read as what it did to the pull request; null when it is not one.
function parse_tended(raw: string): TendedPullRequest | null {
  try {
    const value: unknown = JSON.parse(raw.trim().split("\n").at(-1) ?? "");
    return is_tended(value) ? value : null;
  } catch {
    // Output that is not JSON reads as no answer.
    return null;
  }
}

const tended_actions = ["none", "waiting", "updated", "merged", "closed", "unmerged"];

function is_tended(value: unknown): value is TendedPullRequest {
  return typeof value === "object" && value !== null && tended_actions.includes(String((value as { action?: unknown }).action));
}

const is_remote_heads = shape<RemoteHeads>({ exit_code: is_number, heads: record_of(is_string), error: is_string });
