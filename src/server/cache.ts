// One Attic cache: whether the closures a host builds for the fleet are built from the flake's latest revision and pushed.
//
// Every `interval` the building host runs one check of every tracked target as a long run that outlives a restart of the
// server; later cycles poll it every `job_poll`, and the finished run's whole output becomes the new reading. While it
// runs the previous reading stands. A target whose evaluation fails is failed; one not yet built, or not fully pushed,
// is `pending_status`. Each target can also be built or pushed by hand, one job at a time, and the job's own check of
// that target updates its row once it ends; a push of a target not built here builds it, and the build pushes it. Build all builds every target in one job, keeping how each one's build ended,
// and with `build_at` runs daily in place of that cycle's check. With `retry_push`, a check that finds a target built here
// whose closure the cache still lacks paths of pushes it again, one target per check, so a failed upload is retried
// every `interval` until the cache holds it. With `build_pending`, a check that finds targets not built from the flake's
// revision starts Build all, at most once per revision, so a revision whose build failed waits for the next one.
// With `gc_unit`, Collect now starts the cache server's garbage collection unit on the cache's first host as a job.

// ── Imports ──────────────────────────────────────────────────────────────────

import { format_duration } from "@x-tech-laboratories/x-app/durations";

import type { AgentPool } from "./agents/agent.ts";
import { record_builds } from "./builds.ts";
import {
  cache_storage_operation, empty_reading, has_storage, parse_storage, probe_cache_server, storage_of, with_storage, type CacheServerReading, type CacheStorage, type Fetcher,
} from "./cache_server.ts";
import { level_of_status, type CacheSettings } from "./config.ts";
import {
  build_all_operation, build_operation, check_operation, not_built, parse_report, push_operation, report_mark, rows_status, target_row, targets, type Report, type TargetRow,
} from "./nixos/attic.ts";
import { command_marker_token, innermost, operation_of, type Operation } from "../shared/operations.ts";
import { parse_metadata, short_revision } from "./nixos/flake.ts";
import type { FlakeRevisions } from "./flake.ts";
import { sighting_of } from "./revisions.ts";
import { fleet_frozen } from "./fleet_freeze.ts";
import { due_slot } from "./schedule.ts";
import { build_translation, tend_build } from "./live_builds.ts";
import { job_commit, note_kept, stop_superseded, Supersessions } from "./supersede.ts";
import { follow_job, launch_job, type Launched } from "./runs.ts";
import { clip, last_output_line } from "../shared/text.ts";
import type { Job, JobKind, JobWithOutput, Store } from "./store.ts";

// ── Shapes ───────────────────────────────────────────────────────────────────

export { cache_action_ids, type CacheActionId } from "../shared/action_ids.ts";
import type { CacheActionId } from "../shared/action_ids.ts";
import type { CheckedFlake, BuildAllOutcome, CacheReading, Message } from "../shared/api_types.ts";
export type { CheckedFlake, BuildAllOutcome, CacheReading } from "../shared/api_types.ts";

export interface CacheActionOutcome {
  ok: boolean;
  message: string;
  job_id: number | null;
}

export interface CacheOptions {
  store: Store;
  agents: AgentPool;
  // The time in seconds, which tests set.
  now?: () => number;
  // How the cache server's endpoints are fetched, which tests set.
  fetch?: Fetcher;
  // Keeps the revision of a declared flake each check reads; absent keeps none.
  revisions?: FlakeRevisions;
}

const cache_job_kinds: JobKind[] = ["check", "build-target", "build-all", "push", "collect"];

// The longest the read of the cache server's storage may take.
const storage_timeout_in_seconds = 60;

const action_kinds: Record<CacheActionId, JobKind> = { build: "build-target", push: "push" };

const action_words: Record<CacheActionId, string> = { build: "Build", push: "Push" };

// What a cache remembers between cycles: the daily Build all slot last handled, the revision `build_pending` last built,
// and why the last read of the cache server's storage failed.
interface CacheMemory {
  scheduled_build?: number;
  pending_build?: string;
  storage_error?: string | null;
}

// ── Cache ────────────────────────────────────────────────────────────────────

export class Cache {
  // Replaced as a whole when the config is read again.
  settings: CacheSettings;
  private readonly store: Store;
  private readonly agents: AgentPool;
  private readonly now: () => number;
  private readonly fetcher: Fetcher;
  private readonly revisions: FlakeRevisions | null;
  // Cycles and actions run one at a time.
  private queue: Promise<unknown> = Promise.resolve();
  private readonly supersessions = new Supersessions();
  // The job whose end asked for the next check, such as a flake update, which that check names as its parent.
  private check_cause: number | null = null;

  constructor(settings: CacheSettings, options: CacheOptions) {
    this.settings = settings;
    this.store = options.store;
    this.agents = options.agents;
    this.now = options.now ?? (() => Math.floor(Date.now() / 1000));
    this.fetcher = options.fetch ?? fetch;
    this.revisions = options.revisions ?? null;
  }

  get id(): string {
    return this.settings.id;
  }

  reading(): CacheReading | null {
    return this.store.cache_reading<CacheReading>(this.id);
  }

  server_reading(): CacheServerReading | null {
    return this.store.cache_server_reading<CacheServerReading>(this.id);
  }

  running_job(): Job | null {
    return this.store.running_job(this.id, cache_job_kinds);
  }

  // The host that runs the cache's next job: its most preferred host that is up, or that can be woken when waking is allowed.
  host(wake = true): string | null {
    return this.agents.pick(this.settings.hosts, wake);
  }

  // Has the next check name the job whose end asked for it as its parent; a later ask without one leaves it in place.
  request_check(cause: number | null): void {
    if (cause !== null) this.check_cause = cause;
  }

  // Whether the cache is waiting on a long run, so the poller looks again sooner.
  busy(): boolean {
    return this.running_job() !== null;
  }

  // Why an action cannot run on this target now, or null when it can.
  action_refusal(action: CacheActionId, name: string): string | null {
    if (!targets(this.settings).some(([tracked]) => tracked === name)) return `'${name}' is not a tracked target`;
    if (action === "push") {
      if (this.settings.push_command === null) return "No push_command is set, so X-Nix cannot push";
      const row = this.reading()?.rows.find((candidate) => candidate.name === name);
      if (row?.built === true && !row.local) return `${name} is kept only in the cache, so there is nothing here to push; build it again`;
    }
    if (this.running_job() !== null) return "A job is already running for this cache";
    return null;
  }

  // Why Build all cannot run now, or null when it can.
  build_all_refusal(): string | null {
    return this.running_job() === null ? null : "A job is already running for this cache";
  }

  // Why Collect now cannot run now, or null when it can.
  collect_refusal(): string | null {
    if (this.settings.gc_unit === null) return "No gc_unit is set, so X-Nix cannot collect this cache's garbage";
    return this.running_job() === null ? null : "A job is already running for this cache";
  }

  // The host the cache server's storage is read and collected on: the cache's first host, or the server's own.
  storage_host(): string | null {
    return this.settings.hosts[0] ?? null;
  }

  // ── Cycle ────────────────────────────────────────────────────────────────

  // Follows the running job, or starts a daily Build all that is due or else a check, and reads the cache server's endpoints beside it.
  cycle(): Promise<void> {
    return this.serial(async () => {
      const job = this.running_job();
      const slot = job === null ? this.build_due() : null;
      const work = job !== null ? this.poll_job(job) : slot !== null ? this.launch_scheduled(slot) : this.launch_check();
      await Promise.all([work, this.probe_server()]);
    });
  }

  // The latest daily Build all slot when it is newer than the one last handled; a schedule seen for the first time starts at its next slot.
  build_due(): number | null {
    if (this.settings.build_at === null) return null;
    const handled = this.remembered().scheduled_build;
    return due_slot(this.settings.build_at, this.now(), handled, (slot) => this.remember({ scheduled_build: slot }));
  }

  private remembered(): CacheMemory {
    return this.store.evaluation<CacheMemory>(this.id) ?? {};
  }

  private remember(memory: CacheMemory): void {
    this.store.save_evaluation(this.id, { ...this.remembered(), ...memory });
  }

  private async launch_scheduled(slot: number): Promise<void> {
    const frozen = fleet_frozen(this.store);
    if (frozen !== null) {
      this.remember({ scheduled_build: slot });
      this.store.add_event(this.id, this.now(), "info", `Scheduled Build all skipped: ${frozen}`);
      return;
    }
    const launched = await this.launch("build-all", build_all_operation(this.settings), "schedule");
    // A host that never answered started nothing, so a later cycle may try again.
    if (launched.unreachable) {
      this.store.add_event(this.id, this.now(), "warning", `Could not start the scheduled Build all: ${launched.error}`);
      return;
    }
    this.remember({ scheduled_build: slot });
    if (launched.job_id === null) this.store.add_event(this.id, this.now(), "error", `Could not start the scheduled Build all: ${launched.error}`);
    else this.store.add_event(this.id, this.now(), "info", "Scheduled Build all started");
  }

  // Saves what the cache server's endpoints and storage answered, noting a change of their status once one was known.
  private async probe_server(): Promise<void> {
    const [probed, storage] = await Promise.all([probe_cache_server(this.settings, this.fetcher, this.now()), this.read_storage()]);
    if (probed === null && storage === null) return;
    const reading = storage === null ? probed! : with_storage(probed ?? empty_reading(this.now()), storage);
    const previous = this.server_reading();
    this.store.save_cache_server_reading(this.id, reading);
    if (reading.size_bytes !== null) this.store.add_sample(this.id, "cache_size_bytes", reading.checked_epoch, reading.size_bytes);
    if (previous === null || previous.status === reading.status) return;
    const level = level_of_status[reading.status];
    const reason = reading.messages.find((message) => message.level === level && level !== "info");
    this.store.add_event(this.id, reading.checked_epoch, level, `Cache server now ${reading.status}${reason ? `: ${reason.text}` : ""}`);
  }

  // Reads the cache server's storage on its host; a read that fails keeps what the last one found, and is noted once.
  private async read_storage(): Promise<CacheStorage | null> {
    if (!has_storage(this.settings)) return null;
    const operation = cache_storage_operation(this.settings);
    if (operation === null) return storage_of(this.settings, null, null);
    const result = await this.agents.get(this.storage_host()).run(operation, { timeout_in_seconds: storage_timeout_in_seconds });
    const facts = result.exit_code === 0 ? parse_storage(result.stdout) : null;
    if (facts === null) {
      const error = clip(result.stderr || result.stdout, 200) || `The read exited ${result.exit_code}`;
      this.note_storage_error(error);
      const previous = this.server_reading()?.storage ?? storage_of(this.settings, null, null);
      return { ...previous, retention: this.settings.retention, error };
    }
    this.note_storage_error(facts.error);
    return storage_of(this.settings, facts, null);
  }

  // Logs a failing read of the storage once, and once more when it works again.
  private note_storage_error(error: string | null): void {
    const known = this.remembered().storage_error ?? null;
    if (known === error) return;
    this.remember({ storage_error: error });
    if (error !== null) this.store.add_event(this.id, this.now(), "warning", `Could not read the cache server's storage: ${error}`);
    else if (known !== null) this.store.add_event(this.id, this.now(), "info", "Reading the cache server's storage works again");
  }

  private serial<Answer>(work: () => Promise<Answer>): Promise<Answer> {
    const next = this.queue.then(work, work);
    this.queue = next.catch(() => {});
    return next;
  }

  private async launch_check(): Promise<void> {
    const cause = this.check_cause;
    this.check_cause = null;
    const launched = await this.launch("check", check_operation(this.settings), undefined, undefined, cause);
    if (launched.job_id === null) this.save_unavailable(`Could not start the check: ${launched.error}`);
  }

  private async poll_job(job: Job): Promise<void> {
    const timeout_in_seconds = job.kind === "check" ? this.settings.timeout : this.settings.build_timeout;
    const followed = await follow_job(this.store, this.agents, job, this.now, { noun: job.kind, timeout_in_seconds, translate: build_translation(this.store, job, this.now) });
    if (followed.outcome === "unreachable") return;
    const finished = this.store.job(job.id)!;
    const report = parse_report(finished.output, command_marker_token(finished.command));
    // The last line is often a report line, which says nothing to a person.
    const last_line = last_output_line(finished.output, (text) => !text.startsWith(report_mark));
    if (job.kind === "check") this.store.set_progress(job.id, `${report.targets.size} of ${targets(this.settings).length} targets evaluated`);
    // A build printing nix's structured log names what is building instead.
    else if (!(await tend_build(this.store, this.agents, job)) && last_line !== null) this.store.set_progress(job.id, last_line);
    if (followed.outcome === "running") return;

    if (job.kind === "collect") return this.finish_collect(finished);
    if (job.kind === "check") {
      if (report.targets.size === 0) {
        const tail = finished.output.trim().slice(-200);
        return this.save_unavailable(`Could not check the tracked targets: ${tail || finished.error || "no output"}`);
      }
      const rows = targets(this.settings).map(([name]) => target_row(this.settings, name, report.targets.get(name), job.agent));
      const metadata = report.metadata === null ? null : parse_metadata(report.metadata);
      if (metadata !== null) await this.record_revision(metadata, job.id);
      const extra: Message[] = finished.error === null ? [] : [{ level: "warning", text: `The check ended badly: ${finished.error}` }];
      const flake = metadata === null ? this.reading()?.flake ?? null : {
        last_modified_epoch: metadata.last_modified_epoch, oldest_input: metadata.oldest_input, inputs_last_modified_epoch: metadata.inputs_last_modified_epoch,
      };
      this.save_rows(rows, metadata?.revision ?? this.reading()?.revision ?? null, extra, this.reading()?.build_all ?? null, flake, job.id);
      await this.retry_push(rows, job.id);
      return this.build_pending(rows, metadata?.revision ?? null, job.id);
    }

    if (job.kind === "build-all") return this.finish_build_all(finished, report);
    if (job.kind === "build-target") {
      const attempted = [...report.targets].map(([built_name, facts]) => ({ target: built_name, store_path: facts.target ?? null, succeeded: finished.state === "succeeded" }));
      await record_builds(this.store, this.agents, finished, attempted, this.now());
    }

    // A build or push names its target in its report; with no report it changed nothing that can be read.
    const [name] = report.targets.keys();
    const word = job.kind === "push" ? "Push" : "Build";
    const what = name === undefined ? word : `${word} of ${name}`;
    if (finished.state === "succeeded") this.store.add_event(this.id, this.now(), "info", `${what} finished`);
    else this.store.add_event(this.id, this.now(), "error", `${what} failed: ${finished.error}`);
    const previous = this.reading();
    if (name === undefined || previous === null) return;
    const rows = previous.rows.map((row) => (report.targets.has(row.name) ? target_row(this.settings, row.name, report.targets.get(row.name), job.agent) : row));
    this.save_rows(rows, previous.revision, [], previous.build_all ?? null, previous.flake ?? null, job.id);
  }

  // Keeps the revision of the declared flake the check read, and names it as the check's. It is not placed on the branch,
  // as a check that started before the branch moved reads an older commit; the flake's own reads place it.
  private async record_revision(metadata: NonNullable<ReturnType<typeof parse_metadata>>, job_id: number): Promise<void> {
    const sighting = this.settings.flake_id === null ? null : sighting_of(this.settings.flake_id, metadata, "read", job_id, false);
    if (sighting === null || this.revisions === null) return;
    this.store.set_job_revision(job_id, (await this.revisions.record(sighting)).id);
  }

  // The kept revision the cache's last check read, which a build or push it starts works on, or null when none is known.
  // A build follows the branch's head rather than being fixed at that commit, so it builds a newer one when the branch
  // moved since the check; superseding then stops it, as it did before revisions were kept.
  private checked_revision_id(): number | null {
    const revision = this.reading()?.revision ?? null;
    if (this.settings.flake_id === null || revision === null) return null;
    return this.store.revision_by_commit(this.settings.flake_id, revision)?.id ?? null;
  }

  // Pushes the first target built here that the cache still lacks paths of, where it was built, as a child of the check.
  private async retry_push(rows: TargetRow[], check_id: number): Promise<void> {
    if (!this.settings.retry_push || this.settings.push_command === null) return;
    const row = rows.find((candidate) => candidate.built === true && candidate.local && candidate.target !== null && candidate.missing_count > 0);
    if (row === undefined) return;
    const launched = await this.launch("push", push_operation(this.settings, row.name, row.target!), "retry", row.host, check_id);
    if (launched.job_id === null) this.store.add_event(this.id, this.now(), "warning", `Could not retry the push of ${row.name}: ${launched.error}`);
    else this.store.add_event(this.id, this.now(), "info", `Push of ${row.name} started again; the cache lacks ${row.missing_count} of its paths`);
  }

  // Starts Build all when the check found targets not built from the flake's revision, unless a job is running or this
  // revision was already built so; a failed build of it waits for a newer revision, or the daily Build all. The Build all
  // names the check as its parent.
  private async build_pending(rows: TargetRow[], revision: string | null, check_id: number): Promise<void> {
    if (!this.settings.build_pending || revision === null || this.running_job() !== null) return;
    const pending = rows.filter(not_built).map((row) => row.name);
    if (pending.length === 0 || this.remembered().pending_build === revision || fleet_frozen(this.store) !== null) return;
    const launched = await this.launch("build-all", build_all_operation(this.settings), "pending", undefined, check_id);
    // A host that never answered started nothing, so a later check may try again.
    if (launched.unreachable) {
      this.store.add_event(this.id, this.now(), "warning", `Could not start Build all for the targets not built: ${launched.error}`);
      return;
    }
    this.remember({ pending_build: revision });
    if (launched.job_id === null) this.store.add_event(this.id, this.now(), "error", `Could not start Build all for the targets not built: ${launched.error}`);
    else this.store.add_event(this.id, this.now(), "info", `Build all started: ${pending.join(", ")} not built from revision ${short_revision(revision)}`);
  }

  // Notes how Collect now ended and reads the storage again, so the page shows the collection's outcome at once.
  private async finish_collect(job: JobWithOutput): Promise<void> {
    if (job.state === "succeeded") this.store.add_event(this.id, this.now(), "info", "Garbage collection finished");
    else this.store.add_event(this.id, this.now(), "error", `Garbage collection failed: ${job.error}`);
    await this.probe_server();
  }

  // Updates every row Build all reported on, keeps how each target's build ended, and records each in the build history.
  private async finish_build_all(job: JobWithOutput, report: Report): Promise<void> {
    const results = targets(this.settings).map(([name]) => {
      const facts = report.targets.get(name);
      const seconds = facts?.build_seconds === undefined ? null : Number(facts.build_seconds);
      return { name, result: facts?.build ?? "not_reported", seconds: seconds !== null && Number.isFinite(seconds) ? seconds : null };
    });
    const built = `${results.filter((result) => result.result === "ok").length} of ${results.length} targets built`;
    if (job.state === "succeeded") this.store.add_event(this.id, this.now(), "info", `Build all finished: ${built}`);
    else this.store.add_event(this.id, this.now(), "error", `Build all failed: ${built}; ${job.error}`);
    const previous = this.reading();
    const rows = targets(this.settings).map(([name]) => report.targets.has(name)
      ? target_row(this.settings, name, report.targets.get(name), job.agent)
      : previous?.rows.find((row) => row.name === name) ?? target_row(this.settings, name, undefined));
    this.save_rows(rows, previous?.revision ?? null, [], { job_id: job.id, finished_epoch: this.now(), results }, previous?.flake ?? null, job.id);
    const attempted = results.filter((result) => result.result !== "not_reported").map((result) => ({
      target: result.name, store_path: report.targets.get(result.name)?.target ?? null, succeeded: result.result === "ok",
    }));
    await record_builds(this.store, this.agents, job, attempted, this.now());
  }

  // Saves a whole set of rows with their counts and worst-of status, keeping the last Build all unless given a new one,
  // and the job whose end found them.
  private save_rows(
    rows: TargetRow[], revision: string | null, extra: Message[], build_all: BuildAllOutcome | null, flake: CheckedFlake | null, checked_by: number,
  ): void {
    const built = rows.filter((row) => row.built === true).length;
    const pushed = rows.filter((row) => row.pushed_ok).length;
    const messages: Message[] = [{ level: "info", text: `${built} of ${rows.length} targets built, ${pushed} fully pushed` }];
    for (const row of rows) if (row.status !== "online") messages.push({ level: level_of_status[row.status], text: `${row.name}: ${row.summary}` });
    messages.push(...extra);
    this.save_reading({ status: rows_status(rows), checked_epoch: this.now(), messages, revision, rows, build_all, evaluated_epoch: this.now(), flake, checked_by });
  }

  private save_unavailable(text: string): void {
    const previous = this.reading();
    this.save_reading({
      status: "unavailable", checked_epoch: this.now(), messages: [{ level: "warning", text }],
      revision: previous?.revision ?? null, rows: previous?.rows ?? [], build_all: previous?.build_all ?? null,
      evaluated_epoch: previous?.evaluated_epoch ?? null, flake: previous?.flake ?? null, checked_by: previous?.checked_by ?? null,
    });
  }

  // Saves the reading, noting a change of status as an event.
  private save_reading(reading: CacheReading): void {
    const previous = this.reading();
    this.store.save_cache_reading(this.id, reading);
    if (previous?.status === reading.status) return;
    const level = level_of_status[reading.status];
    const reason = reading.messages.find((message) => message.level === level && level !== "info");
    this.store.add_event(this.id, reading.checked_epoch, level, reason ? `Now ${reading.status}: ${reason.text}` : `Now ${reading.status}`);
  }

  // ── Actions ──────────────────────────────────────────────────────────────

  // Builds or pushes one target, naming in the job what started it, such as a person or a deployment.
  act(action: CacheActionId, name: string, trigger = "manual"): Promise<CacheActionOutcome> {
    return this.serial(async () => {
      const refusal = this.action_refusal(action, name);
      if (refusal !== null) return { ok: false, message: refusal, job_id: null };
      const row = this.reading()?.rows.find((candidate) => candidate.name === name);
      // A target not built here from the latest flake has nothing here to push, so it is built, and the build pushes it.
      const built = row?.built === true ? row.target : null;
      const runs: CacheActionId = action === "push" && built === null ? "build" : action;
      const operation = runs === "push" && built !== null ? push_operation(this.settings, name, built) : build_operation(this.settings, name);
      const what = `${action_words[runs]} of ${name}`;
      // A push runs where the target was built, which may not be the host the cache would pick now.
      const launched = await this.launch(action_kinds[runs], operation, trigger, runs === "push" ? row!.host : undefined);
      if (launched.job_id === null) {
        this.store.add_event(this.id, this.now(), "error", `Could not start the ${what.toLowerCase()}: ${launched.error}`);
        return { ok: false, message: `Could not start the ${what.toLowerCase()}: ${launched.error}`, job_id: null };
      }
      const first = runs === action ? "" : `; ${name} is not built here from the latest flake, so it is built first and then pushed`;
      this.store.add_event(this.id, this.now(), "info", `${what} started${first}`);
      return { ok: true, message: `${what} started${first}`, job_id: launched.job_id };
    });
  }

  // Evaluates every target in one pass and builds each as soon as it is evaluated, pushing it when there is a push_command.
  build_all(): Promise<CacheActionOutcome> {
    return this.serial(async () => {
      const refusal = this.build_all_refusal();
      if (refusal !== null) return { ok: false, message: refusal, job_id: null };
      const launched = await this.launch("build-all", build_all_operation(this.settings));
      if (launched.job_id === null) {
        this.store.add_event(this.id, this.now(), "error", `Could not start Build all: ${launched.error}`);
        return { ok: false, message: `Could not start Build all: ${launched.error}`, job_id: null };
      }
      this.store.add_event(this.id, this.now(), "info", "Build all started");
      return { ok: true, message: "Build all started", job_id: launched.job_id };
    });
  }

  // Starts the cache server's garbage collection unit on its host, as the agent module's hostUnits allows.
  collect(trigger = "manual"): Promise<CacheActionOutcome> {
    return this.serial(async () => {
      const refusal = this.collect_refusal();
      if (refusal !== null) return { ok: false, message: refusal, job_id: null };
      const launched = await this.launch("collect", collect_unit_operation(this.settings.gc_unit!, this.settings.require_sudo), trigger, this.storage_host());
      if (launched.job_id === null) {
        this.store.add_event(this.id, this.now(), "error", `Could not start the garbage collection: ${launched.error}`);
        return { ok: false, message: `Could not start the garbage collection: ${launched.error}`, job_id: null };
      }
      this.store.add_event(this.id, this.now(), "info", `Garbage collection started: ${this.settings.gc_unit}`);
      return { ok: true, message: "Garbage collection started", job_id: launched.job_id };
    });
  }

  // ── Superseding ──────────────────────────────────────────────────────────

  // Stops the running check, Build all or build when the flake moved to a newer revision, and starts a Build all or
  // build again at once from the new revision; a stopped check is followed by the check the flake's change asks for.
  supersede(revision: string): Promise<void> {
    return this.serial(async () => {
      if (!this.settings.cancel_superseded) return;
      const job = this.running_job();
      // A push or a collection changes the cache, which a newer revision does not undo.
      if (job === null || job.kind === "push" || job.kind === "collect") return;
      const verdict = this.supersessions.verdict(job, revision, this.settings.max_supersede_delay, this.now(), job_commit(this.store, job));
      if (verdict === "limit") note_kept(this.store, job, this.now(), format_duration(this.settings.max_supersede_delay));
      if (verdict !== "stop" || !(await stop_superseded(this.store, this.agents, job, revision, this.now))) return;
      this.supersessions.stopped(job, this.now());
      if (job.kind === "check") return;
      const operation = operation_of(job.command);
      const target = operation === null ? undefined : (innermost(operation) as { target?: { name?: string } }).target?.name;
      // A target no longer tracked, since the settings changed, is not built again.
      const tracked = targets(this.settings).some(([name]) => name === target);
      if (job.kind === "build-target" && (target === undefined || !tracked)) return;
      const again = job.kind === "build-all" || target === undefined ? build_all_operation(this.settings) : build_operation(this.settings, target);
      const what = job.kind === "build-all" ? "Build all" : `Build of ${target}`;
      const launched = await this.launch(job.kind, again, job.trigger, job.agent);
      if (launched.job_id === null) this.store.add_event(this.id, this.now(), "error", `Could not start the ${what.toLowerCase()} again: ${launched.error}`);
      else this.store.add_event(this.id, this.now(), "info", `${what} started again from the new revision`);
      // A build_pending Build all started again builds the new revision, which later checks then leave to it.
      if (launched.job_id !== null && job.trigger === "pending") this.remember({ pending_build: revision });
    });
  }

  // Launches a job on the chosen host, else the one the cache picks; parent_job_id names the job whose end started it.
  private async launch(
    kind: JobKind, operation: Operation, trigger = kind === "check" ? "schedule" : "manual", chosen?: string | null, parent_job_id: number | null = null,
  ): Promise<Launched> {
    // A sleeping host is woken for a build or push, but not for the periodic check.
    const wake = kind !== "check";
    const agent = chosen !== undefined ? chosen : this.host(wake);
    const noun = kind === "collect" ? "garbage collection" : kind;
    // A check names the revision it reads once it has read it; a collection works on no revision.
    const revision_id = kind === "check" || kind === "collect" ? null : this.checked_revision_id();
    return launch_job(this.store, this.agents, this.now, { owner: this.id, kind, noun, agent, operation, trigger, wake, parent_job_id, revision_id });
  }
}

// ── Collection ───────────────────────────────────────────────────────────────

// Starts the unit, which the agent does itself when its host declares the unit under hostUnits.
export function collect_unit_operation(unit: string, require_sudo: boolean): Operation {
  return { kind: "programs", steps: [{ argv: [...(require_sudo ? ["sudo", "-n"] : []), "systemctl", "start", unit] }], host_unit: { unit, sudo: require_sudo } };
}
