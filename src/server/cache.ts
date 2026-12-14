// One Attic cache: whether the closures a host builds for the fleet are built from the flake's latest revision and pushed.
//
// Every `interval` the building host runs one check of every tracked target as a long run that outlives a restart of the
// server; later cycles poll it every `job_poll`, and the finished run's whole output becomes the new reading. While it
// runs the previous reading stands. A target whose evaluation fails is failed; one not yet built, or not fully pushed,
// is `pending_status`. Each target can also be built or pushed by hand, one job at a time, and the job's own check of
// that target updates its row once it ends; a push of a target not built here builds it, and the build pushes it. Build all builds every target in one job, keeping how each one's build ended,
// and with `build_at` runs daily in place of that cycle's check.
//
// Every check, build and push also writes what it found per store path: the cache's entries (present or absent) and
// the systems found built in its host's store (see store_paths.ts). From them the cache resolves its absences, one job
// at a time, after each job ends and before each check (resolve_absences): a store path it lacks that one of its hosts
// has built is pushed from there, with `retry_push` (on by default), whether it is the target system of a deployment it
// serves or one of its own targets; with `build_pending`, one of its own targets no deployment builds (an installable,
// or a configuration no deployment names) that is built nowhere is built on its host. A failed push or build of a path
// is tried again after a back-off, a few times. A deployment's system is built by the deployment (deployment/absences.ts).
// With `gc_unit`, Collect now starts the cache server's garbage collection unit on the cache's first host as a job, and
// once it ends every entry is unknown until the check it starts.

// ── Imports ──────────────────────────────────────────────────────────────────

import { format_duration } from "@x-tech-laboratories/x-app/durations";

import type { AgentPool } from "./agents/agent.ts";
import { record_builds } from "./builds.ts";
import {
  cache_storage_operation, empty_reading, has_storage, parse_storage, probe_cache_server, storage_of, with_storage, type CacheServerReading, type CacheStorage, type Fetcher,
} from "./cache_server.ts";
import { level_of_status, type CacheSettings } from "./config.ts";
import {
  build_all_operation, build_operation, check_operation, parse_report, push_operation, report_mark, rows_status, target_row, targets, type Report, type TargetRow,
} from "./nixos/attic.ts";
import { command_marker_token, innermost, operation_of, type Operation } from "../shared/operations.ts";
import { parse_metadata } from "./nixos/flake.ts";
import type { FlakeRevisions } from "./flake.ts";
import { sighting_of } from "./revisions.ts";
import { fleet_frozen } from "./fleet_freeze.ts";
import { due_slot } from "./schedule.ts";
import { build_translation, tend_build } from "./live_builds.ts";
import { job_commit, note_kept, stop_superseded, Supersessions } from "./supersede.ts";
import { follow_job, launch_job, type Launched } from "./runs.ts";
import { clip, last_output_line } from "../shared/text.ts";
import type { Job, JobKind, JobWithOutput, Store } from "./store.ts";
import { build_host_gate } from "./deployment/build_gate.ts";
import { serving_caches, target_system } from "./deployment/absences.ts";
import type { DeploymentCore } from "./deployment/core.ts";
import { evaluated_operation, evaluation_attempts, operation_hash, target_evaluation } from "./deployment/targets.ts";
import { job_host, learn_from_report, note_builds_started, push_retry_in_seconds, retry_due, running_build_of } from "./store_paths.ts";

// ── Shapes ───────────────────────────────────────────────────────────────────

export { cache_action_ids, type CacheActionId } from "../shared/action_ids.ts";
import type { CacheActionId } from "../shared/action_ids.ts";
import type { CheckedFlake, BuildAllOutcome, CacheEntryView, CacheReading, Message } from "../shared/api_types.ts";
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
  // Every deployment of the server, among which those the cache serves name the systems it pushes.
  deployments?: () => DeploymentCore[];
}

// A store path the cache should hold: a target system of a deployment it serves, or one of its own targets.
interface Wanted {
  name: string;
  out_path: string;
  // Whether no deployment builds it, so the cache builds it itself with build_pending.
  own: boolean;
  // The job whose end made it wanted, such as the deployment's evaluation, which a job resolving it names as its parent.
  cause: number | null;
}

const cache_job_kinds: JobKind[] = ["check", "build-target", "build-all", "push", "collect"];

// The longest the read of the cache server's storage may take.
const storage_timeout_in_seconds = 60;

const action_kinds: Record<CacheActionId, JobKind> = { build: "build-target", push: "push" };

const action_words: Record<CacheActionId, string> = { build: "Build", push: "Push" };

// What a cache remembers between cycles: the daily Build all slot last handled, why the last read of the cache server's
// storage failed, and the running build a newer revision waits to supersede until its evaluations end.
interface CacheMemory {
  scheduled_build?: number;
  storage_error?: string | null;
  superseding?: { revision: string; job_id: number; since_epoch: number } | null;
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
  private readonly deployments: () => DeploymentCore[];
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
    this.deployments = options.deployments ?? (() => []);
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

  // The cache's entries, the latest checked first, each with the target it is, as the last check named it, and the
  // revisions whose evaluations name it.
  entries(limit = 200): CacheEntryView[] {
    const entries = this.store.cache_entries(this.id, limit);
    const names = new Map((this.reading()?.rows ?? []).flatMap((row) => (row.target === null ? [] : [[row.target, row.name] as const])));
    const revisions = this.store.revisions_naming(entries.map((entry) => entry.out_path));
    return entries.map((entry) => ({ ...entry, name: names.get(entry.out_path) ?? null, revisions: revisions.get(entry.out_path) ?? [] }));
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

  // Follows the running job, or starts a daily Build all that is due, else the push or build an absence asks for, else a
  // check, and reads the cache server's endpoints beside it.
  cycle(): Promise<void> {
    return this.serial(async () => {
      const job = this.running_job();
      if (job !== null) await this.settle_superseding(job);
      const running = this.running_job();
      const slot = running === null ? this.build_due() : null;
      const work = running !== null ? this.poll_job(running)
        : slot !== null ? this.launch_scheduled(slot)
          : this.resolve_absences().then((started) => (started ? undefined : this.launch_check()));
      await Promise.all([work, this.probe_server()]);
    });
  }

  // Resolves what the cache lacks now, as after a deployment's build ended, without starting a check.
  reconcile(): Promise<void> {
    return this.serial(async () => void (await this.resolve_absences()));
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
      learn_from_report(this.store, this.settings, finished, job_host(finished, this.agents.own_host), report, this.now());
      await this.resolve_absences(job.id);
      return;
    }

    if (job.kind === "build-all") {
      await this.finish_build_all(finished, report);
      learn_from_report(this.store, this.settings, finished, job_host(finished, this.agents.own_host), report, this.now());
      await this.resolve_absences(job.id);
      return;
    }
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
    learn_from_report(this.store, this.settings, finished, job_host(finished, this.agents.own_host), report, this.now());
    if (name !== undefined && previous !== null) {
      const rows = previous.rows.map((row) => (report.targets.has(row.name) ? target_row(this.settings, row.name, report.targets.get(row.name), job.agent) : row));
      this.save_rows(rows, previous.revision, [], previous.build_all ?? null, previous.flake ?? null, job.id);
    }
    await this.resolve_absences(job.id);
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

  // ── Absences ─────────────────────────────────────────────────────────────

  // The store paths the cache should hold: the target system of every deployment it serves, once evaluated, and each of
  // its own targets no deployment builds, as its last check named it.
  private wanted(): Wanted[] {
    const served = this.deployments().filter((d) => serving_caches(d).includes(this));
    const claimed = new Set(served.map((d) => d.attribute()));
    const wanted: Wanted[] = served.flatMap((d) => {
      const row = target_system(d);
      return row === null ? [] : [{ name: d.attribute()!, out_path: row.out_path, own: false, cause: row.job_id }];
    });
    for (const row of this.reading()?.rows ?? []) {
      if (!claimed.has(row.name) && row.target !== null && targets(this.settings).some(([name]) => name === row.name)) {
        wanted.push({ name: row.name, out_path: row.target, own: true, cause: this.reading()?.checked_by ?? null });
      }
    }
    return wanted;
  }

  // The hosts the cache builds and pushes on, by name.
  private host_names(): string[] {
    return this.settings.hosts.length === 0 ? [this.agents.own_host] : this.settings.hosts;
  }

  // Starts the first push or build the cache lacks, answering whether it started one. A path one of its hosts built is
  // pushed from there; one of its own targets built nowhere is built, with build_pending. Each waits out the back-off
  // of its failed attempts, a build also any other build of the same path and any other system build on its host.
  private async resolve_absences(parent: number | null = null): Promise<boolean> {
    if (this.running_job() !== null) return false;
    const now = this.now();
    const hosts = this.host_names();
    for (const wanted of this.wanted()) {
      const entry = this.store.cache_entry(this.id, wanted.out_path);
      if (entry?.state === "present") continue;
      if (entry?.state === "pushing" && entry.job_id !== null && this.store.job(entry.job_id)?.state === "running") continue;
      const built = this.store.system_builds(wanted.out_path).find((row) => row.state === "succeeded" && hosts.includes(row.builder_host));
      if (built !== undefined) {
        if (!this.settings.retry_push || this.settings.push_command === null) continue;
        if (entry !== null && entry.attempts > 0 && !retry_due(entry.attempts, entry.checked_epoch, push_retry_in_seconds, now)) continue;
        const agent = built.builder_host === this.agents.own_host && !this.settings.hosts.includes(built.builder_host) ? null : built.builder_host;
        const launched = await this.launch("push", push_operation(this.settings, wanted.name, wanted.out_path), "revision", agent, parent ?? wanted.cause);
        if (launched.unreachable) continue;
        if (launched.job_id === null) {
          this.store.set_cache_entry(this.id, wanted.out_path, "failed", null, now, launched.error);
          this.store.add_event(this.id, now, "warning", `Could not push ${wanted.name}: ${launched.error}`);
          continue;
        }
        this.store.set_cache_entry(this.id, wanted.out_path, "pushing", launched.job_id, now);
        this.store.add_event(this.id, now, "info", `Push of ${wanted.name} started: the cache lacks ${wanted.out_path}, which ${built.builder_host} built`);
        return true;
      }
      if (!wanted.own || !this.settings.build_pending || fleet_frozen(this.store) !== null || running_build_of(this.store, wanted.out_path) !== null) continue;
      const agent = this.host();
      const host = agent ?? this.agents.own_host;
      const failed = this.store.system_build(wanted.out_path, host);
      if (failed?.state === "failed" && !retry_due(failed.attempts, failed.finished_epoch ?? failed.started_epoch, push_retry_in_seconds, now)) continue;
      if (build_host_gate.blocker(this.store, host, this.agents.own_host) !== null) continue;
      const launched = await build_host_gate.hold(host, () => this.launch("build-target", build_operation(this.settings, wanted.name), "revision", agent, parent ?? wanted.cause));
      if (launched.unreachable) continue;
      if (launched.job_id === null) {
        this.store.finish_system_build(wanted.out_path, host, { state: "failed", job_id: null, error: launched.error, started_epoch: now, finished_epoch: now });
        this.store.add_event(this.id, now, "warning", `Could not build ${wanted.name}: ${launched.error}`);
        continue;
      }
      this.store.add_event(this.id, now, "info", `Build of ${wanted.name} started: ${wanted.out_path} is built nowhere the cache pushes from`);
      return true;
    }
    return false;
  }

  // Notes how Collect now ended and reads the storage again, so the page shows the collection's outcome at once.
  // The collection may have removed any path, so every entry is unknown until the check it starts says again.
  private async finish_collect(job: JobWithOutput): Promise<void> {
    if (job.state === "succeeded") this.store.add_event(this.id, this.now(), "info", "Garbage collection finished");
    else this.store.add_event(this.id, this.now(), "error", `Garbage collection failed: ${job.error}`);
    this.store.forget_cache_entries(this.id, this.now());
    this.request_check(job.id);
    await Promise.all([this.probe_server(), this.launch_check()]);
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

  // Stops the running check when the flake moved to a newer revision, as the check the change asks for follows it. A
  // running Build all or build is kept until the new revision's evaluations of the deployments the cache serves have
  // ended (settle_superseding), and stopped only when none of the systems it builds is still any deployment's target.
  supersede(revision: string): Promise<void> {
    return this.serial(async () => {
      if (!this.settings.cancel_superseded) return;
      const job = this.running_job();
      // A push or a collection changes the cache, which a newer revision does not undo.
      if (job === null || job.kind === "push" || job.kind === "collect") return;
      if (job.kind === "check") {
        await this.stop_if_superseded(job, revision);
        return;
      }
      if (job_commit(this.store, job) === revision) return;
      this.remember({ superseding: { revision, job_id: job.id, since_epoch: this.now() } });
    });
  }

  // Once the newer revision's evaluations have ended, stops the build it waits on when none of the store paths the build
  // makes is still a target, starting a build someone asked for again from the new revision; otherwise lets it run on.
  private async settle_superseding(job: Job): Promise<void> {
    const superseding = this.remembered().superseding ?? null;
    if (superseding === null) return;
    if (superseding.job_id !== job.id) return this.remember({ superseding: null });
    const verdict = this.superseded_verdict(superseding.revision);
    if (verdict === undefined) return;
    this.remember({ superseding: null });
    if (verdict !== null) {
      this.store.add_event(this.id, this.now(), "info", `Job #${job.id} (${job.kind}) runs on: ${verdict}`);
      return;
    }
    if (!(await this.stop_if_superseded(job, superseding.revision))) return;
    // A build an absence started is started again by the absences of the new revision.
    if (job.trigger === "revision") return;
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
  }

  // Why a running build runs on although a newer revision arrived, null when it may be stopped, or undefined while the
  // new revision's evaluations of the deployments the cache serves have not all ended. It runs on when a system it builds
  // is still a deployment's target or is no deployment's system at all (one of the cache's own targets, whose new store
  // path only the next check learns), when a new evaluation failed, or when the cache's own check evaluates a deployment
  // in its place, as that check waits for the build.
  private superseded_verdict(revision: string): string | null | undefined {
    const job = this.running_job()!;
    const paths = this.store.system_builds_of_job(job.id).map((row) => row.out_path);
    if (paths.length === 0) return "the store paths it builds are not known";
    const deployments = this.deployments();
    const served = deployments.filter((d) => serving_caches(d).includes(this));
    if (served.some((d) => d.evaluating_cache()?.cache === this)) return "this cache's check evaluates the deployments it serves, which waits for it";
    const kept = this.settings.flake_id === null ? null : this.store.revision_by_commit(this.settings.flake_id, revision);
    if (kept === null) return `revision ${revision.slice(0, 12)} is not kept, so its systems are not known`;
    for (const d of served) {
      const row = this.store.revision_evaluation(kept.id, d.id, operation_hash(evaluated_operation(d)));
      if (row === null || row.state === "running") return undefined;
      if (row.state === "failed" && row.attempts < evaluation_attempts && (row.finished_epoch ?? 0) < (this.remembered().superseding?.since_epoch ?? 0)) return undefined;
      if (row.state === "failed") return `the evaluation of ${d.settings.name} at the new revision failed`;
    }
    const named = this.store.revisions_naming(paths);
    if (paths.some((path) => !named.has(path))) return "it builds a target no deployment evaluates";
    const targets_now = new Set(deployments.flatMap((d) => {
      const row = target_evaluation(d);
      const target = row?.state === "succeeded" ? row.out_path : d.evaluation().target;
      return target === null ? [] : [target];
    }));
    const needed = paths.find((path) => targets_now.has(path));
    return needed === undefined ? null : `${needed} is still a target`;
  }

  private async stop_if_superseded(job: Job, revision: string): Promise<boolean> {
    const verdict = this.supersessions.verdict(job, revision, this.settings.max_supersede_delay, this.now(), job_commit(this.store, job));
    if (verdict === "limit") note_kept(this.store, job, this.now(), format_duration(this.settings.max_supersede_delay));
    if (verdict !== "stop" || !(await stop_superseded(this.store, this.agents, job, revision, this.now))) return false;
    this.supersessions.stopped(job, this.now());
    return true;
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
    const launched = await launch_job(this.store, this.agents, this.now, { owner: this.id, kind, noun, agent, operation, trigger, wake, parent_job_id, revision_id });
    if (launched.job_id !== null && (kind === "build-target" || kind === "build-all")) this.note_builds(launched.job_id, kind, operation, agent);
    return launched;
  }

  // Notes in system_builds the store paths a build starts building on its host, as the last check named them.
  private note_builds(job_id: number, kind: JobKind, operation: Operation, agent: string | null): void {
    const name = (innermost(operation) as { target?: { name?: string } }).target?.name;
    const rows = (this.reading()?.rows ?? []).filter((row) => row.target !== null && (kind === "build-all" || row.name === name));
    note_builds_started(this.store, job_id, agent ?? this.agents.own_host, rows.map((row) => ({ out_path: row.target! })), this.now());
  }
}

// ── Collection ───────────────────────────────────────────────────────────────

// Starts the unit, which the agent does itself when its host declares the unit under hostUnits.
export function collect_unit_operation(unit: string, require_sudo: boolean): Operation {
  return { kind: "programs", steps: [{ argv: [...(require_sudo ? ["sudo", "-n"] : []), "systemctl", "start", unit] }], host_unit: { unit, sudo: require_sudo } };
}
