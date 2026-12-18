// One Attic cache: whether the closures a host builds for the fleet are built from the flake's latest revision and pushed.
//
// Every `interval` the building host runs one check of every tracked target as a long run that outlives a restart of the
// server; later cycles poll it every `job_poll`, and the finished run's whole output becomes the new reading. While it
// runs the previous reading stands. A target whose evaluation fails is failed; one not yet built, or not fully pushed,
// is `pending_status`. Each target can also be built or pushed by hand, one job at a time, and the job's own check of
// that target updates its row once it ends; a push of a target not built here builds it, and the build pushes it.
//
// Build all, and with `build_at` the daily Build all in place of that cycle's check, is a job with no run of its own
// whose children are one Build per target, each linked to it by parent_job_id: a target the cache holds already is
// skipped, and the others are built one at a time on each of the cache's hosts (the build gate allows one system build
// per host), so a failing target fails only its own Build. It ends once every target is built, skipped or failed,
// failed when any failed, and keeps how each one ended (see step_build_all). A newer revision supersedes its children
// one by one as it does any Build; stopping it stops its running children and starts no more.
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

import type { AgentPool } from "./agents/agent.ts";
import { record_builds } from "./builds.ts";
import {
  cache_storage_operation, empty_reading, has_storage, parse_storage, probe_cache_server, storage_of, with_storage, type CacheServerReading, type CacheStorage, type Fetcher,
} from "./cache_server.ts";
import { level_of_status, type CacheSettings } from "./config.ts";
import {
  build_operation, check_operation, parse_report, push_operation, report_mark, rows_status, target_row, targets, type Report, type TargetRow,
} from "./nixos/attic.ts";
import { command_marker_token, innermost, type Operation } from "../shared/operations.ts";
import { parse_metadata } from "./nixos/flake.ts";
import type { FlakeRevisions } from "./flake.ts";
import { sighting_of } from "./revisions.ts";
import { fleet_frozen } from "./fleet_freeze.ts";
import { due_slot } from "./schedule.ts";
import { build_translation, tend_build } from "./live_builds.ts";
import { build_verdict, evaluation_verdict, settle_verdict, stop_superseded, type Settling, type Superseding } from "./supersede.ts";
import { follow_job, launch_job, record_failed_job, stop_job, type Launched } from "./runs.ts";
import { clip, last_output_line } from "../shared/text.ts";
import type { Job, JobKind, JobWithOutput, Store } from "./store.ts";
import { build_host_gate, type BuildWaiter } from "./deployment/build_gate.ts";
import { serving_caches, target_system } from "./deployment/absences.ts";
import type { DeploymentCore } from "./deployment/core.ts";
import { job_host, learn_from_report, note_builds_started, push_retry_in_seconds, retry_at, retry_due, running_build_of } from "./store_paths.ts";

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

// What a cache remembers between cycles: the daily Build all slot last handled, and why the last read of the cache
// server's storage failed.
interface CacheMemory {
  scheduled_build?: number;
  // The running Build all, kept so a restart of the server carries it on.
  build_all?: BuildAllMemory;
  storage_error?: string | null;
  // When the last check started, from which `interval` counts to the next one.
  check_epoch?: number;
}

// What a running Build all keeps between cycles: its job, each target it skipped because the cache held its store path
// already, and who stopped it, after which it starts no more children.
interface BuildAllMemory {
  job_id: number;
  skipped: Record<string, string>;
  stopped_by: string | null;
}

// How each target of a Build all ended, as its page shows it: built, skipped as the cache held it, or why not.
export type BuildAllResult = "ok" | "present" | "failed" | "push_failed" | "superseded" | "stopped" | "not_started";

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
  // Why each job a newer revision did not stop runs on, as last noted in the history, so each reason is noted once.
  private readonly superseding_noted = new Map<number, string>();
  // The job whose end asked for the next check, such as a flake update, which that check names as its parent.
  private check_cause: number | null = null;
  // Whether something asked for a check before `interval` has passed, such as a new revision or a person.
  private check_asked = false;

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

  // The cache's running job: a running Build all before any of the Builds it started, else the newest.
  running_job(): Job | null {
    return this.store.running_job(this.id, ["build-all"]) ?? this.store.running_job(this.id, cache_job_kinds);
  }

  // The running Build all that builds through Builds of its own, as one with no run of its own does; one an older
  // server started as a single run is followed as that run.
  private running_parent(): Job | null {
    const job = this.store.running_job(this.id, ["build-all"]);
    return job !== null && job.run_id === null ? job : null;
  }

  // The host that runs the cache's next job: its most preferred host that is up, or that can be woken when waking is allowed.
  host(wake = true): string | null {
    return this.agents.pick(this.settings.hosts, wake);
  }

  // Asks for a check on the next cycle, naming the job whose end asked for it as its parent; a later ask without one
  // leaves that in place.
  request_check(cause: number | null): void {
    this.check_asked = true;
    if (cause !== null) this.check_cause = cause;
  }

  // Whether the cache is waiting on a long run, so the poller looks again sooner.
  busy(): boolean {
    return this.running_job() !== null;
  }

  // How long the cache waits for its next idle cycle: until its next check is due, the slow resync that finds what a
  // garbage collection behind X-Nix's back removed, or sooner when a failed push is tried again then. Everything else
  // a cache does follows events (see events.ts).
  idle_interval(): number {
    const now = this.now();
    const checked = this.remembered().check_epoch;
    let wait = checked === undefined ? this.settings.interval : checked + this.settings.interval - now;
    for (const entry of this.store.cache_entries(this.id, 1000)) {
      const at = entry.state !== "present" && entry.attempts > 0 ? retry_at(entry.attempts, entry.checked_epoch, push_retry_in_seconds) : null;
      // A retry due already is for the next cycle to take, which a nudge or this timer brings.
      if (at !== null && at > now) wait = Math.min(wait, at - now);
    }
    return Math.max(1, Math.min(this.settings.interval, wait));
  }

  // Whether the next idle cycle checks the cache: once `interval` has passed since the last check, or when asked.
  private check_due(asked: boolean): boolean {
    if (asked || this.check_asked) return true;
    const checked = this.remembered().check_epoch;
    return checked === undefined || this.now() - checked >= this.settings.interval;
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
  // check when one is due or asked for (a person's refresh asks), and reads the cache server's endpoints beside it.
  cycle(options: { force_eval?: boolean } = {}): Promise<void> {
    return this.serial(async () => {
      await this.supersede_jobs();
      const parent = this.running_parent();
      if (parent !== null) {
        await Promise.all([this.step_build_all(parent), this.probe_server()]);
        return;
      }
      const running = this.running_job();
      const slot = running === null ? this.build_due() : null;
      const asked = options.force_eval === true;
      const work = running !== null ? this.poll_job(running)
        : slot !== null ? this.launch_scheduled(slot)
          : this.resolve_absences().then((started) => (started || !this.check_due(asked) ? undefined : this.launch_check()));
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
    this.remember({ scheduled_build: slot });
    const job_id = this.start_build_all("schedule");
    this.store.add_event(this.id, this.now(), "info", "Scheduled Build all started");
    await this.step_build_all(this.store.job(job_id)!);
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
    this.check_asked = false;
    this.remember({ check_epoch: this.now() });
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
    if (name !== undefined) {
      const rows = this.current_rows().map((row) => (report.targets.has(row.name) ? target_row(this.settings, row.name, report.targets.get(row.name), job.agent) : row));
      this.save_rows(rows, previous?.revision ?? null, [], previous?.build_all ?? null, previous?.flake ?? null, job.id);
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
  host_names(): string[] {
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
      if (build_host_gate.blocker(this.store, host, this.agents.own_host, this.target_waiter(wanted.name, this.settings.interval)) !== null) continue;
      const row = this.reading()?.rows.find((candidate) => candidate.name === wanted.name);
      const launched = await build_host_gate.hold(host, () => this.launch("build-target", build_operation(this.settings, wanted.name, row?.drv ?? null), "revision", agent, parent ?? wanted.cause));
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

  // The last reading's row of every tracked target, one never checked as not checked.
  private current_rows(): TargetRow[] {
    const previous = this.reading()?.rows ?? [];
    return targets(this.settings).map(([name]) => previous.find((row) => row.name === name) ?? target_row(this.settings, name, undefined));
  }

  // Updates every row a Build all an older server started as one run reported on, keeps how each target's build ended,
  // and records each in the build history.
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
      const drv = this.reading()?.rows.find((candidate) => candidate.name === name)?.drv ?? null;
      const operation = runs === "push" && built !== null ? push_operation(this.settings, name, built) : build_operation(this.settings, name, drv);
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

  // Starts Build all: a Build of each target the cache lacks, one at a time on each of its hosts, under one job.
  build_all(trigger = "manual"): Promise<CacheActionOutcome> {
    return this.serial(async () => {
      const refusal = this.build_all_refusal();
      if (refusal !== null) return { ok: false, message: refusal, job_id: null };
      const job_id = this.start_build_all(trigger);
      this.store.add_event(this.id, this.now(), "info", "Build all started");
      await this.step_build_all(this.store.job(job_id)!);
      return { ok: true, message: "Build all started", job_id };
    });
  }

  // Stops a running Build all: its running Builds are stopped, no more start, and it ends once they have. Null for any
  // other job, which is stopped as usual.
  stop_before_start(job_id: number, by: string): Promise<{ ok: boolean; message: string; job_id: number } | null> {
    return this.serial(async () => {
      const parent = this.running_parent();
      if (parent?.id !== job_id) return null;
      const memory = this.build_all_memory(parent);
      this.remember({ build_all: { ...memory, stopped_by: by } });
      this.store.append_output(parent.id, `${by} stopped Build all; its running Builds are stopped and no more start\n`);
      this.store.add_event(this.id, this.now(), "warning", `${by} stopped Build all #${parent.id}`);
      for (const child of this.store.child_jobs(parent.id)) {
        if (child.state === "running") await stop_job(this.store, this.agents, child.id, by, this.now);
      }
      await this.step_build_all(parent);
      return { ok: true, message: `Stopping Build all #${parent.id}: its running Builds are stopped and no more start`, job_id };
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

  // Applies the rule set of supersede.ts to the cache's running job against the newest revision of its flake: a check
  // of an older revision is stopped at once, as the check the change asks for follows it; a build or push is kept until
  // that revision's evaluations of the deployments needing what it makes have ended, and stopped only when none of its
  // store paths is still any deployment's target. A stopped build is not started again: the deployments' build absences
  // and the cache's own build and push absences build and push what the new revision lacks.
  // Each running job with a run of its own is judged alone, so each Build of a Build all is kept or stopped by its own
  // store path, while the Build all goes on with the others.
  private async supersede_jobs(): Promise<void> {
    const flake_id = this.settings.flake_id;
    if (!this.settings.cancel_superseded || flake_id === null) return;
    const jobs = this.store.all_running_jobs(this.id).filter((job) => job.run_id !== null && job.kind !== "collect");
    const running = new Set(jobs.map((job) => job.id));
    for (const id of this.superseding_noted.keys()) if (!running.has(id)) this.superseding_noted.delete(id);
    const target = this.store.latest_revision(flake_id);
    if (target === null) return;
    const deployments = this.deployments();
    const s: Superseding = { store: this.store, flake_id, target, deployments };
    const settling: Settling = { store: this.store, flake_id, max_delay: this.settings.max_supersede_delay, now: this.now(), noted: this.superseding_noted };
    for (const job of jobs) await this.supersede_job(s, settling, job);
  }

  private async supersede_job(s: Superseding, settling: Settling, job: Job): Promise<void> {
    const deployments = s.deployments;
    if (job.kind === "check") {
      await settle_verdict(settling, job, evaluation_verdict(s, job), (by) => stop_superseded(this.store, this.agents, job, by, this.now));
      return;
    }
    const pushing = job.kind === "push";
    const paths = pushing
      ? this.store.cache_entries_of_job(job.id).filter((entry) => entry.state === "pushing").map((entry) => entry.out_path)
      : this.store.system_builds_of_job(job.id).map((row) => row.out_path);
    const served = deployments.filter((d) => serving_caches(d).includes(this));
    const stopped = await settle_verdict(settling, job, build_verdict(s, job, paths, served), (by) => stop_superseded(this.store, this.agents, job, by, this.now));
    // A push stopped part-way leaves the cache holding some of the closure, which the next check finds out.
    if (stopped && pushing) for (const path of paths) this.store.set_cache_entry(this.id, path, "unknown", job.id, this.now());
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
    // A Build or Push names the target it acts on, so its job says which of the cache's targets it is for.
    const target = kind === "build-target" || kind === "push" ? target_name(operation) : null;
    const launched = await launch_job(this.store, this.agents, this.now, { owner: this.id, kind, noun, agent, operation, trigger, wake, parent_job_id, revision_id, target });
    if (launched.job_id !== null && kind === "build-target") this.note_builds(launched.job_id, operation, agent);
    return launched;
  }

  // Notes in system_builds the store path a build starts building on its host, as the last check named it.
  private note_builds(job_id: number, operation: Operation, agent: string | null): void {
    const name = target_name(operation);
    const rows = (this.reading()?.rows ?? []).filter((row) => row.target !== null && row.name === name);
    note_builds_started(this.store, job_id, agent ?? this.agents.own_host, rows.map((row) => ({ out_path: row.target! })), this.now());
  }

  // A target's build_priority: the highest of the deployments whose configuration it is, else 0.
  private target_priority(name: string): number {
    const priorities = this.deployments().filter((d) => d.attribute() === name).map((d) => d.settings.build_priority);
    return priorities.length === 0 ? 0 : Math.max(...priorities);
  }

  // A target's build as a waiter for a slot on the build host; asks_within is how often the cache's cycle asks again.
  private target_waiter(name: string, asks_within: number): BuildWaiter {
    return { key: `cache:${this.id}:${name}`, name, priority: this.target_priority(name), now: this.now(), asks_within };
  }

  // The store path a target builds, as far as the cache knows: the target system of a deployment it serves that names
  // it, once evaluated, else what its last check named.
  private known_path(name: string): string | null {
    for (const d of this.deployments()) {
      if (d.attribute() !== name || !serving_caches(d).includes(this)) continue;
      const row = target_system(d);
      if (row !== null) return row.out_path;
    }
    return this.reading()?.rows.find((row) => row.name === name)?.target ?? null;
  }

  // ── Build all ────────────────────────────────────────────────────────────

  // Keeps a Build all as a job with no run of its own, which its Builds name as their parent, answering its id.
  private start_build_all(trigger: string): number {
    const names = targets(this.settings).map(([name]) => name);
    const job_id = this.store.create_job({
      deployment_id: this.id, kind: "build-all", command: JSON.stringify({ kind: "build_all", cache: this.id, targets: names }), agent: null, run_id: null, trigger,
      started_epoch: this.now(), revision_id: this.checked_revision_id(),
    });
    this.remember({ build_all: { job_id, skipped: {}, stopped_by: null } });
    this.store.append_output(job_id, `Build all of ${names.length} ${names.length === 1 ? "target" : "targets"}: each is built by a Build of its own, one at a time on each host\n`);
    return job_id;
  }

  // What the running Build all remembers, a fresh memory for one the cache has none of.
  private build_all_memory(parent: Job): BuildAllMemory {
    const memory = this.remembered().build_all;
    return memory?.job_id === parent.id ? { ...memory, stopped_by: memory.stopped_by ?? null } : { job_id: parent.id, skipped: {}, stopped_by: null };
  }

  // Takes a Build all one step: follows its running Builds, skips each target the cache holds already, starts the next
  // target's Build on each host that builds nothing else, and ends it once every target is built, skipped or failed.
  private async step_build_all(parent: Job): Promise<void> {
    for (const child of this.store.child_jobs(parent.id)) {
      if (child.state === "running" && child.run_id !== null) await this.poll_job(child);
    }
    const memory = this.build_all_memory(parent);
    const children = this.store.child_jobs(parent.id);
    const started = new Set(children.flatMap((child) => target_name_of(child) ?? []));
    if (memory.stopped_by === null) {
      const pending = targets(this.settings).map(([name]) => name).filter((name) => !started.has(name) && memory.skipped[name] === undefined).filter((name) => {
        const path = this.known_path(name);
        if (path === null || this.store.cache_entry(this.id, path)?.state !== "present") return true;
        memory.skipped[name] = path;
        this.store.append_output(parent.id, `${name}: ${path} is in the cache already, so it is not built again\n`);
        return false;
      });
      this.remember({ build_all: memory });
      await this.start_children(parent, pending, children);
    }
    const after = this.store.child_jobs(parent.id);
    const running = after.filter((child) => child.state === "running");
    const left = targets(this.settings).filter(([name]) => memory.skipped[name] === undefined && !after.some((child) => target_name_of(child) === name)).length;
    if (running.length === 0 && (left === 0 || memory.stopped_by !== null)) return this.finish_parent(parent, memory);
    const done = targets(this.settings).length - left - running.length;
    const building = running.map((child) => target_name_of(child) ?? `#${child.id}`).join(", ");
    this.store.set_progress(parent.id, `${done} of ${targets(this.settings).length} targets done${building === "" ? "" : `; building ${building}`}${left > 0 ? `; ${left} to start` : ""}`);
  }

  // Starts the next pending targets' Builds: one on each of the cache's hosts that is up and builds no other system,
  // or, with none up, on the host the cache would wake. A target another job builds already waits for it to end.
  private async start_children(parent: Job, pending: string[], children: Job[]): Promise<void> {
    const ranked: (string | null)[] = this.settings.hosts.length === 0 ? [null] : this.settings.hosts;
    const up = ranked.filter((host) => this.agents.connected(host));
    const hosts = up.length > 0 ? up : [this.host()];
    // The highest build_priority goes first, as the build host's gate would let it.
    const queue = pending.filter((name) => {
      const path = this.known_path(name);
      return path === null || running_build_of(this.store, path) === null;
    }).sort((a, b) => this.target_priority(b) - this.target_priority(a));
    for (const agent of hosts) {
      const host = agent ?? this.agents.own_host;
      if (queue.length === 0) return;
      if (children.some((child) => child.state === "running" && (child.agent ?? this.agents.own_host) === host)) continue;
      if (build_host_gate.blocker(this.store, host, this.agents.own_host, this.target_waiter(queue[0]!, this.settings.job_poll)) !== null) continue;
      const name = queue.shift()!;
      const drv = this.reading()?.rows.find((candidate) => candidate.name === name)?.drv ?? null;
      const operation = build_operation(this.settings, name, drv);
      const launched = await build_host_gate.hold(host, () => this.launch("build-target", operation, parent.trigger, agent, parent.id));
      // A host that never answered started nothing, so a later step tries again.
      if (launched.unreachable) continue;
      if (launched.job_id === null) {
        record_failed_job(this.store, this.now, {
          owner: this.id, kind: "build-target", noun: `build of ${name}`, agent, operation, trigger: parent.trigger, parent_job_id: parent.id, revision_id: this.checked_revision_id(), target: name,
        }, launched.error);
        this.store.append_output(parent.id, `${name}: could not start its Build: ${launched.error}\n`);
        continue;
      }
      this.store.append_output(parent.id, `${name}: Build #${launched.job_id} started on ${host}\n`);
    }
  }

  // Ends a Build all once its Builds have: succeeded when every target was built or skipped, else failed naming the
  // targets that were not; keeps how each ended for the cache's page, then resolves what the cache still lacks.
  private async finish_parent(parent: Job, memory: BuildAllMemory): Promise<void> {
    const children = this.store.child_jobs(parent.id);
    const results = targets(this.settings).map(([name]) => {
      const child = children.findLast((candidate) => target_name_of(candidate) === name) ?? null;
      const skipped = memory.skipped[name] !== undefined;
      const seconds = child?.finished_epoch == null ? null : child.finished_epoch - child.started_epoch;
      return { name, result: skipped ? "present" : child_result(this.store, child, memory.stopped_by !== null), seconds, job_id: child?.id ?? null };
    });
    const named = (words: BuildAllResult[]) => results.filter((result) => words.includes(result.result as BuildAllResult)).map((result) => result.name);
    const failed = named(["failed", "push_failed"]);
    const built = named(["ok"]);
    const parts = [
      failed.length === 0 ? null : `failed: ${failed.join(", ")}`, built.length === 0 ? null : `built: ${built.join(", ")}`,
      named(["present"]).length === 0 ? null : `in the cache already: ${named(["present"]).join(", ")}`,
      named(["superseded"]).length === 0 ? null : `superseded: ${named(["superseded"]).join(", ")}`,
      named(["stopped", "not_started"]).length === 0 ? null : `stopped or not started: ${named(["stopped", "not_started"]).join(", ")}`,
    ].filter((part) => part !== null);
    const summary = `${built.length + named(["present"]).length} of ${results.length} targets built${parts.length === 0 ? "" : ` (${parts.join("; ")})`}`;
    const ok = memory.stopped_by === null && failed.length === 0 && named(["stopped", "not_started"]).length === 0;
    // Stopped by a person, or with only its stopped targets left unbuilt, it did not fail.
    const stopped = !ok && (memory.stopped_by !== null || failed.length === 0);
    const error = ok ? null : memory.stopped_by !== null ? `Stopped by ${memory.stopped_by}: ${summary}` : stopped ? summary : `${failed.length} of ${results.length} targets failed: ${failed.join(", ")}`;
    this.store.append_output(parent.id, `${summary}\n`);
    this.store.set_progress(parent.id, summary);
    this.store.finish_job(parent.id, ok ? "succeeded" : stopped ? "stopped" : "failed", null, error, this.now());
    if (ok) this.store.add_event(this.id, this.now(), "info", `Build all finished: ${summary}`);
    else if (stopped) this.store.add_event(this.id, this.now(), "info", `Build all stopped: ${summary}`);
    else this.store.add_event(this.id, this.now(), "error", `Build all failed: ${summary}`);
    const previous = this.reading();
    this.save_rows(this.current_rows(), previous?.revision ?? null, [], { job_id: parent.id, finished_epoch: this.now(), results }, previous?.flake ?? null, parent.id);
    this.remember({ build_all: undefined });
    await this.resolve_absences(parent.id);
  }
}

// ── Build all's children ─────────────────────────────────────────────────────

// The target a cache's Build or Push operation names, or null for any other.
function target_name(operation: Operation): string | null {
  return (innermost(operation) as { target?: { name?: unknown } }).target?.name as string | undefined ?? null;
}

// The target a job of a cache builds or pushes: the one it names, else the one its operation names.
function target_name_of(job: Job): string | null {
  if (job.target !== null) return job.target;
  try {
    return target_name(JSON.parse(job.command) as Operation);
  } catch {
    // A command that is not an operation's JSON names no target.
    return null;
  }
}

// How one target's Build under a Build all ended; a Build all stopped by a person counts every other failure as stopped.
function child_result(store: Store, child: Job | null, stopped: boolean): BuildAllResult {
  if (child === null) return "not_started";
  if (child.state === "succeeded") return "ok";
  if (child.state === "superseded") return "superseded";
  if (stopped || child.state === "stopped") return "stopped";
  const report = parse_report(store.job(child.id)?.output ?? "", command_marker_token(child.command));
  const facts = report.targets.get(target_name_of(child) ?? "");
  return facts?.built === "1" ? "push_failed" : "failed";
}

// ── Collection ───────────────────────────────────────────────────────────────

// Starts the unit, which the agent does itself when its host declares the unit under hostUnits.
export function collect_unit_operation(unit: string, require_sudo: boolean): Operation {
  return { kind: "programs", steps: [{ argv: [...(require_sudo ? ["sudo", "-n"] : []), "systemctl", "start", unit] }], host_unit: { unit, sudo: require_sudo } };
}
