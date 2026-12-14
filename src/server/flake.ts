// One flake: its lock's inputs and how old they are, and the Update that moves them on, for every deployment and cache naming it.
//
// Every `interval` the flake's host reads `nix flake metadata`, which gives the revision, when the flake last changed and
// each locked input. Update runs as a long run on that host that outlives a restart of the server: a local checkout's
// lock is written in place, and a github: flake is cloned, updated and pushed back, each only once every deployment and
// cache naming the flake evaluates, or builds, against the new lock. A github: flake pushes over HTTPS with a token of
// the server's GitHub App when the App is installed on its repository, else with its `push_ssh_key`; every job that
// reaches GitHub is handed such a token on its run's stdin, never in the operation the job keeps. With
// `update_at` it also runs daily. Every `input_check_interval` the host asks each input's Git remote where its branch
// points, with `git ls-remote` rather than a forge's API, and updates as soon as one moved. Once an update ends well, or
// a read finds the flake changed since the last one, every deployment and cache naming the flake evaluates afresh.

// ── Imports ──────────────────────────────────────────────────────────────────

import { format_age, format_duration } from "@x-tech-laboratories/x-app/durations";

import type { AgentPool } from "./agents/agent.ts";
import { level_of_status, worse, type FlakeSettings, type Status } from "./config.ts";
import { fleet_frozen } from "./fleet_freeze.ts";
import { due_slot } from "./schedule.ts";
import type { RemoteHeads, TendedPullRequest } from "../shared/operations.ts";
import { clip, last_output_line } from "../shared/text.ts";
import type { JobToken } from "./github_app.ts";
import {
  can_update, metadata_operation, pushes_to_github, remote_heads_operation, tend_pull_request_operation, tends_pull_request, update_operation, wants_run_token, type AppAccess,
} from "./nixos/commands.ts";
import { github_repository, parse_metadata, resolve_ref, short_revision, type LockedInput } from "./nixos/flake.ts";
import { follow_job, launch_job, record_failed_job, type LaunchRequest, type Launched } from "./runs.ts";
import type { Job, Store } from "./store.ts";
import type { FlakeReading, UpdateOutcome, Message } from "../shared/api_types.ts";
import { array_of, is_number, is_string, record_of, shape } from "../shared/guards.ts";
export type { FlakeReading, UpdateOutcome } from "../shared/api_types.ts";

// ── Shapes ───────────────────────────────────────────────────────────────────

// How often a watched update pull request is looked at, at most.
const watched_pull_request_interval_in_seconds = 60;

// What the flake remembers between cycles.
export interface FlakeState {
  // The last daily update slot handled.
  scheduled_update?: number;
  last_update?: UpdateOutcome;
  // The commit each input's remote was at when it last started an update, so a failing update is not retried every check.
  input_heads_tried?: Record<string, string>;
  // Why the last check of the inputs failed, so one failure is logged once.
  input_check_error?: string | null;
  // When to update again, after X-Nix closed the update's pull request; null or absent when none is due.
  retry_update_epoch?: number | null;
  // Why the last look after the update's pull request failed, so one failure is logged once.
  tend_error?: string | null;
  // Why the server's GitHub App last gave no token, so one failure is logged once.
  github_token_error?: string | null;
  // The update pull request X-Nix last saw open, null until a look finds its number, and the update job that last opened
  // or updated it, which what its merge starts names as its parent; null or absent when none is watched.
  watched_pull_request?: { number: number | null; update_job_id: number } | null;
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
  // The server's GitHub App, which hands each job reaching GitHub a token of its own; absent leaves every flake to its own settings.
  github?: FlakeGithub;
  // The time in seconds, which tests set.
  now?: () => number;
}

// What a flake asks of the server's GitHub App: whether it holds one, and a token for one run.
export interface FlakeGithub {
  connected(): boolean;
  job_token(repository: string | null, lasting?: number): Promise<JobToken | null>;
}

const flake_job_kinds: Job["kind"][] = ["update"];

// ── Flake ────────────────────────────────────────────────────────────────────

export class Flake {
  // Replaced as a whole when the config is read again.
  settings: FlakeSettings;
  private readonly store: Store;
  private readonly agents: AgentPool;
  private readonly on_updated: (flake: Flake, job_id: number | null) => void;
  private readonly checked_attributes: (flake: Flake) => string[];
  private readonly auto_switched_by: (flake: Flake) => string[];
  private readonly github: FlakeGithub | null;
  private readonly now: () => number;
  // How the update last launched reached GitHub, so one that could not start is kept as it was asked for.
  private launch_access: AppAccess | null = null;
  // Cycles and actions run one at a time.
  private queue: Promise<unknown> = Promise.resolve();

  constructor(settings: FlakeSettings, options: FlakeOptions) {
    this.settings = settings;
    this.store = options.store;
    this.agents = options.agents;
    this.on_updated = options.on_updated ?? (() => {});
    this.checked_attributes = options.checked_attributes ?? (() => []);
    this.auto_switched_by = options.auto_switched_by ?? (() => []);
    this.github = options.github ?? null;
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

  // How often the poller cycles the flake while no update runs: at least every minute while its update pull request is
  // watched, so its merge is seen soon.
  idle_interval(): number {
    const interval = this.checks_inputs() ? Math.min(this.settings.interval, this.settings.input_check_interval!) : this.settings.interval;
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
      if ((options.force_eval || this.read_due()) && (await this.read())) this.on_updated(this, null);
      // A frozen fleet asks no remote, so an input that moved meanwhile starts its update once the fleet thaws.
      if (this.checks_inputs() && fleet_frozen(this.store) === null) await this.check_inputs();
      if (tends_pull_request(this.settings, this.app()) && this.running_job() === null) await this.tend_pull_request();
    });
  }

  // Whether `interval` has passed since the last read, or the last read predates the inputs' remotes.
  private read_due(): boolean {
    const reading = this.reading();
    if (reading === null || reading.inputs.some((input) => input.remote === undefined)) return true;
    return this.now() - reading.checked_epoch >= this.settings.interval;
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

  // Reads the metadata and lock, keeping the last good values when the read fails, and answers whether the flake changed
  // since the last good read.
  private async read(): Promise<boolean> {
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
    return metadata !== null && previous !== null
      && (metadata.revision !== previous.revision || metadata.last_modified_epoch !== previous.last_modified_epoch);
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
      messages.push({ level: "warning", text: `Updates land unchecked, and ${switching.join(", ")} switch to them automatically: set check_update to build` });
    }
    if (this.checks_inputs() && this.settings.watch_inputs === null && this.settings.land_update !== "pull_request") {
      const review = this.settings.url.startsWith("github:") ? ", or land_update to pull_request to review each one" : "";
      messages.push({ level: "info", text: `Any input that moves upstream is updated and lands on the branch at once: set watch_inputs to pick which${review}` });
    }
    return messages;
  }

  // ── Input check ──────────────────────────────────────────────────────────

  // Asks each watched input's remote where it points, and starts an update when one moved past its locked revision.
  private async check_inputs(): Promise<void> {
    const inputs = this.watched_inputs();
    if (inputs.length === 0) return;
    const operation = remote_heads_operation(inputs.map((input) => input.remote!));
    const result = await this.agents.get(this.settings.host).run(operation, { timeout_in_seconds: this.settings.timeout });
    const answers = result.exit_code === 0 ? parse_heads(result.stdout) : null;
    if (answers === null) return this.note_check_error(clip(result.stderr || result.stdout, 400) || `The check exited ${result.exit_code}`);
    const failed = inputs.flatMap((input, index) => (answers[index]?.exit_code === 0 ? [] : [`${input.name}: ${answers[index]?.error || "no answer"}`]));
    this.note_check_error(failed.length === 0 ? null : clip(failed.join("; "), 400));
    const tried = this.state().input_heads_tried ?? {};
    const moved = inputs.flatMap((input, index) => {
      const head = resolve_ref(input.remote!.ref, answers[index]?.heads ?? {});
      return head !== null && head !== input.revision && head !== tried[input.name] ? [{ name: input.name, head }] : [];
    });
    if (moved.length === 0) return;
    this.store.save_evaluation(this.id, { ...this.state(), input_heads_tried: { ...tried, ...Object.fromEntries(moved.map((input) => [input.name, input.head])) } });
    const names = moved.map((input) => input.name).join(", ");
    this.store.add_event(this.id, this.now(), "info", `${names} moved upstream; updating`);
    await this.start_update(`input ${names}`);
  }

  // Logs a check's failure once, and once more when checks work again.
  private note_check_error(error: string | null): void {
    const state = this.state();
    if ((state.input_check_error ?? null) === error) return;
    this.store.save_evaluation(this.id, { ...state, input_check_error: error });
    if (error !== null) this.store.add_event(this.id, this.now(), "warning", `Could not check the inputs: ${error}`);
    else this.store.add_event(this.id, this.now(), "info", "Checking the inputs works again");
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
    const operation = tend_pull_request_operation(this.settings, watched?.number ?? null, token);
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
      return;
    }
    if (tended.action !== "closed") return;
    const retry = this.now() + this.settings.interval;
    this.store.save_evaluation(this.id, { ...this.state(), retry_update_epoch: retry, watched_pull_request: null });
    this.store.add_event(this.id, this.now(), "warning", `Closed ${pull} because ${tended.reason}; updating again in ${format_duration(this.settings.interval)}`);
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
    if (await this.read()) this.on_updated(this, update_job_id);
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
    const launched = await this.launch("schedule");
    // A host that never answered started nothing, so a later cycle may try again.
    if (launched.unreachable) {
      this.store.add_event(this.id, this.now(), "warning", `Could not start the scheduled update: ${launched.error}`);
      return;
    }
    this.store.save_evaluation(this.id, { ...this.state(), scheduled_update: slot });
    if (launched.job_id === null) this.record_failed_launch("schedule", launched.error);
    else this.store.add_event(this.id, this.now(), "info", "Scheduled update started");
  }

  // ── Actions ──────────────────────────────────────────────────────────────

  // Updates the flake's lock, naming in the job what started it; one that starts by itself, as a push does, is refused
  // while the fleet is frozen.
  update(trigger = "manual", automatic = false): Promise<FlakeActionOutcome> {
    return this.serial(() => this.start_update(trigger, automatic));
  }

  private async start_update(trigger: string, automatic = false): Promise<FlakeActionOutcome> {
    const frozen = automatic ? fleet_frozen(this.store) : null;
    if (frozen !== null) {
      this.store.add_event(this.id, this.now(), "info", `Update on ${trigger} skipped: ${frozen}`);
      return { ok: false, message: `Not updating: ${frozen}`, job_id: null };
    }
    const refusal = this.update_refusal();
    if (refusal !== null) return { ok: false, message: refusal, job_id: null };
    const launched = await this.launch(trigger);
    if (launched.job_id === null) {
      const job_id = this.record_failed_launch(trigger, launched.error);
      return { ok: false, message: `Could not start the update: ${launched.error}`, job_id };
    }
    this.store.add_event(this.id, this.now(), "info", "Update started");
    return { ok: true, message: "Update started", job_id: launched.job_id };
  }

  // ── Jobs ─────────────────────────────────────────────────────────────────

  // Starts the update, handing its run the server App's token on stdin when it reaches GitHub through the App; the token
  // is taken to last the update's whole timeout where GitHub allows, as the push comes last.
  private async launch(trigger: string): Promise<Launched> {
    const token = await this.run_token(this.settings.update_timeout);
    const access: AppAccess | null = token === null ? null : { repository: token.repository, nix: token.nix };
    this.launch_access = access;
    const repository = github_repository(this.settings.url);
    if (pushes_to_github(this.settings, this.app()) && !pushes_to_github(this.settings, access?.repository === true)) {
      return { job_id: null, error: `The server's GitHub App is not installed on ${repository?.name ?? this.settings.url}, and the flake names no push_ssh_key`, unreachable: false };
    }
    const stdin = token !== null && wants_run_token(this.settings, access) ? token.token : null;
    return launch_job(this.store, this.agents, this.now, { ...this.update_request(trigger, access), stdin });
  }

  // Keeps an update that could not start in the history, with why.
  private record_failed_launch(trigger: string, error: string): number {
    return record_failed_job(this.store, this.now, this.update_request(trigger, this.launch_access), error);
  }

  // The update's job; its operation says how it reaches GitHub, while the token itself only ever travels on the run's stdin.
  private update_request(trigger: string, access: AppAccess | null): LaunchRequest {
    const operation = update_operation(this.settings, this.checked_attributes(this), access);
    return { owner: this.id, kind: "update", noun: "update", agent: this.settings.host, operation, trigger };
  }

  private async poll_job(job: Job): Promise<void> {
    const followed = await follow_job(this.store, this.agents, job, this.now, { noun: "update", timeout_in_seconds: this.settings.update_timeout });
    if (followed.outcome === "unreachable") return;
    const finished = this.store.job(job.id)!;
    const last_line = last_output_line(finished.output) ?? "";
    if (last_line !== "") this.store.set_progress(job.id, last_line);
    if (followed.outcome === "running") return;
    const succeeded = finished.state === "succeeded";
    const summary = succeeded ? last_line || "Finished" : finished.error ?? "The update failed";
    // An update that opened or updated its pull request is watched until that pull request merges or closes.
    const opened = succeeded ? opened_pull_request(finished.output) : undefined;
    const watching = opened === undefined ? {} : { watched_pull_request: { number: opened, update_job_id: job.id } };
    this.store.save_evaluation(this.id, { ...this.state(), last_update: { job_id: job.id, succeeded, finished_epoch: this.now(), summary }, ...watching });
    this.store.add_event(this.id, this.now(), succeeded ? "info" : "error", succeeded ? `Update finished: ${summary}` : `Update failed: ${summary}`);
    const changed = await this.read();
    if (succeeded || changed) this.on_updated(this, job.id);
  }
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
