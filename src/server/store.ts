// Keeps what X-Nix learns in one SQLite file: each deployment's evaluation and last reading, each cache's last reading,
// the jobs with their output and the events of both, every finished build with its products, the fleet runs, and samples of readings over time. Jobs and events name their deployment or cache in
// `deployment_id`, as ids are unique across the two.

// ── Imports ──────────────────────────────────────────────────────────────────

import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type SQLInputValue, type StatementResultingChanges, type StatementSync } from "node:sqlite";
import { migrate, type MigrationStep, type SqlDatabase } from "@x-tech-laboratories/x-app/sql";

// ── Shapes ───────────────────────────────────────────────────────────────────

export interface BuildFilter {
  owner_id?: string;
  target?: string;
  limit?: number;
}

// A reading taken over time, such as a host's store use, kept for charts.
export { metric_names } from "../shared/action_ids.ts";
import { metric_names } from "../shared/action_ids.ts";
import { is_build_product } from "../shared/facts.ts";
import { array_of } from "../shared/guards.ts";
import {
  event_levels, job_kinds, job_states, type EventLevel, type JobKind, type JobState, type Job, type JobWithOutput, type JobWithOutputFrom, type BuildRecord, type Metric,
  type Sample, type EventRow, type ProvisionedAgent, type FleetFreeze, revision_sources, type RevisionSource, type FlakeRevision, type FlakeRevisionView,
  evaluation_states, type EvaluationState, type RevisionEvaluation, type RevisionEvaluationView,
  system_build_states, type SystemBuild, type SystemBuildState, cache_entry_states, type CacheEntry, type CacheEntryState,
  host_deployment_states, type HostDeployment, type HostDeploymentView,
} from "../shared/api_types.ts";
import { flag, integer, json, nullable, one_of, parse_json, real, row_decoder, stored_document, text as words } from "./rows.ts";
export type {
  EventLevel, JobKind, JobState, Job, JobWithOutput, JobWithOutputFrom, BuildRecord, Metric, Sample, EventRow, ProvisionedAgent, FlakeRevision, FlakeRevisionView, RevisionSource,
  EvaluationState, RevisionEvaluation, RevisionEvaluationView, SystemBuild, SystemBuildState, CacheEntry, CacheEntryState,
  HostDeployment, HostDeploymentState, HostDeploymentView,
} from "../shared/api_types.ts";

export interface SampleFilter {
  // Every owner's when left out.
  owner_id?: string;
  metrics: Metric[];
  since_epoch: number;
  // The readings of each owner's metric averaged over spans of this many seconds, each at its span's start; each
  // reading as taken when left out. Readings of an event, such as what a collection freed, are always kept as taken.
  bucket_seconds?: number;
  // The most readings answered, the newest kept when there are more.
  limit?: number;
}

// The metrics read when something happened rather than on every probe, which an average would blur.
const event_metrics: readonly Metric[] = ["collection_freed_bytes"];

// How long samples are kept.
export const sample_retention_in_seconds = 180 * 86400;

// How much output a job keeps: past max_length characters its middle is cut, keeping head_length of the beginning and
// tail_length of the end, together well under the limit so a cut is rare. Tests give a store smaller ones.
export interface OutputLimits {
  max_length: number;
  head_length: number;
  tail_length: number;
}

const job_output_limits: OutputLimits = { max_length: 16 * 2 ** 20, head_length: 2 * 2 ** 20, tail_length: 8 * 2 ** 20 };

// The line a cut leaves where the middle of a job's output was.
export const output_cut_line = "[X-Nix cut the middle of this output here, as the whole was too long to keep]\n";

// What a pruning pass keeps of the history older than the retention.
export interface PruneLimits {
  before_epoch: number;
  // The newest jobs of each kind each owner keeps, and the newest builds of each target.
  kept_per_kind: number;
  kept_events_per_owner: number;
  kept_fleet_runs: number;
  // Kinds whose jobs are kept however old, as they point at something outside the database.
  lasting_kinds: JobKind[];
}

export interface PruneCounts {
  jobs: number;
  revisions: number;
  builds: number;
  events: number;
  fleet_runs: number;
  // Builds of systems and cache entries whose store path no kept evaluation names any more.
  store_paths: number;
  host_deployments: number;
}

// ── Store ────────────────────────────────────────────────────────────────────

const schema = `
  CREATE TABLE IF NOT EXISTS deployment_state (
    deployment_id TEXT PRIMARY KEY,
    evaluation TEXT,
    reading TEXT
  );
  CREATE TABLE IF NOT EXISTS jobs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    deployment_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    command TEXT NOT NULL,
    agent TEXT,
    run_id TEXT,
    state TEXT NOT NULL,
    exit_code INTEGER,
    error TEXT,
    progress TEXT,
    live TEXT,
    output_offset INTEGER NOT NULL DEFAULT 0,
    output TEXT NOT NULL DEFAULT '',
    trigger TEXT NOT NULL,
    started_epoch INTEGER NOT NULL,
    finished_epoch INTEGER
  );
  CREATE INDEX IF NOT EXISTS jobs_by_deployment ON jobs (deployment_id, id);
  CREATE INDEX IF NOT EXISTS jobs_running ON jobs (state) WHERE state = 'running';
  CREATE TABLE IF NOT EXISTS events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    deployment_id TEXT NOT NULL,
    epoch INTEGER NOT NULL,
    level TEXT NOT NULL,
    message TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS events_by_deployment ON events (deployment_id, id);
  CREATE TABLE IF NOT EXISTS cache_state (
    cache_id TEXT PRIMARY KEY,
    reading TEXT
  );
  CREATE TABLE IF NOT EXISTS provisioned_agents (
    host TEXT PRIMARY KEY,
    public_line TEXT NOT NULL,
    job_id INTEGER NOT NULL,
    added_epoch INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS builds (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    job_id INTEGER NOT NULL,
    owner_id TEXT NOT NULL,
    target TEXT NOT NULL,
    agent TEXT,
    store_path TEXT,
    succeeded INTEGER NOT NULL,
    started_epoch INTEGER NOT NULL,
    finished_epoch INTEGER NOT NULL,
    products TEXT NOT NULL DEFAULT '[]'
  );
  CREATE INDEX IF NOT EXISTS builds_by_owner ON builds (owner_id, target, id);
  CREATE TABLE IF NOT EXISTS cache_server_state (
    cache_id TEXT PRIMARY KEY,
    reading TEXT
  );
  CREATE TABLE IF NOT EXISTS fleet_runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    state TEXT NOT NULL,
    run TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS samples (
    owner_id TEXT NOT NULL,
    metric TEXT NOT NULL,
    epoch INTEGER NOT NULL,
    value REAL NOT NULL,
    PRIMARY KEY (owner_id, metric, epoch)
  );
`;

// The schema's steps, each run once in order on a database, which keeps how far it got under the owner "x-nix". The first
// is the schema as it stood before steps were counted, so a database made then takes it as a no-op.
const migrations: MigrationStep[] = [
  [schema],
  (database: SqlDatabase) => {
    // A database made before builds kept their live progress gains the column.
    const columns = database.prepare("PRAGMA table_info(jobs)").all() as { name: string }[];
    if (!columns.some((column) => column.name === "live")) database.exec("ALTER TABLE jobs ADD COLUMN live TEXT");
  },
  // Finds a run's job without reading every job, as a host's runs page does for each run.
  "CREATE INDEX IF NOT EXISTS jobs_by_run ON jobs (run_id)",
  // Reads every owner's samples of some metrics since a time, as the charts of the whole fleet do.
  "CREATE INDEX IF NOT EXISTS samples_by_metric ON samples (metric, epoch)",
  // Each hour's total and count of every reading taken on each probe, so a month of five-minute readings of every host is
  // averaged from a twelfth of the rows; filled from the readings already kept.
  [
    `CREATE TABLE IF NOT EXISTS sample_hours (
      owner_id TEXT NOT NULL,
      metric TEXT NOT NULL,
      hour INTEGER NOT NULL,
      total REAL NOT NULL,
      count INTEGER NOT NULL,
      PRIMARY KEY (owner_id, metric, hour)
    )`,
    "CREATE INDEX IF NOT EXISTS sample_hours_by_metric ON sample_hours (metric, hour)",
    `INSERT OR IGNORE INTO sample_hours (owner_id, metric, hour, total, count) SELECT owner_id, metric, epoch - epoch % 3600, SUM(value), COUNT(*)
      FROM samples WHERE metric NOT IN ('collection_freed_bytes') GROUP BY owner_id, metric, epoch - epoch % 3600`,
  ],
  // A job's output is kept as the pieces it was added in, each at where it starts, so adding one writes only it rather than
  // the whole output again, and a page can read on from where it left off.
  (database: SqlDatabase) => {
    database.exec(`CREATE TABLE job_output (
      job_id INTEGER NOT NULL,
      start INTEGER NOT NULL,
      text TEXT NOT NULL,
      PRIMARY KEY (job_id, start)
    )`);
    database.exec("ALTER TABLE jobs ADD COLUMN output_length INTEGER NOT NULL DEFAULT 0");
    database.exec("ALTER TABLE jobs ADD COLUMN output_cuts INTEGER NOT NULL DEFAULT 0");
    const insert = database.prepare("INSERT INTO job_output (job_id, start, text) VALUES (?, 0, ?)");
    const length = database.prepare("UPDATE jobs SET output_length = ? WHERE id = ?");
    for (const row of database.prepare("SELECT id, output FROM jobs WHERE output != ''").all() as { id: number; output: string }[]) {
      insert.run(row.id, row.output);
      length.run(row.output.length, row.id);
    }
    database.exec("ALTER TABLE jobs DROP COLUMN output");
  },
  // The force started job a running job is frozen for, so it is thawed once that job ends, even across a restart.
  "ALTER TABLE jobs ADD COLUMN frozen_by INTEGER",
  // The server's own state that belongs to no one owner, such as the fleet's freeze, as JSON documents by name.
  "CREATE TABLE IF NOT EXISTS server_state (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
  // The job whose end started this one, such as the update whose new revision a check evaluates; null for one a person,
  // a schedule or a push started, and for every job kept before it was recorded.
  ["ALTER TABLE jobs ADD COLUMN parent_job_id INTEGER", "CREATE INDEX IF NOT EXISTS jobs_by_parent ON jobs (parent_job_id) WHERE parent_job_id IS NOT NULL"],
  // Every revision of a declared flake X-Nix has seen, one per commit (or narHash, for a flake with no commit), ordered
  // by where it sits on the branch the flake follows.
  [
    `CREATE TABLE IF NOT EXISTS flake_revisions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      flake_id TEXT NOT NULL,
      "commit" TEXT NOT NULL,
      nar_hash TEXT,
      last_modified_epoch INTEGER,
      committed_epoch INTEGER,
      position INTEGER,
      parent_commit TEXT,
      seen_epoch INTEGER NOT NULL,
      seen_by TEXT NOT NULL,
      seen_by_job_id INTEGER,
      abandoned INTEGER NOT NULL DEFAULT 0,
      UNIQUE (flake_id, "commit")
    )`,
    "CREATE INDEX IF NOT EXISTS flake_revisions_by_position ON flake_revisions (flake_id, abandoned, position)",
  ],
  // The revision each job works on, null for a job kept before revisions were recorded and for one no revision names.
  ["ALTER TABLE jobs ADD COLUMN revision_id INTEGER", "CREATE INDEX IF NOT EXISTS jobs_by_revision ON jobs (revision_id) WHERE revision_id IS NOT NULL"],
  // Each deployment's evaluation of each revision, per evaluation operation, which names the deployment's target.
  [
    `CREATE TABLE IF NOT EXISTS evaluations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      revision_id INTEGER NOT NULL,
      deployment_id TEXT NOT NULL,
      operation_hash TEXT NOT NULL,
      state TEXT NOT NULL,
      drv_path TEXT,
      out_path TEXT,
      job_id INTEGER,
      error TEXT,
      attempts INTEGER NOT NULL DEFAULT 0,
      started_epoch INTEGER NOT NULL,
      finished_epoch INTEGER,
      UNIQUE (revision_id, deployment_id, operation_hash)
    )`,
    "CREATE INDEX IF NOT EXISTS evaluations_by_deployment ON evaluations (deployment_id, id)",
    "CREATE INDEX IF NOT EXISTS evaluations_by_job ON evaluations (job_id) WHERE job_id IS NOT NULL",
  ],
  // Each system built, being built or failed to build, once per store path and the host it was built on.
  [
    `CREATE TABLE IF NOT EXISTS system_builds (
      out_path TEXT NOT NULL,
      builder_host TEXT NOT NULL,
      drv_path TEXT,
      state TEXT NOT NULL,
      job_id INTEGER,
      error TEXT,
      attempts INTEGER NOT NULL DEFAULT 0,
      started_epoch INTEGER NOT NULL,
      finished_epoch INTEGER,
      PRIMARY KEY (out_path, builder_host)
    )`,
    "CREATE INDEX IF NOT EXISTS system_builds_by_job ON system_builds (job_id) WHERE job_id IS NOT NULL",
  ],
  // Whether each cache holds each store path's closure, as its checks, builds and pushes found.
  [
    `CREATE TABLE IF NOT EXISTS cache_entries (
      cache_id TEXT NOT NULL,
      out_path TEXT NOT NULL,
      state TEXT NOT NULL,
      job_id INTEGER,
      error TEXT,
      attempts INTEGER NOT NULL DEFAULT 0,
      checked_epoch INTEGER NOT NULL,
      PRIMARY KEY (cache_id, out_path)
    )`,
    "CREATE INDEX IF NOT EXISTS cache_entries_by_path ON cache_entries (out_path)",
  ],
  // Each switch of a deployment's host to a revision's system that X-Nix ran, learnt of or waits to run.
  [
    `CREATE TABLE IF NOT EXISTS host_deployments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      deployment_id TEXT NOT NULL,
      revision_id INTEGER,
      out_path TEXT,
      kind TEXT NOT NULL,
      trigger TEXT NOT NULL,
      state TEXT NOT NULL,
      job_id INTEGER,
      reason TEXT,
      started_epoch INTEGER NOT NULL,
      available_epoch INTEGER,
      activated_epoch INTEGER,
      finished_epoch INTEGER
    )`,
    "CREATE INDEX IF NOT EXISTS host_deployments_by_deployment ON host_deployments (deployment_id, id)",
    "CREATE INDEX IF NOT EXISTS host_deployments_by_job ON host_deployments (job_id) WHERE job_id IS NOT NULL",
  ],
  // The revision whose arrival stopped a job, which its page links; null for every job no newer revision stopped.
  ["ALTER TABLE jobs ADD COLUMN superseded_by_revision_id INTEGER"],
  // How long newer revisions of each flake have kept stopping each kind of job, and the job let run to its end once that
  // reached max_supersede_delay, kept here so a restart of the server neither resets the chain nor forgets the job.
  [
    `CREATE TABLE IF NOT EXISTS supersede_chains (
      flake_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      since_epoch INTEGER,
      last_stop_epoch INTEGER,
      kept_job_id INTEGER,
      kept_revision_id INTEGER,
      PRIMARY KEY (flake_id, kind)
    )`,
  ],
  // The one target a job acts on when its owner has several, such as the configuration a cache's Build or Push builds or
  // pushes; null for every other job.
  ["ALTER TABLE jobs ADD COLUMN target TEXT"],
  // A job a person stopped, or newer work made stale, ends in a state of its own rather than as failed with its error
  // saying why; the jobs kept from before are moved to theirs by that error.
  [
    `UPDATE jobs SET state = 'superseded' WHERE state = 'failed' AND (superseded_by_revision_id IS NOT NULL
      OR error LIKE 'Superseded by revision %' OR error LIKE 'A % took its place before it started%')`,
    `UPDATE jobs SET state = 'stopped' WHERE state = 'failed' AND (error LIKE 'Stopped by %' OR error LIKE '% stopped it before it started')`,
  ],
];

// How a guarded switch that rolled itself back, or failed to, starts its job's error, which the metrics count.
export const rolled_back_error = "Rolled back to the previous system:";
export const rollback_failed_error = "The rollback failed:";

const job_columns = "id, deployment_id, kind, command, agent, run_id, state, exit_code, error, progress, live, output_offset, output_length, output_cuts, trigger, started_epoch, finished_epoch, frozen_by, parent_job_id, revision_id, target";

// ── Rows ─────────────────────────────────────────────────────────────────────

// A job as its row keeps it, without what the server adds where it answers jobs.
const job_row = row_decoder<Omit<Job, "for">>("jobs", {
  id: integer, deployment_id: words, kind: one_of(job_kinds), command: words, agent: nullable(words), run_id: nullable(words), state: one_of(job_states),
  exit_code: nullable(integer), error: nullable(words), progress: nullable(words), live: nullable(words), output_offset: integer, output_length: integer,
  output_cuts: integer, trigger: words, started_epoch: integer, finished_epoch: nullable(integer), frozen_by: nullable(integer),
  parent_job_id: nullable(integer), revision_id: nullable(integer), target: nullable(words),
});

const revision_columns = 'id, flake_id, "commit", nar_hash, last_modified_epoch, committed_epoch, position, parent_commit, seen_epoch, seen_by, seen_by_job_id, abandoned';

const revision_row = row_decoder<FlakeRevision>("flake_revisions", {
  id: integer, flake_id: words, commit: words, nar_hash: nullable(words), last_modified_epoch: nullable(integer), committed_epoch: nullable(integer),
  position: nullable(integer), parent_commit: nullable(words), seen_epoch: integer, seen_by: one_of(revision_sources), seen_by_job_id: nullable(integer), abandoned: flag,
});

const position_row = row_decoder<{ value: number | null }>("flake_revisions", { value: nullable(integer) });

const revision_view_row = row_decoder<Omit<FlakeRevisionView, "rollout">>("flake_revisions", {
  id: integer, flake_id: words, commit: words, nar_hash: nullable(words), last_modified_epoch: nullable(integer), committed_epoch: nullable(integer),
  position: nullable(integer), parent_commit: nullable(words), seen_epoch: integer, seen_by: one_of(revision_sources), seen_by_job_id: nullable(integer), abandoned: flag,
  job_count: integer, evaluations_succeeded: integer, evaluations_failed: integer, evaluations_running: integer,
});

const evaluation_columns = "id, revision_id, deployment_id, operation_hash, state, drv_path, out_path, job_id, error, attempts, started_epoch, finished_epoch";

const evaluation_fields = {
  id: integer, revision_id: integer, deployment_id: words, operation_hash: words, state: one_of(evaluation_states), drv_path: nullable(words),
  out_path: nullable(words), job_id: nullable(integer), error: nullable(words), attempts: integer, started_epoch: integer, finished_epoch: nullable(integer),
};

const evaluation_row = row_decoder<RevisionEvaluation>("evaluations", evaluation_fields);
const evaluation_view_row = row_decoder<RevisionEvaluationView>("evaluations", { ...evaluation_fields, commit: words });

const system_build_columns = "out_path, builder_host, drv_path, state, job_id, error, attempts, started_epoch, finished_epoch";

const system_build_row = row_decoder<SystemBuild>("system_builds", {
  out_path: words, builder_host: words, drv_path: nullable(words), state: one_of(system_build_states), job_id: nullable(integer), error: nullable(words),
  attempts: integer, started_epoch: integer, finished_epoch: nullable(integer),
});

const cache_entry_columns = "cache_id, out_path, state, job_id, error, attempts, checked_epoch";

const cache_entry_row = row_decoder<CacheEntry>("cache_entries", {
  cache_id: words, out_path: words, state: one_of(cache_entry_states), job_id: nullable(integer), error: nullable(words), attempts: integer, checked_epoch: integer,
});

const served_revision_row = row_decoder<{ out_path: string; id: number; commit: string; deployment_id: string }>("evaluations", {
  out_path: words, id: integer, commit: words, deployment_id: words,
});

const supersede_chain_row = row_decoder<SupersedeChain>("supersede_chains", {
  flake_id: words, kind: words, since_epoch: nullable(integer), last_stop_epoch: nullable(integer), kept_job_id: nullable(integer), kept_revision_id: nullable(integer),
});

const host_deployment_columns = "id, deployment_id, revision_id, out_path, kind, trigger, state, job_id, reason, started_epoch, available_epoch, activated_epoch, finished_epoch";

const host_deployment_fields = {
  id: integer, deployment_id: words, revision_id: nullable(integer), out_path: nullable(words), kind: words, trigger: words, state: one_of(host_deployment_states),
  job_id: nullable(integer), reason: nullable(words), started_epoch: integer, available_epoch: nullable(integer), activated_epoch: nullable(integer),
  finished_epoch: nullable(integer),
};

const host_deployment_row = row_decoder<HostDeployment>("host_deployments", host_deployment_fields);
const host_deployment_view_row = row_decoder<HostDeploymentView>("host_deployments", { ...host_deployment_fields, commit: nullable(words), position: nullable(integer) });

const build_row = row_decoder<BuildRecord>("builds", {
  id: integer, job_id: integer, owner_id: words, target: words, agent: nullable(words), store_path: nullable(words), succeeded: flag,
  started_epoch: integer, finished_epoch: integer,
  // Products that cannot be read are shown as none rather than failing the build's row.
  products: json(array_of(is_build_product), []),
});

const event_row = row_decoder<EventRow>("events", { id: integer, deployment_id: words, epoch: integer, level: one_of(event_levels), message: words });
const provisioned_agent_row = row_decoder<ProvisionedAgent>("provisioned_agents", { host: words, public_line: words, job_id: integer, added_epoch: integer });
const sample_row = row_decoder<Sample>("samples", { owner_id: words, metric: one_of(metric_names), epoch: integer, value: real });
const value_row = row_decoder<{ value: string | null }>("a document", { value: nullable(words) });
const output_piece_row = row_decoder<{ start: number; text: string }>("job_output", { start: integer, text: words });
const output_length_row = row_decoder<{ output_length: number }>("jobs", { output_length: integer });
const job_end_row = row_decoder<{ deployment_id: string; state: string }>("jobs", { deployment_id: words, state: words });
const owner_target_row = row_decoder<{ owner_id: string; target: string }>("builds", { owner_id: words, target: words });
const state_count_row = row_decoder<{ state: string; count: number }>("fleet_runs", { state: words, count: integer });
const rollback_total_row = row_decoder<{ owner_id: string; how: "manual" | "automatic"; state: "succeeded" | "failed"; count: number }>("jobs", {
  owner_id: words, how: one_of(["manual", "automatic"]), state: one_of(["succeeded", "failed"]), count: integer,
});
const job_total_row = row_decoder<{ kind: JobKind; state: JobState; count: number; seconds: number }>("jobs", {
  kind: one_of(job_kinds), state: one_of(job_states), count: integer, seconds: real,
});

export interface JobFilter {
  deployment_id?: string;
  kind?: JobKind;
  // Evaluations and cache checks run every hour and would push every other job out of the list, so they are left out
  // unless asked for.
  include_evaluations?: boolean;
  // Only jobs started at or after this time.
  since_epoch?: number;
  // Only the jobs of this revision (FlakeRevision.id), evaluations and checks among them.
  revision_id?: number;
  limit?: number;
}

// How long newer revisions of a flake have kept stopping one kind of job: since when the first job the chain stopped
// started and when the last was stopped (both null once the chain let a job run to its end, until the next stop), and
// the job it let run to its end with the revision that job works on.
export interface SupersedeChain {
  flake_id: string;
  kind: string;
  since_epoch: number | null;
  last_stop_epoch: number | null;
  kept_job_id: number | null;
  kept_revision_id: number | null;
}

// A revision as a writer saw it, which upsert_revision keeps; the fields it may not know are null.
export interface SeenRevision {
  flake_id: string;
  commit: string;
  nar_hash: string | null;
  last_modified_epoch: number | null;
  committed_epoch: number | null;
  parent_commit: string | null;
  seen_by: RevisionSource;
  seen_by_job_id: number | null;
}

// What names one evaluation of a revision: the revision, the deployment and its evaluation operation's hash.
export interface EvaluationKey {
  revision_id: number;
  deployment_id: string;
  operation_hash: string;
}

// How an evaluation of a revision ended, as finish_revision_evaluation keeps it.
export interface EvaluationEnd {
  state: Exclude<EvaluationState, "running">;
  out_path?: string | null;
  drv_path?: string | null;
  error?: string | null;
  job_id: number | null;
  // Whether a failure counts towards the retry cap; one whose host never answered says nothing of the revision.
  counted: boolean;
  started_epoch: number;
  finished_epoch: number;
}

export class Store {
  private readonly database: DatabaseSync;
  private readonly listeners = new Set<() => void>();
  // Each statement prepared once, by its SQL; the SQL varies only with the count of a list or a limit, so they are few.
  private readonly statements = new Map<string, StatementSync>();
  private readonly job_listeners = new Set<(owner_id: string) => void>();
  private readonly end_listeners = new Set<(job_id: number, owner_id: string) => void>();
  readonly output_limits: OutputLimits;

  // The connection, for the accounts X-Libs keeps in the same database.
  get sql(): DatabaseSync {
    return this.database;
  }

  constructor(path: string, output_limits: OutputLimits = job_output_limits) {
    this.output_limits = output_limits;
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.database = new DatabaseSync(path);
    this.database.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
    migrate(this.database as unknown as SqlDatabase, migrations, { owner: "x-nix" });
  }

  close(): void {
    this.database.close();
  }

  // Calls the listener after every write, until the returned function is called.
  on_change(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }

  // Calls the listener with the owner of every job created, until the returned function is called.
  on_job_created(listener: (owner_id: string) => void): () => void {
    this.job_listeners.add(listener);
    return () => void this.job_listeners.delete(listener);
  }

  // Calls the listener with every job that stops running, and its owner, until the returned function is called.
  on_job_finished(listener: (job_id: number, owner_id: string) => void): () => void {
    this.end_listeners.add(listener);
    return () => void this.end_listeners.delete(listener);
  }

  private statement(sql: string): StatementSync {
    let statement = this.statements.get(sql);
    if (statement === undefined) {
      statement = this.database.prepare(sql);
      this.statements.set(sql, statement);
    }
    return statement;
  }

  private run(sql: string, ...values: SQLInputValue[]): StatementResultingChanges {
    const result = this.statement(sql).run(...values);
    if (Number(result.changes) > 0) this.notify();
    return result;
  }

  private notify(): void {
    for (const listener of this.listeners) listener();
  }

  // ── Deployment state ─────────────────────────────────────────────────────

  evaluation<Shape>(deployment_id: string): Shape | null {
    return this.state_column<Shape>(deployment_id, "evaluation");
  }

  save_evaluation(deployment_id: string, evaluation: unknown): void {
    this.save_document("deployment_state", "deployment_id", deployment_id, "evaluation", evaluation);
  }

  reading<Shape>(deployment_id: string): Shape | null {
    return this.state_column<Shape>(deployment_id, "reading");
  }

  save_reading(deployment_id: string, reading: unknown): void {
    this.save_document("deployment_state", "deployment_id", deployment_id, "reading", reading);
  }

  private state_column<Shape>(deployment_id: string, column: "evaluation" | "reading"): Shape | null {
    return stored_document<Shape>(value_row.one(this.statement(`SELECT ${column} AS value FROM deployment_state WHERE deployment_id = ?`).get(deployment_id))?.value);
  }

  // ── Cache state ──────────────────────────────────────────────────────────

  cache_reading<Shape>(cache_id: string): Shape | null {
    return stored_document<Shape>(value_row.one(this.statement("SELECT reading AS value FROM cache_state WHERE cache_id = ?").get(cache_id))?.value);
  }

  save_cache_reading(cache_id: string, reading: unknown): void {
    this.save_document("cache_state", "cache_id", cache_id, "reading", reading);
  }

  // What the cache server's own endpoints last answered.
  cache_server_reading<Shape>(cache_id: string): Shape | null {
    return stored_document<Shape>(value_row.one(this.statement("SELECT reading AS value FROM cache_server_state WHERE cache_id = ?").get(cache_id))?.value);
  }

  save_cache_server_reading(cache_id: string, reading: unknown): void {
    this.save_document("cache_server_state", "cache_id", cache_id, "reading", reading);
  }

  // ── Fleet freeze ─────────────────────────────────────────────────────────

  // The fleet's freeze, or null while automatic work runs.
  fleet_freeze(): FleetFreeze | null {
    return stored_document<FleetFreeze>(value_row.one(this.statement("SELECT value FROM server_state WHERE key = 'fleet_freeze'").get())?.value);
  }

  // Freezes the fleet, or thaws it with null.
  set_fleet_freeze(freeze: FleetFreeze | null): void {
    if (freeze !== null) return this.save_document("server_state", "key", "fleet_freeze", "value", freeze);
    if (Number(this.statement("DELETE FROM server_state WHERE key = 'fleet_freeze'").run().changes) > 0) this.notify();
  }

  // Keeps a JSON document unless it is the one kept already, and tells the listeners only when more changed than when it
  // was last checked: a probe that finds what the last one found writes the new time, but no page needs to load again.
  private save_document(table: string, key_column: string, key: string, column: string, value: unknown): void {
    const text = JSON.stringify(value);
    const stored = value_row.one(this.statement(`SELECT ${column} AS value FROM ${table} WHERE ${key_column} = ?`).get(key))?.value ?? null;
    if (stored === text) return;
    this.statement(`INSERT INTO ${table} (${key_column}, ${column}) VALUES (?, ?)
      ON CONFLICT (${key_column}) DO UPDATE SET ${column} = excluded.${column}`).run(key, text);
    if (stored === null || JSON.stringify(parse_json(stored), without_check_times) !== JSON.stringify(value, without_check_times)) this.notify();
  }

  // ── Jobs ─────────────────────────────────────────────────────────────────

  // Keeps a new running job, answering its id; parent_job_id names the job whose end started it, when one did.
  // revision_id names the flake revision it works on, when one is known, and target the one target of its owner it acts on.
  create_job(job: Pick<Job, "deployment_id" | "kind" | "command" | "agent" | "run_id" | "trigger" | "started_epoch"> & {
    parent_job_id?: number | null; revision_id?: number | null; target?: string | null;
  }): number {
    const result = this.run(`INSERT INTO jobs (deployment_id, kind, command, agent, run_id, state, trigger, started_epoch, parent_job_id, revision_id, target)
      VALUES (?, ?, ?, ?, ?, 'running', ?, ?, ?, ?, ?)`, job.deployment_id, job.kind, job.command, job.agent, job.run_id, job.trigger, job.started_epoch, job.parent_job_id ?? null,
    job.revision_id ?? null, job.target ?? null);
    for (const listener of this.job_listeners) listener(job.deployment_id);
    return Number(result.lastInsertRowid);
  }

  // Adds a run's output to the job, cutting its middle once the whole would pass the limit; output_offset is where the
  // run's own output continues, which a cut leaves alone.
  append_output(job_id: number, text: string, output_offset: number | null = null): void {
    if (text === "" && output_offset === null) return;
    this.transaction(() => this.append_output_rows(job_id, text, output_offset));
  }

  private append_output_rows(job_id: number, text: string, output_offset: number | null): void {
    const progress = text.split("\n").map((line) => line.trim()).filter(Boolean).pop()?.slice(0, 200) ?? null;
    const stored = output_length_row.one(this.statement("SELECT output_length FROM jobs WHERE id = ?").get(job_id));
    if (stored === null) return;
    if (stored.output_length + text.length > this.output_limits.max_length) {
      const output = cut_output(this.output_from(job_id, 0) + text, this.output_limits);
      this.statement("DELETE FROM job_output WHERE job_id = ?").run(job_id);
      this.statement("INSERT INTO job_output (job_id, start, text) VALUES (?, 0, ?)").run(job_id, output);
      this.run(`UPDATE jobs SET output_length = ?, output_cuts = output_cuts + 1, progress = COALESCE(?, progress),
        output_offset = COALESCE(?, output_offset) WHERE id = ?`, output.length, progress, output_offset, job_id);
      return;
    }
    if (text !== "") this.statement("INSERT INTO job_output (job_id, start, text) VALUES (?, ?, ?)").run(job_id, stored.output_length, text);
    this.run(`UPDATE jobs SET output_length = output_length + ?, progress = COALESCE(?, progress),
      output_offset = COALESCE(?, output_offset) WHERE id = ?`, text.length, progress, output_offset, job_id);
  }

  // The job's output from a point on, in characters as JavaScript counts them.
  private output_from(job_id: number, from: number): string {
    const pieces = output_piece_row.all(this.statement(`SELECT start, text FROM job_output WHERE job_id = ?
      AND start >= COALESCE((SELECT MAX(start) FROM job_output WHERE job_id = ? AND start <= ?), 0) ORDER BY start`).all(job_id, job_id, from));
    const whole = pieces.map((piece) => piece.text).join("");
    return pieces[0] === undefined ? "" : whole.slice(Math.max(0, from - pieces[0].start));
  }

  // The last characters of the job's output, for a look at what it said last without reading it all.
  output_tail(job_id: number, length: number): string {
    const row = output_length_row.one(this.statement("SELECT output_length FROM jobs WHERE id = ?").get(job_id));
    return row === null ? "" : this.output_from(job_id, Math.max(0, row.output_length - length));
  }

  // For a job whose run has not started yet, such as a switch waiting on the build of the system it activates.
  set_command(job_id: number, command: string): void {
    this.run("UPDATE jobs SET command = ? WHERE id = ?", command, job_id);
  }

  // For a held build, whose run gets its id only once it starts.
  set_run_id(job_id: number, run_id: string): void {
    this.run("UPDATE jobs SET run_id = ? WHERE id = ?", run_id, job_id);
  }

  // For a job that goes on once its run has ended, such as an update whose candidate its Builds build before it lands;
  // the run is forgotten on its agent, and the job's owner finishes the job itself.
  detach_run(job_id: number): void {
    this.run("UPDATE jobs SET run_id = NULL WHERE id = ?", job_id);
  }

  // For a job whose revision is known only once it has read it, such as an evaluation, or produced it, such as an update.
  set_job_revision(job_id: number, revision_id: number | null): void {
    this.run("UPDATE jobs SET revision_id = ? WHERE id = ? AND revision_id IS NOT ?", revision_id, job_id, revision_id);
  }

  set_frozen_by(job_id: number, by: number | null): void {
    this.run("UPDATE jobs SET frozen_by = ? WHERE id = ?", by, job_id);
  }

  // Every job frozen for a force started one, oldest first.
  frozen_jobs(): Job[] {
    return job_row.all(this.statement(`SELECT ${job_columns} FROM jobs WHERE frozen_by IS NOT NULL ORDER BY id`).all());
  }

  set_progress(job_id: number, progress: string): void {
    this.run("UPDATE jobs SET progress = ? WHERE id = ?", progress.slice(0, 200), job_id);
  }

  set_live(job_id: number, live: unknown): void {
    this.run("UPDATE jobs SET live = ? WHERE id = ?", JSON.stringify(live), job_id);
  }

  finish_job(job_id: number, state: Exclude<JobState, "running">, exit_code: number | null, error: string | null, finished_epoch: number): void {
    const was = job_end_row.one(this.statement("SELECT deployment_id, state FROM jobs WHERE id = ?").get(job_id));
    this.run("UPDATE jobs SET state = ?, exit_code = ?, error = ?, finished_epoch = ? WHERE id = ?", state, exit_code, error, finished_epoch, job_id);
    if (was?.state === "running") for (const listener of this.end_listeners) listener(job_id, was.deployment_id);
  }

  job(job_id: number): JobWithOutput | null {
    const row = job_row.one(this.statement(`SELECT ${job_columns} FROM jobs WHERE id = ?`).get(job_id));
    return row === null ? null : { ...row, output: this.output_from(job_id, 0) };
  }

  // The job with its output from a point on, or whole when the point is past its end or its middle was cut since the
  // count of cuts given, so a page that read the output up to there adds only what is new, and the jobs it started.
  job_from(job_id: number, from: number, cuts: number): JobWithOutputFrom | null {
    const row = job_row.one(this.statement(`SELECT ${job_columns} FROM jobs WHERE id = ?`).get(job_id));
    if (row === null) return null;
    const output_from = cuts === row.output_cuts && from >= 0 && from <= row.output_length ? Math.trunc(from) : 0;
    const children = this.child_jobs(job_id).map(({ id, deployment_id, kind, state, trigger, started_epoch, finished_epoch, target }) => ({
      id, deployment_id, kind, state, trigger, started_epoch, finished_epoch, target,
    }));
    const revision = row.revision_id === null ? null : this.revision(row.revision_id);
    const superseding = this.superseded_by(job_id);
    const superseded_by = superseding === null ? null : this.revision(superseding);
    return { ...row, output: this.output_from(job_id, output_from), output_from, children, revision, superseded_by };
  }

  // Names the revision whose arrival stopped the job.
  set_superseded_by(job_id: number, revision_id: number): void {
    this.run("UPDATE jobs SET superseded_by_revision_id = ? WHERE id = ?", revision_id, job_id);
  }

  // The revision whose arrival stopped the job, or null when none did.
  superseded_by(job_id: number): number | null {
    const row = position_row.one(this.statement("SELECT superseded_by_revision_id AS value FROM jobs WHERE id = ?").get(job_id));
    return row?.value ?? null;
  }

  // ── Superseding chains ───────────────────────────────────────────────────

  supersede_chain(flake_id: string, kind: string): SupersedeChain | null {
    return supersede_chain_row.one(this.statement(`SELECT flake_id, kind, since_epoch, last_stop_epoch, kept_job_id, kept_revision_id FROM supersede_chains
      WHERE flake_id = ? AND kind = ?`).get(flake_id, kind));
  }

  // Every chain of the flake, the job kinds in name order.
  supersede_chains(flake_id: string): SupersedeChain[] {
    return supersede_chain_row.all(this.statement(`SELECT flake_id, kind, since_epoch, last_stop_epoch, kept_job_id, kept_revision_id FROM supersede_chains
      WHERE flake_id = ? ORDER BY kind`).all(flake_id));
  }

  // Writes the chain's times and kept job, the fields not given keeping what they were.
  save_supersede_chain(chain: SupersedeChain): void {
    this.run(`INSERT INTO supersede_chains (flake_id, kind, since_epoch, last_stop_epoch, kept_job_id, kept_revision_id) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (flake_id, kind) DO UPDATE SET since_epoch = excluded.since_epoch, last_stop_epoch = excluded.last_stop_epoch,
      kept_job_id = excluded.kept_job_id, kept_revision_id = excluded.kept_revision_id`,
    chain.flake_id, chain.kind, chain.since_epoch, chain.last_stop_epoch, chain.kept_job_id, chain.kept_revision_id);
  }

  // The jobs this one started, oldest first.
  child_jobs(job_id: number): Job[] {
    return job_row.all(this.statement(`SELECT ${job_columns} FROM jobs WHERE parent_job_id = ? ORDER BY id`).all(job_id));
  }

  // The job that started the chain this one is part of, following parents back at most `limit` steps; the job itself
  // when nothing started it, and null when it is gone.
  chain_root(job_id: number, limit = 20): Job | null {
    let job = job_row.one(this.statement(`SELECT ${job_columns} FROM jobs WHERE id = ?`).get(job_id));
    for (let step = 0; job !== null && job.parent_job_id !== null && step < limit; step++) {
      const parent = job_row.one(this.statement(`SELECT ${job_columns} FROM jobs WHERE id = ?`).get(job.parent_job_id));
      if (parent === null) break;
      job = parent;
    }
    return job;
  }

  // The newest job for a long run, whoever owns it.
  job_by_run(run_id: string): Job | null {
    const row = this.statement(`SELECT ${job_columns} FROM jobs WHERE run_id = ? ORDER BY id DESC LIMIT 1`).get(run_id);
    return job_row.one(row);
  }

  // The deployment's job for a long run, such as a switch an agent ran on its own and reported later.
  job_for_run(deployment_id: string, run_id: string): Job | null {
    const row = this.statement(`SELECT ${job_columns} FROM jobs WHERE deployment_id = ? AND run_id = ? ORDER BY id DESC LIMIT 1`).get(deployment_id, run_id);
    return job_row.one(row);
  }

  // The deployment's running job of these kinds, newest first.
  running_job(deployment_id: string, kinds: JobKind[]): Job | null {
    const row = this.statement(`SELECT ${job_columns} FROM jobs WHERE state = 'running' AND deployment_id = ?
      AND kind IN (${kinds.map(() => "?").join(", ")}) ORDER BY id DESC LIMIT 1`).get(deployment_id, ...kinds);
    return job_row.one(row);
  }

  // Every running job of these kinds, oldest first, whoever it belongs to.
  running_jobs(kinds: JobKind[]): Job[] {
    const rows = this.statement(`SELECT ${job_columns} FROM jobs WHERE state = 'running'
      AND kind IN (${kinds.map(() => "?").join(", ")}) ORDER BY id`).all(...kinds);
    return job_row.all(rows);
  }

  // Every running job, oldest first, or only the owner's.
  all_running_jobs(owner: string | null = null): Job[] {
    const rows = owner === null
      ? this.statement(`SELECT ${job_columns} FROM jobs WHERE state = 'running' ORDER BY id`).all()
      : this.statement(`SELECT ${job_columns} FROM jobs WHERE state = 'running' AND deployment_id = ? ORDER BY id`).all(owner);
    return job_row.all(rows);
  }

  // The longest any of the owner's last ten successful jobs of the kind took, in seconds, or null before the first.
  longest_success(owner: string, kind: JobKind): number | null {
    const row = this.statement(`SELECT MAX(finished_epoch - started_epoch) AS longest FROM (SELECT started_epoch, finished_epoch FROM jobs
      WHERE deployment_id = ? AND kind = ? AND state = 'succeeded' AND finished_epoch IS NOT NULL ORDER BY id DESC LIMIT 10)`).get(owner, kind) as { longest: number | null };
    return row.longest;
  }

  // How many jobs the kept history holds of each kind and state, and how many seconds the finished ones took together.
  job_totals(): { kind: JobKind; state: JobState; count: number; seconds: number }[] {
    return job_total_row.all(this.statement(`SELECT kind, state, COUNT(*) AS count, COALESCE(SUM(finished_epoch - started_epoch), 0) AS seconds
      FROM jobs GROUP BY kind, state ORDER BY kind, state`).all());
  }

  // The rollbacks in the kept history by owner: rollback jobs someone started (manual), and guarded switches that rolled
  // themselves back (automatic), each by whether it got the previous system back.
  rollback_totals(): { owner_id: string; how: "manual" | "automatic"; state: "succeeded" | "failed"; count: number }[] {
    return rollback_total_row.all(this.statement(`SELECT deployment_id AS owner_id, how, outcome AS state, COUNT(*) AS count FROM (
        SELECT deployment_id, 'manual' AS how, state AS outcome FROM jobs WHERE kind = 'rollback' AND state IN ('succeeded', 'failed')
        UNION ALL SELECT deployment_id, 'automatic', 'succeeded' FROM jobs WHERE kind != 'rollback' AND error LIKE ?
        UNION ALL SELECT deployment_id, 'automatic', 'failed' FROM jobs WHERE kind != 'rollback' AND error LIKE ?
      ) GROUP BY deployment_id, how, outcome ORDER BY deployment_id, how, outcome`).all(`${rolled_back_error}%`, `${rollback_failed_error}%`));
  }

  // Throws when the database cannot be read, for the readiness check.
  check(): void {
    this.statement("SELECT 1 FROM jobs LIMIT 1").get();
  }

  jobs(filter: JobFilter = {}): Job[] {
    const conditions: string[] = [];
    const values: (string | number)[] = [];
    if (filter.deployment_id !== undefined) {
      conditions.push("deployment_id = ?");
      values.push(filter.deployment_id);
    }
    if (filter.kind !== undefined) {
      conditions.push("kind = ?");
      values.push(filter.kind);
    } else if (!filter.include_evaluations && filter.revision_id === undefined) conditions.push("kind NOT IN ('eval', 'check')");
    if (filter.since_epoch !== undefined) {
      conditions.push("started_epoch >= ?");
      values.push(filter.since_epoch);
    }
    if (filter.revision_id !== undefined) {
      conditions.push("revision_id = ?");
      values.push(filter.revision_id);
    }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const rows = this.statement(`SELECT ${job_columns} FROM jobs ${where} ORDER BY id DESC LIMIT ?`).all(...values, Math.trunc(filter.limit ?? 100));
    return job_row.all(rows);
  }

  // Every job the given jobs descend from that they do not hold themselves, whatever its kind or age: the job whose
  // end started each, and the one that started that, up to a job nothing started. A pruned parent is no longer kept,
  // so a chain ends at the oldest job still kept.
  job_ancestors(jobs: Job[]): Job[] {
    const held = new Set(jobs.map((job) => job.id));
    const wanted = [...new Set(jobs.map((job) => job.parent_job_id).filter((id): id is number => id !== null && !held.has(id)))];
    if (wanted.length === 0) return [];
    const rows = this.statement(`WITH RECURSIVE chain(id) AS (SELECT value FROM json_each(?) UNION SELECT jobs.parent_job_id FROM jobs JOIN chain ON jobs.id = chain.id
      WHERE jobs.parent_job_id IS NOT NULL) SELECT ${job_columns} FROM jobs WHERE id IN (SELECT id FROM chain) ORDER BY id DESC`).all(JSON.stringify(wanted));
    return job_row.all(rows).filter((job) => !held.has(job.id));
  }

  // ── Flake revisions ──────────────────────────────────────────────────────

  revision(id: number): FlakeRevision | null {
    return revision_row.one(this.statement(`SELECT ${revision_columns} FROM flake_revisions WHERE id = ?`).get(id));
  }

  revision_by_commit(flake_id: string, commit: string): FlakeRevision | null {
    return revision_row.one(this.statement(`SELECT ${revision_columns} FROM flake_revisions WHERE flake_id = ? AND "commit" = ?`).get(flake_id, commit));
  }

  // The newest revision still on the flake's branch: the one at the largest position that is not abandoned, or null
  // before the first is placed.
  latest_revision(flake_id: string): FlakeRevision | null {
    return revision_row.one(this.statement(`SELECT ${revision_columns} FROM flake_revisions WHERE flake_id = ? AND abandoned = 0 AND position IS NOT NULL
      ORDER BY position DESC, id DESC LIMIT 1`).get(flake_id));
  }

  // The largest position any of the flake's revisions holds, abandoned or not, or null before the first is placed.
  highest_position(flake_id: string): number | null {
    return position_row.one(this.statement("SELECT MAX(position) AS value FROM flake_revisions WHERE flake_id = ?").get(flake_id))?.value ?? null;
  }

  // The flake's revisions newest first, those placed on the branch by position and then those not placed by when they
  // were seen, each with how many kept jobs work on it.
  revisions(flake_id: string, limit = 50): FlakeRevisionView[] {
    return revision_view_row.all(this.statement(`SELECT ${revision_columns.split(", ").map((column) => `r.${column}`).join(", ")},
      (SELECT COUNT(*) FROM jobs WHERE jobs.revision_id = r.id) AS job_count,
      (SELECT COUNT(*) FROM evaluations e WHERE e.revision_id = r.id AND e.state = 'succeeded') AS evaluations_succeeded,
      (SELECT COUNT(*) FROM evaluations e WHERE e.revision_id = r.id AND e.state = 'failed') AS evaluations_failed,
      (SELECT COUNT(*) FROM evaluations e WHERE e.revision_id = r.id AND e.state = 'running') AS evaluations_running
      FROM flake_revisions r WHERE r.flake_id = ? ORDER BY r.position IS NULL, r.position DESC, r.id DESC LIMIT ?`).all(flake_id, Math.trunc(limit)));
  }

  // Keeps a revision seen, once per flake and commit: a revision seen again only fills in what was not known of it, and
  // keeps who saw it first. Answers the revision as kept.
  upsert_revision(seen: SeenRevision, seen_epoch: number): FlakeRevision {
    this.run(`INSERT INTO flake_revisions (flake_id, "commit", nar_hash, last_modified_epoch, committed_epoch, parent_commit, seen_epoch, seen_by, seen_by_job_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (flake_id, "commit") DO UPDATE SET nar_hash = COALESCE(nar_hash, excluded.nar_hash),
        last_modified_epoch = COALESCE(last_modified_epoch, excluded.last_modified_epoch), committed_epoch = COALESCE(committed_epoch, excluded.committed_epoch),
        parent_commit = COALESCE(parent_commit, excluded.parent_commit)
      WHERE (nar_hash IS NULL AND excluded.nar_hash IS NOT NULL) OR (last_modified_epoch IS NULL AND excluded.last_modified_epoch IS NOT NULL)
        OR (committed_epoch IS NULL AND excluded.committed_epoch IS NOT NULL) OR (parent_commit IS NULL AND excluded.parent_commit IS NOT NULL)`,
    seen.flake_id, seen.commit, seen.nar_hash, seen.last_modified_epoch, seen.committed_epoch, seen.parent_commit, seen_epoch, seen.seen_by, seen.seen_by_job_id);
    return this.revision_by_commit(seen.flake_id, seen.commit)!;
  }

  // Places a revision on its branch, taking it back onto the branch if it was abandoned.
  place_revision(id: number, position: number): void {
    this.run("UPDATE flake_revisions SET position = ?, abandoned = 0 WHERE id = ? AND (position IS NOT ? OR abandoned != 0)", position, id, position);
  }

  // Marks every revision of the flake still on its branch past a position as abandoned, as a force push or a reset took
  // them off it, answering how many.
  abandon_revisions_after(flake_id: string, position: number): number {
    return Number(this.run("UPDATE flake_revisions SET abandoned = 1 WHERE flake_id = ? AND abandoned = 0 AND position > ?", flake_id, position).changes);
  }

  // ── Evaluations per revision ─────────────────────────────────────────────

  // The deployment's evaluation of a revision with an operation, or null when it was never evaluated so.
  revision_evaluation(revision_id: number, deployment_id: string, operation_hash: string): RevisionEvaluation | null {
    return evaluation_row.one(this.statement(`SELECT ${evaluation_columns} FROM evaluations WHERE revision_id = ? AND deployment_id = ? AND operation_hash = ?`)
      .get(revision_id, deployment_id, operation_hash));
  }

  // The deployment's evaluation with an operation that started last, whatever its revision, as a pinned deployment's
  // target is the revision its pin names.
  latest_revision_evaluation(deployment_id: string, operation_hash: string): RevisionEvaluation | null {
    return evaluation_row.one(this.statement(`SELECT ${evaluation_columns} FROM evaluations WHERE deployment_id = ? AND operation_hash = ?
      ORDER BY started_epoch DESC, id DESC LIMIT 1`).get(deployment_id, operation_hash));
  }

  // The evaluation a job ran, or null.
  revision_evaluation_by_job(job_id: number): RevisionEvaluation | null {
    return evaluation_row.one(this.statement(`SELECT ${evaluation_columns} FROM evaluations WHERE job_id = ? ORDER BY id DESC LIMIT 1`).get(job_id));
  }

  // Every deployment's evaluation of a revision, the latest started first.
  evaluations_for_revision(revision_id: number): RevisionEvaluation[] {
    return evaluation_row.all(this.statement(`SELECT ${evaluation_columns} FROM evaluations WHERE revision_id = ? ORDER BY started_epoch DESC, id DESC`).all(revision_id));
  }

  // The deployment's evaluations, the latest started first, each with its revision's commit.
  revision_evaluations(deployment_id: string, limit = 20): RevisionEvaluationView[] {
    return evaluation_view_row.all(this.statement(`SELECT ${evaluation_columns.split(", ").map((column) => `e.${column}`).join(", ")}, r."commit" AS "commit"
      FROM evaluations e JOIN flake_revisions r ON r.id = e.revision_id WHERE e.deployment_id = ? ORDER BY e.started_epoch DESC, e.id DESC LIMIT ?`)
      .all(deployment_id, Math.trunc(limit)));
  }

  // Notes that a job started evaluating a revision; an evaluation that already succeeded keeps its system, as evaluating
  // a locked revision again only finds the same one.
  start_revision_evaluation(key: EvaluationKey, job_id: number, started_epoch: number): void {
    this.run(`INSERT INTO evaluations (revision_id, deployment_id, operation_hash, state, job_id, started_epoch) VALUES (?, ?, ?, 'running', ?, ?)
      ON CONFLICT (revision_id, deployment_id, operation_hash) DO UPDATE SET state = 'running', job_id = excluded.job_id, started_epoch = excluded.started_epoch,
        finished_epoch = NULL, error = NULL
      WHERE state != 'succeeded'`, key.revision_id, key.deployment_id, key.operation_hash, job_id, started_epoch);
  }

  // Keeps how an evaluation of a revision ended. A success names its system; a failure counts towards the retry cap when
  // counted, and never overwrites an earlier success, which a locked revision's evaluation cannot undo.
  finish_revision_evaluation(key: EvaluationKey, ended: EvaluationEnd): void {
    const succeeded = ended.state === "succeeded";
    const counted = !succeeded && ended.counted ? 1 : 0;
    this.run(`INSERT INTO evaluations (revision_id, deployment_id, operation_hash, state, drv_path, out_path, job_id, error, attempts, started_epoch, finished_epoch)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (revision_id, deployment_id, operation_hash) DO UPDATE SET state = excluded.state, drv_path = excluded.drv_path, out_path = excluded.out_path,
        job_id = excluded.job_id, error = excluded.error, attempts = attempts + excluded.attempts, finished_epoch = excluded.finished_epoch
      WHERE excluded.state = 'succeeded' OR state != 'succeeded'`,
    key.revision_id, key.deployment_id, key.operation_hash, ended.state, succeeded ? ended.drv_path ?? null : null, succeeded ? ended.out_path ?? null : null,
    ended.job_id, succeeded ? null : ended.error ?? null, counted, ended.started_epoch, ended.finished_epoch);
  }

  // Forgets the running evaluation a job made, as when a newer revision superseded it, so it counts as never tried.
  forget_running_evaluation(job_id: number): void {
    this.run("DELETE FROM evaluations WHERE job_id = ? AND state = 'running'", job_id);
  }

  // ── Systems built per store path ─────────────────────────────────────────

  system_build(out_path: string, builder_host: string): SystemBuild | null {
    return system_build_row.one(this.statement(`SELECT ${system_build_columns} FROM system_builds WHERE out_path = ? AND builder_host = ?`).get(out_path, builder_host));
  }

  // Every host's build of a store path, the latest started first.
  system_builds(out_path: string): SystemBuild[] {
    return system_build_row.all(this.statement(`SELECT ${system_build_columns} FROM system_builds WHERE out_path = ? ORDER BY started_epoch DESC, builder_host`).all(out_path));
  }

  // The builds a job runs or ran.
  system_builds_of_job(job_id: number): SystemBuild[] {
    return system_build_row.all(this.statement(`SELECT ${system_build_columns} FROM system_builds WHERE job_id = ? ORDER BY out_path`).all(job_id));
  }

  // Notes that a job started building a store path on a host; a build that already succeeded there stays succeeded, as
  // building it again only finds it built.
  start_system_build(out_path: string, builder_host: string, drv_path: string | null, job_id: number, started_epoch: number): void {
    this.run(`INSERT INTO system_builds (out_path, builder_host, drv_path, state, job_id, started_epoch) VALUES (?, ?, ?, 'running', ?, ?)
      ON CONFLICT (out_path, builder_host) DO UPDATE SET state = 'running', job_id = excluded.job_id, started_epoch = excluded.started_epoch,
        finished_epoch = NULL, error = NULL, drv_path = COALESCE(excluded.drv_path, drv_path)
      WHERE state != 'succeeded'`, out_path, builder_host, drv_path, job_id, started_epoch);
  }

  // Keeps how a build of a store path on a host ended. A failure counts towards the retry back-off and never overwrites a
  // success; a success clears the count. `learnt` keeps a success found rather than built, such as a check finding the path
  // in the host's store, which leaves a row that already says succeeded as it is.
  finish_system_build(
    out_path: string, builder_host: string, ended: { state: Exclude<SystemBuildState, "running">; job_id: number | null; error?: string | null; drv_path?: string | null; started_epoch: number; finished_epoch: number; learnt?: boolean },
  ): void {
    const failed = ended.state === "failed" ? 1 : 0;
    const guard = ended.learnt ? "state != 'succeeded'" : "excluded.state = 'succeeded' OR state != 'succeeded'";
    this.run(`INSERT INTO system_builds (out_path, builder_host, drv_path, state, job_id, error, attempts, started_epoch, finished_epoch) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (out_path, builder_host) DO UPDATE SET state = excluded.state, job_id = excluded.job_id, error = excluded.error,
        attempts = CASE WHEN excluded.state = 'succeeded' THEN 0 ELSE attempts + excluded.attempts END, drv_path = COALESCE(excluded.drv_path, drv_path),
        started_epoch = excluded.started_epoch, finished_epoch = excluded.finished_epoch
      WHERE ${guard}`,
    out_path, builder_host, ended.drv_path ?? null, ended.state, ended.job_id, failed ? ended.error ?? null : null, failed, ended.started_epoch, ended.finished_epoch);
  }

  // Ends every build a job still runs, as when the job ended without reporting the path, or was stopped.
  end_system_builds_of_job(job_id: number, state: Exclude<SystemBuildState, "running">, error: string | null, finished_epoch: number): void {
    const failed = state === "failed" ? 1 : 0;
    this.run(`UPDATE system_builds SET state = ?, error = ?, attempts = attempts + ?, finished_epoch = ? WHERE job_id = ? AND state = 'running'`,
      state, failed ? error : null, failed, finished_epoch, job_id);
  }

  // Forgets that a host built a store path, as when its store no longer holds it; a running or failed build is kept.
  forget_succeeded_system_build(out_path: string, builder_host: string): void {
    this.run("DELETE FROM system_builds WHERE out_path = ? AND builder_host = ? AND state = 'succeeded'", out_path, builder_host);
  }

  // Forgets a running build a job made, as when a newer revision superseded the job, so it counts as never tried.
  forget_running_system_builds(job_id: number): void {
    this.run("DELETE FROM system_builds WHERE job_id = ? AND state = 'running'", job_id);
  }

  // ── Cache entries ────────────────────────────────────────────────────────

  cache_entry(cache_id: string, out_path: string): CacheEntry | null {
    return cache_entry_row.one(this.statement(`SELECT ${cache_entry_columns} FROM cache_entries WHERE cache_id = ? AND out_path = ?`).get(cache_id, out_path));
  }

  // The cache's entries, the latest checked first.
  cache_entries(cache_id: string, limit = 200): CacheEntry[] {
    return cache_entry_row.all(this.statement(`SELECT ${cache_entry_columns} FROM cache_entries WHERE cache_id = ? ORDER BY checked_epoch DESC, out_path LIMIT ?`)
      .all(cache_id, Math.trunc(limit)));
  }

  // The entries a job learnt or is pushing.
  cache_entries_of_job(job_id: number): CacheEntry[] {
    return cache_entry_row.all(this.statement(`SELECT ${cache_entry_columns} FROM cache_entries WHERE job_id = ? ORDER BY out_path`).all(job_id));
  }

  // Keeps what a check, build or push learnt of a store path in the cache. A present entry clears the failed pushes; a
  // failed push counts one more.
  set_cache_entry(cache_id: string, out_path: string, state: CacheEntryState, job_id: number | null, checked_epoch: number, error: string | null = null): void {
    const failed = state === "failed" ? 1 : 0;
    this.run(`INSERT INTO cache_entries (cache_id, out_path, state, job_id, error, attempts, checked_epoch) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (cache_id, out_path) DO UPDATE SET state = excluded.state, job_id = excluded.job_id, error = excluded.error,
        attempts = CASE WHEN excluded.state = 'present' THEN 0 ELSE attempts + excluded.attempts END, checked_epoch = excluded.checked_epoch`,
    cache_id, out_path, state, job_id, failed ? error : null, failed, checked_epoch);
  }

  // Marks every entry of the cache as unknown, as after its garbage collection, answering how many.
  forget_cache_entries(cache_id: string, checked_epoch: number): number {
    return Number(this.run("UPDATE cache_entries SET state = 'unknown', checked_epoch = ? WHERE cache_id = ? AND state IN ('present', 'absent')", checked_epoch, cache_id).changes);
  }

  // The revisions whose evaluations name each of these store paths, newest first, with the deployment evaluated.
  revisions_naming(out_paths: string[]): Map<string, { id: number; commit: string; deployment_id: string }[]> {
    const named = new Map<string, { id: number; commit: string; deployment_id: string }[]>();
    if (out_paths.length === 0) return named;
    const rows = served_revision_row.all(this.statement(`SELECT e.out_path AS out_path, r.id AS id, r."commit" AS "commit", e.deployment_id AS deployment_id
      FROM evaluations e JOIN flake_revisions r ON r.id = e.revision_id WHERE e.state = 'succeeded' AND e.out_path IN (SELECT value FROM json_each(?))
      ORDER BY r.position IS NULL, r.position DESC, r.id DESC`).all(JSON.stringify(out_paths)));
    for (const row of rows) named.set(row.out_path, [...(named.get(row.out_path) ?? []), { id: row.id, commit: row.commit, deployment_id: row.deployment_id }]);
    return named;
  }

  // ── Host deployments ─────────────────────────────────────────────────────

  host_deployment(id: number): HostDeployment | null {
    return host_deployment_row.one(this.statement(`SELECT ${host_deployment_columns} FROM host_deployments WHERE id = ?`).get(id));
  }

  // Every host deployment recorded for a revision, the latest first.
  host_deployments_for_revision(revision_id: number): HostDeployment[] {
    return host_deployment_row.all(this.statement(`SELECT ${host_deployment_columns} FROM host_deployments WHERE revision_id = ? ORDER BY id DESC`).all(revision_id));
  }

  // The deployment's host deployments, the latest first, each with its revision's commit and position.
  host_deployments(deployment_id: string, limit = 20): HostDeploymentView[] {
    return host_deployment_view_row.all(this.statement(`SELECT ${host_deployment_columns.split(", ").map((column) => `h.${column}`).join(", ")},
      r."commit" AS "commit", r.position AS position
      FROM host_deployments h LEFT JOIN flake_revisions r ON r.id = h.revision_id WHERE h.deployment_id = ? ORDER BY h.id DESC LIMIT ?`)
      .all(deployment_id, Math.trunc(limit)));
  }

  // The switch the deployment waits to run, or null.
  waiting_host_deployment(deployment_id: string): HostDeployment | null {
    return host_deployment_row.one(this.statement(`SELECT ${host_deployment_columns} FROM host_deployments WHERE deployment_id = ? AND state = 'waiting'
      ORDER BY id DESC LIMIT 1`).get(deployment_id));
  }

  // The deployment's switches whose job may still be running: switching or activated.
  running_host_deployments(deployment_id: string): HostDeployment[] {
    return host_deployment_row.all(this.statement(`SELECT ${host_deployment_columns} FROM host_deployments WHERE deployment_id = ?
      AND state IN ('switching', 'activated') ORDER BY id`).all(deployment_id));
  }

  // The automatic switches of the deployment to a system that ended other than superseded or running, kept after the row
  // with id `after_id`, the latest first: the attempts the switch absence counts (deployment/switch_retries.ts).
  automatic_switch_attempts(deployment_id: string, out_path: string, after_id: number): HostDeployment[] {
    return host_deployment_row.all(this.statement(`SELECT ${host_deployment_columns} FROM host_deployments WHERE deployment_id = ? AND out_path = ?
      AND trigger = 'automatic' AND id > ? AND state IN ('confirmed', 'rolled_back', 'failed') ORDER BY id DESC`).all(deployment_id, out_path, after_id));
  }

  // The id of the deployment's last switch that a person or a fleet run started, or 0 when none is kept.
  last_asked_switch_id(deployment_id: string): number {
    const row = this.statement(`SELECT MAX(id) AS id FROM host_deployments WHERE deployment_id = ? AND trigger NOT IN ('automatic', 'agent pull')
      AND state != 'waiting'`).get(deployment_id) as { id: number | null } | undefined;
    return row?.id ?? 0;
  }

  // The id of the deployment's last host deployment, or 0 when none is kept.
  last_host_deployment_id(deployment_id: string): number {
    const row = this.statement("SELECT MAX(id) AS id FROM host_deployments WHERE deployment_id = ?").get(deployment_id) as { id: number | null } | undefined;
    return row?.id ?? 0;
  }

  // Keeps a host deployment, answering its id.
  add_host_deployment(row: Omit<HostDeployment, "id">): number {
    return Number(this.run(`INSERT INTO host_deployments (deployment_id, revision_id, out_path, kind, trigger, state, job_id, reason, started_epoch, available_epoch,
      activated_epoch, finished_epoch) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    row.deployment_id, row.revision_id, row.out_path, row.kind, row.trigger, row.state, row.job_id, row.reason, row.started_epoch, row.available_epoch,
    row.activated_epoch, row.finished_epoch).lastInsertRowid);
  }

  // Changes what a host deployment says of itself.
  update_host_deployment(id: number, fields: Partial<Omit<HostDeployment, "id" | "deployment_id">>): void {
    const keys = Object.keys(fields) as (keyof typeof fields)[];
    if (keys.length === 0) return;
    this.run(`UPDATE host_deployments SET ${keys.map((key) => `${key} = ?`).join(", ")} WHERE id = ?`, ...keys.map((key) => fields[key] ?? null), id);
  }

  // Forgets the switch the deployment waited to run, as once nothing is absent.
  forget_waiting_host_deployment(deployment_id: string): void {
    this.run("DELETE FROM host_deployments WHERE deployment_id = ? AND state = 'waiting'", deployment_id);
  }

  // The revisions whose successful evaluation for the deployment names the system, newest on the branch first and those
  // still on it before those abandoned: the revision a host running the system is at comes first.
  revisions_running(deployment_id: string, out_path: string): FlakeRevision[] {
    return revision_row.all(this.statement(`SELECT ${revision_columns.split(", ").map((column) => `r.${column}`).join(", ")}
      FROM flake_revisions r WHERE r.id IN (SELECT revision_id FROM evaluations WHERE deployment_id = ? AND out_path = ? AND state = 'succeeded')
      ORDER BY r.abandoned, r.position IS NULL, r.position DESC, r.id DESC`).all(deployment_id, out_path));
  }

  // The system a revision's successful evaluation for the deployment names, whatever its operation, or null.
  revision_system(revision_id: number, deployment_id: string): string | null {
    return value_row.one(this.statement(`SELECT out_path AS value FROM evaluations WHERE revision_id = ? AND deployment_id = ? AND state = 'succeeded'
      AND out_path IS NOT NULL ORDER BY finished_epoch DESC, id DESC LIMIT 1`).get(revision_id, deployment_id))?.value ?? null;
  }

  // ── Provisioned agents ───────────────────────────────────────────────────

  provisioned_agents(): ProvisionedAgent[] {
    return provisioned_agent_row.all(this.statement("SELECT host, public_line, job_id, added_epoch FROM provisioned_agents ORDER BY host").all());
  }

  // Keeps a host's new agent key, replacing the key of an earlier install of the same host.
  save_provisioned_agent(agent: ProvisionedAgent): void {
    this.run(`INSERT INTO provisioned_agents (host, public_line, job_id, added_epoch) VALUES (?, ?, ?, ?)
      ON CONFLICT (host) DO UPDATE SET public_line = excluded.public_line, job_id = excluded.job_id, added_epoch = excluded.added_epoch`, agent.host, agent.public_line, agent.job_id, agent.added_epoch);
  }

  forget_provisioned_agent(host: string): boolean {
    return this.run("DELETE FROM provisioned_agents WHERE host = ?", host).changes > 0;
  }

  // ── Builds ───────────────────────────────────────────────────────────────

  add_build(build: Omit<BuildRecord, "id">): number {
    const result = this.run(`INSERT INTO builds (job_id, owner_id, target, agent, store_path, succeeded, started_epoch, finished_epoch, products)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`, build.job_id, build.owner_id, build.target, build.agent, build.store_path, build.succeeded ? 1 : 0,
      build.started_epoch, build.finished_epoch, JSON.stringify(build.products));
    return Number(result.lastInsertRowid);
  }

  build(build_id: number): BuildRecord | null {
    const row = this.statement("SELECT * FROM builds WHERE id = ?").get(build_id);
    return build_row.one(row);
  }

  // The builds newest first, of one deployment or cache and one target when named.
  builds(filter: BuildFilter = {}): BuildRecord[] {
    const conditions: string[] = [];
    const values: string[] = [];
    if (filter.owner_id !== undefined) {
      conditions.push("owner_id = ?");
      values.push(filter.owner_id);
    }
    if (filter.target !== undefined) {
      conditions.push("target = ?");
      values.push(filter.target);
    }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const rows = this.statement(`SELECT * FROM builds ${where} ORDER BY id DESC LIMIT ?`).all(...values, Math.trunc(filter.limit ?? 100));
    return build_row.all(rows);
  }

  // Every deployment or cache with a build, and the targets each built.
  build_targets(): { owner_id: string; target: string }[] {
    return owner_target_row.all(this.statement("SELECT DISTINCT owner_id, target FROM builds ORDER BY owner_id, target").all());
  }

  // ── Fleet runs ───────────────────────────────────────────────────────────

  // Keeps a new fleet run, answering with its id; the run is stored whole as JSON beside its state.
  create_fleet_run(state: string, run: unknown): number {
    return this.transaction(() => {
      const result = this.run("INSERT INTO fleet_runs (state, run) VALUES (?, '{}')", state);
      const id = Number(result.lastInsertRowid);
      this.save_fleet_run(id, state, { ...(run as object), id });
      return id;
    });
  }

  // A fleet run advanced with nothing new is left as it is.
  save_fleet_run(id: number, state: string, run: unknown): void {
    this.run("UPDATE fleet_runs SET state = ?, run = ? WHERE id = ? AND (state != ? OR run != ?)", state, JSON.stringify(run), id, state, JSON.stringify(run));
  }

  fleet_run<Shape>(id: number): Shape | null {
    return stored_document<Shape>(value_row.one(this.statement("SELECT run AS value FROM fleet_runs WHERE id = ?").get(id))?.value);
  }

  // How many kept fleet runs are in each state.
  fleet_run_totals(): { state: string; count: number }[] {
    return state_count_row.all(this.statement("SELECT state, COUNT(*) AS count FROM fleet_runs GROUP BY state ORDER BY state").all());
  }

  // The newest fleet runs first, or only those in one state.
  fleet_runs<Shape>(options: { state?: string; limit?: number } = {}): Shape[] {
    const where = options.state === undefined ? "" : "WHERE state = ?";
    const values = options.state === undefined ? [] : [options.state];
    const rows = value_row.all(this.statement(`SELECT run AS value FROM fleet_runs ${where} ORDER BY id DESC LIMIT ?`).all(...values, Math.trunc(options.limit ?? 50)));
    // A run whose document cannot be read is left out of the list.
    return rows.flatMap((row) => stored_document<Shape>(row.value) ?? []);
  }

  // ── Samples ──────────────────────────────────────────────────────────────

  // Keeps one reading, once per time, dropping that owner's readings of it older than the retention. A reading taken on
  // every probe is also added to its hour's total, which long periods are charted from.
  add_sample(owner_id: string, metric: Metric, epoch: number, value: number): void {
    this.transaction(() => {
      const added = this.statement("INSERT OR IGNORE INTO samples (owner_id, metric, epoch, value) VALUES (?, ?, ?, ?)").run(owner_id, metric, epoch, value);
      const oldest = epoch - sample_retention_in_seconds;
      this.statement("DELETE FROM samples WHERE owner_id = ? AND metric = ? AND epoch < ?").run(owner_id, metric, oldest);
      if (event_metrics.includes(metric) || Number(added.changes) === 0) return;
      this.statement(`INSERT INTO sample_hours (owner_id, metric, hour, total, count) VALUES (?, ?, ?, ?, 1)
        ON CONFLICT (owner_id, metric, hour) DO UPDATE SET total = total + excluded.total, count = count + 1`).run(owner_id, metric, epoch - (epoch % 3600), value);
      this.statement("DELETE FROM sample_hours WHERE owner_id = ? AND metric = ? AND hour < ?").run(owner_id, metric, oldest - (oldest % 3600));
    });
  }

  // The readings oldest first.
  samples(filter: SampleFilter): Sample[] {
    const bucket = Math.max(1, Math.trunc(filter.bucket_seconds ?? 1));
    const events = filter.metrics.filter((metric) => event_metrics.includes(metric));
    const probed = filter.metrics.filter((metric) => !event_metrics.includes(metric));
    const parts: string[] = [];
    const values: (string | number)[] = [];
    // The conditions on a table's metric, time and owner, with their values added in order.
    const where = (metrics: Metric[], time: string, since: number) => {
      values.push(...metrics, since);
      if (filter.owner_id !== undefined) values.push(filter.owner_id);
      return `WHERE metric IN (${metrics.map(() => "?").join(", ")}) AND ${time} >= ?${filter.owner_id === undefined ? "" : " AND owner_id = ?"}`;
    };
    if (events.length > 0) parts.push(`SELECT owner_id, metric, epoch, value FROM samples ${where(events, "epoch", filter.since_epoch)}`);
    if (probed.length > 0 && bucket === 1) {
      parts.push(`SELECT owner_id, metric, epoch, value FROM samples ${where(probed, "epoch", filter.since_epoch)}`);
    } else if (probed.length > 0 && bucket % 3600 === 0) {
      // Whole hours are averaged from each hour's total, rather than from every reading.
      const span = `hour - hour % ${bucket}`;
      parts.push(`SELECT owner_id, metric, ${span} AS epoch, SUM(total) / SUM(count) AS value FROM sample_hours
        ${where(probed, "hour", filter.since_epoch - (filter.since_epoch % 3600))} GROUP BY owner_id, metric, ${span}`);
    } else if (probed.length > 0) {
      const span = `epoch - epoch % ${bucket}`;
      parts.push(`SELECT owner_id, metric, ${span} AS epoch, AVG(value) AS value FROM samples ${where(probed, "epoch", filter.since_epoch)} GROUP BY owner_id, metric, ${span}`);
    }
    if (parts.length === 0) return [];
    const limit = filter.limit === undefined ? -1 : Math.trunc(filter.limit);
    const rows = sample_row.all(this.statement(`${parts.join(" UNION ALL ")} ORDER BY epoch DESC LIMIT ?`).all(...values, limit));
    return rows.reverse();
  }

  // ── Pruning ──────────────────────────────────────────────────────────────

  // Every JSON document that may name a job by id: each owner's state and readings, each cache's readings and every fleet
  // run, and the install behind each provisioned agent key.
  referencing_documents(): unknown[] {
    const texts = [
      ...this.statement("SELECT evaluation AS value FROM deployment_state UNION ALL SELECT reading FROM deployment_state").all(),
      ...this.statement("SELECT reading AS value FROM cache_state UNION ALL SELECT reading FROM cache_server_state").all(),
      ...this.statement("SELECT run AS value FROM fleet_runs").all(),
    ].map((row) => value_row.one(row)?.value ?? null);
    const provisioned = this.provisioned_agents().map((agent) => ({ job_id: agent.job_id }));
    // A document that cannot be read names no job, so the jobs it named may be pruned.
    return [...texts.flatMap((source) => (source === null ? [] : [parse_json(source)].filter((parsed) => parsed !== undefined))), ...provisioned];
  }

  // Deletes finished fleet runs older than the limit beyond the newest kept, answering how many went.
  prune_fleet_runs(limits: PruneLimits): number {
    return Number(this.run(`DELETE FROM fleet_runs WHERE state != 'running' AND COALESCE(json_extract(run, '$.finished_epoch'), 0) < ?
      AND id NOT IN (SELECT id FROM fleet_runs ORDER BY id DESC LIMIT ?)`, limits.before_epoch, limits.kept_fleet_runs).changes);
  }

  // Deletes builds older than the limit beyond the newest kept of each owner's target, answering how many went.
  prune_builds(limits: PruneLimits): number {
    return Number(this.run(`DELETE FROM builds WHERE finished_epoch < ? AND id NOT IN (SELECT id FROM (SELECT id,
      ROW_NUMBER() OVER (PARTITION BY owner_id, target ORDER BY id DESC) AS position FROM builds) WHERE position <= ?)`,
    limits.before_epoch, limits.kept_per_kind).changes);
  }

  // Deletes finished jobs older than the limit beyond the newest kept of each owner's kind, leaving every job a build or
  // one of the kept ids names, answering how many went.
  prune_jobs(limits: PruneLimits, kept_ids: Iterable<number>): number {
    // With no lasting kinds the condition is left out, as `NOT IN (NULL)` is never true and would keep every job.
    const lasting = limits.lasting_kinds.length === 0 ? "" : `AND kind NOT IN (${limits.lasting_kinds.map(() => "?").join(", ")})`;
    const pruned = Number(this.run(`DELETE FROM jobs WHERE state != 'running' AND COALESCE(finished_epoch, started_epoch) < ?
      ${lasting}
      AND id NOT IN (SELECT id FROM (SELECT id, ROW_NUMBER() OVER (PARTITION BY deployment_id, kind ORDER BY id DESC) AS position FROM jobs) WHERE position <= ?)
      AND id NOT IN (SELECT job_id FROM builds)
      AND id NOT IN (SELECT value FROM json_each(?))`,
    limits.before_epoch, ...limits.lasting_kinds, limits.kept_per_kind, JSON.stringify([...kept_ids])).changes);
    if (pruned > 0) {
      this.statement("DELETE FROM job_output WHERE job_id NOT IN (SELECT id FROM jobs)").run();
      // A job whose parent went names no parent rather than one that is gone, and a revision whose finder went names none.
      this.statement("UPDATE jobs SET parent_job_id = NULL WHERE parent_job_id IS NOT NULL AND parent_job_id NOT IN (SELECT id FROM jobs)").run();
      this.statement("UPDATE flake_revisions SET seen_by_job_id = NULL WHERE seen_by_job_id IS NOT NULL AND seen_by_job_id NOT IN (SELECT id FROM jobs)").run();
      this.statement("UPDATE evaluations SET job_id = NULL WHERE job_id IS NOT NULL AND job_id NOT IN (SELECT id FROM jobs)").run();
      this.statement("UPDATE system_builds SET job_id = NULL WHERE job_id IS NOT NULL AND job_id NOT IN (SELECT id FROM jobs)").run();
      this.statement("UPDATE cache_entries SET job_id = NULL WHERE job_id IS NOT NULL AND job_id NOT IN (SELECT id FROM jobs)").run();
      this.statement("UPDATE host_deployments SET job_id = NULL WHERE job_id IS NOT NULL AND job_id NOT IN (SELECT id FROM jobs)").run();
    }
    return pruned;
  }

  // Deletes the abandoned revisions seen before the limit that no kept job works on, answering how many went; every
  // revision still on its branch is kept, as each is one small row. A job naming a revision that is gone names none.
  prune_revisions(limits: PruneLimits): number {
    const pruned = Number(this.run(`DELETE FROM flake_revisions WHERE abandoned = 1 AND seen_epoch < ?
      AND id NOT IN (SELECT revision_id FROM jobs WHERE revision_id IS NOT NULL)`, limits.before_epoch).changes);
    this.statement("UPDATE jobs SET revision_id = NULL WHERE revision_id IS NOT NULL AND revision_id NOT IN (SELECT id FROM flake_revisions)").run();
    this.statement(`UPDATE jobs SET superseded_by_revision_id = NULL WHERE superseded_by_revision_id IS NOT NULL
      AND superseded_by_revision_id NOT IN (SELECT id FROM flake_revisions)`).run();
    this.statement("UPDATE host_deployments SET revision_id = NULL WHERE revision_id IS NOT NULL AND revision_id NOT IN (SELECT id FROM flake_revisions)").run();
    // A revision's evaluations go with it.
    this.statement("DELETE FROM evaluations WHERE revision_id NOT IN (SELECT id FROM flake_revisions)").run();
    return pruned;
  }

  // Deletes the builds of systems and the cache entries learnt before the limit whose store path no kept evaluation names
  // any more, answering how many went: a path still some revision's system stays known, as forgetting it would build or
  // push it again. Rows of a build or push still running are kept.
  prune_store_paths(limits: PruneLimits): number {
    const builds = Number(this.run(`DELETE FROM system_builds WHERE state != 'running' AND COALESCE(finished_epoch, started_epoch) < ?
      AND out_path NOT IN (SELECT out_path FROM evaluations WHERE out_path IS NOT NULL)`, limits.before_epoch).changes);
    const entries = Number(this.run(`DELETE FROM cache_entries WHERE state != 'pushing' AND checked_epoch < ?
      AND out_path NOT IN (SELECT out_path FROM evaluations WHERE out_path IS NOT NULL)`, limits.before_epoch).changes);
    return builds + entries;
  }

  // Deletes the finished host deployments older than the limit beyond the newest kept of each deployment, answering how
  // many went; a waiting or running one is kept.
  prune_host_deployments(limits: PruneLimits): number {
    return Number(this.run(`DELETE FROM host_deployments WHERE state NOT IN ('waiting', 'switching', 'activated') AND COALESCE(finished_epoch, started_epoch) < ?
      AND id NOT IN (SELECT id FROM (SELECT id, ROW_NUMBER() OVER (PARTITION BY deployment_id ORDER BY id DESC) AS position FROM host_deployments) WHERE position <= ?)`,
    limits.before_epoch, limits.kept_per_kind).changes);
  }

  // Deletes events older than the limit beyond the newest kept of each owner, answering how many went.
  prune_events(limits: PruneLimits): number {
    return Number(this.run(`DELETE FROM events WHERE epoch < ? AND id NOT IN (SELECT id FROM (SELECT id,
      ROW_NUMBER() OVER (PARTITION BY deployment_id ORDER BY id DESC) AS position FROM events) WHERE position <= ?)`,
    limits.before_epoch, limits.kept_events_per_owner).changes);
  }

  // Deletes every metric sample and hourly total, answering how many samples went.
  clear_samples(): number {
    this.statement("DELETE FROM sample_hours").run();
    return Number(this.statement("DELETE FROM samples").run().changes);
  }

  // Runs the work in one transaction, so a pruning pass is written at once or not at all; work started inside a
  // transaction joins it.
  transaction<Answer>(work: () => Answer): Answer {
    if (this.database.isTransaction) return work();
    this.database.exec("BEGIN");
    try {
      const answer = work();
      this.database.exec("COMMIT");
      return answer;
    } catch (error) {
      this.database.exec("ROLLBACK");
      throw error;
    }
  }

  // ── Events ───────────────────────────────────────────────────────────────

  add_event(deployment_id: string, epoch: number, level: EventLevel, message: string): void {
    this.run("INSERT INTO events (deployment_id, epoch, level, message) VALUES (?, ?, ?, ?)", deployment_id, epoch, level, message);
  }

  events(deployment_id: string, limit = 100): EventRow[] {
    return event_row.all(this.statement("SELECT id, deployment_id, epoch, level, message FROM events WHERE deployment_id = ? ORDER BY id DESC LIMIT ?")
      .all(deployment_id, Math.trunc(limit)));
  }
}

// ── Helpers ──────────────────────────────────────────────────────────────────

// Leaves out when a reading was taken, which changes on every probe, to tell whether anything else did.
function without_check_times(key: string, value: unknown): unknown {
  return key === "checked_epoch" ? undefined : value;
}

// Output past the limit with its middle cut at whole lines: the beginning up to an earlier cut or the head length, the cut
// line, and the end.
export function cut_output(output: string, { head_length, tail_length }: OutputLimits = job_output_limits): string {
  const earlier_cut = output.indexOf(output_cut_line);
  const cut_before = earlier_cut !== -1 && earlier_cut <= head_length;
  let head = cut_before ? output.slice(0, earlier_cut) : output.slice(0, head_length);
  if (!cut_before && head.includes("\n")) head = head.slice(0, head.lastIndexOf("\n") + 1);
  const rest = cut_before ? output.slice(earlier_cut + output_cut_line.length) : output.slice(head.length);
  let tail = rest.slice(-tail_length);
  if (tail.length < rest.length && tail.includes("\n")) tail = tail.slice(tail.indexOf("\n") + 1);
  const ended_head = head === "" || head.endsWith("\n") ? head : `${head}\n`;
  return `${ended_head}${output_cut_line}${tail}`;
}
