import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { describe, expect, it } from "vitest";

import { switch_verdict } from "../src/server/nixos/switch.ts";
import { collect_job_ids, kept_events_per_owner, kept_fleet_runs, kept_per_kind, prune_history } from "../src/server/retention.ts";
import { cut_output, output_cut_line, Store, type JobKind, type OutputLimits } from "../src/server/store.ts";
import { switch_mark } from "../src/shared/operations.ts";
import { defined } from "./helpers/defined.ts";

const day = 86400;
const now = 1_800_000_000;

// A finished job of an owner, started and finished at the given time.
function finished_job(store: Store, owner: string, kind: JobKind, epoch: number, state: "succeeded" | "failed" | "running" = "succeeded"): number {
  const id = store.create_job({ deployment_id: owner, kind, command: "{}", agent: null, run_id: null, trigger: "manual", started_epoch: epoch });
  if (state !== "running") store.finish_job(id, state, 0, null, epoch);
  return id;
}

// ── Output ───────────────────────────────────────────────────────────────────

describe("writes of several statements", () => {
  it("leave no fleet run behind when storing its document fails", () => {
    const store = new Store(":memory:");
    expect(() => store.create_fleet_run("running", { big: 1n })).toThrow(/BigInt/);
    expect(store.fleet_run_totals()).toEqual([]);
    expect(store.create_fleet_run("running", { a: 1 })).toBeGreaterThan(0);
  });

  it("join the transaction they are called inside", () => {
    const store = new Store(":memory:");
    expect(() => store.transaction(() => {
      store.create_fleet_run("running", { a: 1 });
      throw new Error("stop");
    })).toThrow("stop");
    expect(store.fleet_run_totals()).toEqual([]);
  });
});

describe("a job's output", () => {
  // The limits scaled down a thousandfold, which cuts the same way without building megabytes of output.
  const limits: OutputLimits = { max_length: 16_000, head_length: 2_000, tail_length: 8_000 };

  it("keeps its beginning and end once it passes the limit, cut at whole lines, with the run's offset left alone", () => {
    const store = new Store(":memory:", limits);
    const id = finished_job(store, "web", "switch", now, "running");
    const line = `${"x".repeat(99)}\n`;
    store.append_output(id, `first line\n${line.repeat(limits.head_length / 100 + 10)}`, 10);
    for (let round = 0; round < 3; round++) store.append_output(id, line.repeat(limits.max_length / 100 / 2), 20 + round);
    store.append_output(id, `${switch_mark} activated\n${switch_mark} outcome rolled-back Health checks failed\n`, 99);

    const job = store.job(id)!;
    expect(job.output.length).toBeLessThanOrEqual(limits.max_length);
    expect(job.output.startsWith("first line\n")).toBe(true);
    expect(job.output.split(output_cut_line)).toHaveLength(2);
    expect(job.output.split("\n").every((text) => text === "" || text === output_cut_line.trim() || text.length === 99 || text.startsWith(switch_mark) || text === "first line")).toBe(true);
    expect(job.output_offset).toBe(99);
    expect(switch_verdict(job.output, null).outcome).toEqual({ kind: "rolled-back", reason: "Health checks failed" });
  });

  it("is cut to the head and the tail even when it has no line breaks at all", () => {
    const cut = cut_output("a".repeat(limits.head_length + limits.tail_length + 100), limits);
    expect(cut).toBe(`${"a".repeat(limits.head_length)}\n${output_cut_line}${"a".repeat(limits.tail_length)}`);
    expect(cut_output(`${cut}${"b".repeat(100)}`, limits).split(output_cut_line)[0]).toBe(`${"a".repeat(limits.head_length)}\n`);
  });
  it("is kept in the pieces it came in, read on from where a page left off until a cut moves it", () => {
    const store = new Store(":memory:", limits);
    const id = finished_job(store, "web", "build", now, "running");
    store.append_output(id, "one\n");
    store.append_output(id, "", 5);
    store.append_output(id, "two\nthr");
    store.append_output(id, "ee\n");

    expect(store.job(id)).toMatchObject({ output: "one\ntwo\nthree\n", output_length: 14, output_cuts: 0, output_offset: 5 });
    expect(store.job_from(id, 6, 0)).toMatchObject({ output: "o\nthree\n", output_from: 6 });
    expect(store.job_from(id, 14, 0)).toMatchObject({ output: "", output_from: 14 });
    expect(store.job_from(id, 15, 0)).toMatchObject({ output: "one\ntwo\nthree\n", output_from: 0 });
    expect(store.output_tail(id, 3)).toBe("ee\n");
    expect(store.sql.prepare("SELECT COUNT(*) AS pieces FROM job_output WHERE job_id = ?").get(id)).toEqual({ pieces: 3 });

    store.append_output(id, "x".repeat(limits.max_length));
    const cut = store.job(id)!;
    expect(cut.output_cuts).toBe(1);
    expect(cut.output_length).toBe(cut.output.length);
    expect(store.job_from(id, 6, 0)).toMatchObject({ output_from: 0, output: cut.output });
  });
});

// ── Pruning ──────────────────────────────────────────────────────────────────

describe("pruning the history", () => {
  const retention = 180 * day;
  const old = now - 200 * day;

  it("deletes finished jobs past the retention beyond each owner's newest of a kind, keeping running and recent ones", () => {
    const store = new Store(":memory:");
    const old_evaluations = Array.from({ length: kept_per_kind + 5 }, () => finished_job(store, "web", "eval", old));
    const running = finished_job(store, "web", "switch", old, "running");
    const old_build = finished_job(store, "web", "build", old);
    const recent = finished_job(store, "web", "eval", now - day);
    const install = finished_job(store, "new-host", "install", old);
    const oldest = defined(old_evaluations[0]);
    for (const id of [oldest, recent]) store.append_output(id, "said something\n");

    const counts = prune_history(store, retention, now);

    // The newest evaluations are kept whatever their age, as the recent one is one of them.
    expect(counts.jobs).toBe(6);
    expect(store.job(oldest)).toBeNull();
    expect(store.job(old_evaluations.at(-1)!)).not.toBeNull();
    for (const kept of [running, old_build, recent, install]) expect(store.job(kept)).not.toBeNull();
    // A deleted job's output goes with it.
    expect(store.sql.prepare("SELECT job_id FROM job_output").all()).toEqual([{ job_id: recent }]);
  });

  it("keeps every job a state, a reading, a fleet run, a build or an agent key names", () => {
    const store = new Store(":memory:");
    const ids = Array.from({ length: kept_per_kind + 8 }, () => finished_job(store, "web", "switch", old));
    store.save_evaluation("web", { switch_wait: { job_id: ids[0], step_job_id: ids[1] }, held_build: ids[2], last_diff: { job_id: ids[3] } });
    store.save_cache_reading("cache", { build_all: { job_id: ids[4] } });
    const fleet_run = store.create_fleet_run("running", { hosts: [{ job_id: ids[5] }], stopped_jobs: [ids[6]] });
    store.add_build({ job_id: defined(ids[7]), owner_id: "web", target: "web", agent: null, store_path: null, succeeded: true, started_epoch: now - day, finished_epoch: now - day, products: [] });

    prune_history(store, retention, now);

    for (const kept of ids.slice(0, 8)) expect(store.job(kept)).not.toBeNull();
    expect(store.fleet_run(fleet_run)).not.toBeNull();
    expect(store.jobs({ deployment_id: "web", limit: 1000 })).toHaveLength(8 + kept_per_kind);
  });

  it("deletes old events, builds and finished fleet runs beyond the newest kept", () => {
    const store = new Store(":memory:");
    for (let index = 0; index < kept_events_per_owner + 3; index++) store.add_event("web", old, "info", `event ${index}`);
    store.add_event("db", old, "info", "the only one");
    const runs = Array.from({ length: kept_fleet_runs + 2 }, () => store.create_fleet_run("succeeded", { finished_epoch: old }));
    const running_run = store.create_fleet_run("running", { finished_epoch: null });
    const job = finished_job(store, "web", "build", old);
    for (let index = 0; index < kept_per_kind + 4; index++) {
      store.add_build({ job_id: job, owner_id: "web", target: "web", agent: null, store_path: null, succeeded: true, started_epoch: old, finished_epoch: old, products: [] });
    }

    const counts = prune_history(store, retention, now);

    expect(counts).toEqual({ jobs: 0, revisions: 0, builds: 4, events: 3, fleet_runs: 3, store_paths: 0, host_deployments: 0 });
    expect(store.events("db")).toHaveLength(1);
    expect(store.events("web", 1000)).toHaveLength(kept_events_per_owner);
    expect(store.fleet_run(defined(runs[0]))).toBeNull();
    expect(store.fleet_run(running_run)).not.toBeNull();
    expect(store.builds({ limit: 1000 })).toHaveLength(kept_per_kind);
  });

  it("finds job ids under any key naming a job, however deep", () => {
    const ids = new Set<number>();
    collect_job_ids({ a: { job_id: 1, step_job_id: 2, held_build: 3, epoch: 4 }, hosts: [{ job_id: 5 }], stopped_jobs: [6, 7], note: "job" }, ids);
    expect([...ids].sort()).toEqual([1, 2, 3, 5, 6, 7]);
  });

  it("keeps the jobs an evaluation and a cache reading were found by", () => {
    const ids = new Set<number>();
    collect_job_ids({ evaluation: { target_found_by: 8 }, reading: { checked_by: 9, checked_epoch: 10 } }, ids);
    expect([...ids].sort()).toEqual([8, 9]);
  });
});

// ── Changes ──────────────────────────────────────────────────────────────────

describe("chains of jobs", () => {
  // A running job of the web deployment, started by the parent when one is given.
  const started = (store: Store, kind: JobKind, parent_job_id: number | null = null) => store.create_job({
    deployment_id: "web", kind, command: "{}", agent: null, run_id: null, trigger: "manual", started_epoch: now, parent_job_id,
  });

  it("keeps the job that started each, lists a job's children oldest first, and finds a chain's root", () => {
    const store = new Store(":memory:");
    const update = started(store, "update");
    const check = started(store, "check", update);
    const build_all = started(store, "build-all", check);
    const push = started(store, "push", check);

    expect(store.job(update)?.parent_job_id).toBeNull();
    expect(store.job(build_all)?.parent_job_id).toBe(check);
    expect(store.child_jobs(check).map((job) => job.id)).toEqual([build_all, push]);
    expect(store.job_from(check, 0, 0)?.children).toEqual([
      { id: build_all, deployment_id: "web", kind: "build-all", state: "running", trigger: "manual", started_epoch: now, finished_epoch: null, target: null },
      { id: push, deployment_id: "web", kind: "push", state: "running", trigger: "manual", started_epoch: now, finished_epoch: null, target: null },
    ]);
    const named = store.create_job({ deployment_id: "web", kind: "push", command: "{}", agent: null, run_id: null, trigger: "manual", started_epoch: now, target: "tide" });
    expect(store.job(named)?.target).toBe("tide");
    expect(store.chain_root(push)?.id).toBe(update);
    expect(store.chain_root(update)?.id).toBe(update);
    expect(store.chain_root(push, 1)?.id).toBe(check);
    expect(store.chain_root(999)).toBeNull();
    // A parent that is gone ends the walk at the last job found.
    expect(store.chain_root(started(store, "switch", 998))?.kind).toBe("switch");
  });

  it("forgets a parent once pruning deletes it, so no job names one that is gone", () => {
    const store = new Store(":memory:");
    const old = now - 200 * day;
    const parents = Array.from({ length: kept_per_kind + 1 }, () => finished_job(store, "web", "update", old));
    const parent = defined(parents[0]);
    const child = started(store, "check", parent);

    prune_history(store, 180 * day, now);

    expect(store.job(parent)).toBeNull();
    expect(store.job(child)?.parent_job_id).toBeNull();
  });
});

describe("telling the pages of a change", () => {
  it("is quiet for a reading, evaluation or fleet run saved again with nothing new but when it was checked", () => {
    const store = new Store(":memory:");
    let changes = 0;
    store.on_change(() => changes++);
    const reading = { status: "ok", checked_epoch: now, store: { used: 1, checked_epoch: now } };

    store.save_reading("web", reading);
    store.save_reading("web", { ...reading, checked_epoch: now + 60, store: { used: 1, checked_epoch: now + 60 } });
    store.save_evaluation("web", { a: 1 });
    store.save_evaluation("web", { a: 1 });
    store.save_cache_reading("cache", reading);
    store.save_cache_reading("cache", { ...reading, checked_epoch: now + 60 });
    const run = store.create_fleet_run("running", { hosts: [] });
    const before_runs = changes;
    store.save_fleet_run(run, "running", { hosts: [], id: run });
    expect(changes).toBe(before_runs);

    expect(changes).toBe(5);
    expect(store.reading<typeof reading>("web")?.checked_epoch).toBe(now + 60);
    store.save_reading("web", { ...reading, status: "warning" });
    expect(changes).toBe(6);
  });
});

// ── Migrations ───────────────────────────────────────────────────────────────

describe("an existing database", () => {
  // A database as X-Nix made it before its schema steps were counted, without the live column, with one job.
  function old_database(): string {
    const path = join(mkdtempSync(join(tmpdir(), "x-nix-store-")), "x-nix.db");
    const database = new DatabaseSync(path);
    database.exec(`CREATE TABLE jobs (id INTEGER PRIMARY KEY AUTOINCREMENT, deployment_id TEXT NOT NULL, kind TEXT NOT NULL, command TEXT NOT NULL,
      agent TEXT, run_id TEXT, state TEXT NOT NULL, exit_code INTEGER, error TEXT, progress TEXT, output_offset INTEGER NOT NULL DEFAULT 0,
      output TEXT NOT NULL DEFAULT '', trigger TEXT NOT NULL, started_epoch INTEGER NOT NULL, finished_epoch INTEGER)`);
    database.exec("CREATE TABLE samples (owner_id TEXT NOT NULL, metric TEXT NOT NULL, epoch INTEGER NOT NULL, value REAL NOT NULL, PRIMARY KEY (owner_id, metric, epoch))");
    const hour = now - (now % 3600);
    database.exec(`INSERT INTO samples VALUES ('host:a', 'store_paths', ${hour}, 10), ('host:a', 'store_paths', ${hour + 300}, 20), ('host:a', 'collection_freed_bytes', ${hour + 60}, 5)`);
    database.exec(`INSERT INTO jobs (deployment_id, kind, command, run_id, state, output, trigger, started_epoch) VALUES ('web', 'switch', '{}', 'run-1', 'succeeded', 'done\n', 'manual', ${now})`);
    database.close();
    return path;
  }

  it("is brought up to the current schema, keeping its jobs, and finds a run's job by index", () => {
    const path = old_database();
    const store = new Store(path);
    try {
      expect(store.job_by_run("run-1")).toMatchObject({ deployment_id: "web", live: null, output_length: 5, parent_job_id: null });
      // Its output moved into pieces, and goes on from there.
      const id = store.job_by_run("run-1")!.id;
      store.append_output(id, "more\n");
      expect(store.job(id)?.output).toBe("done\nmore\n");
      const plan = store.sql.prepare("EXPLAIN QUERY PLAN SELECT id FROM jobs WHERE run_id = ? ORDER BY id DESC LIMIT 1").all("run-1") as { detail: string }[];
      expect(plan.map((row) => row.detail).join(" ")).toContain("jobs_by_run");
      // The hours of the readings kept before are filled in, and new readings add to them.
      const hour = now - (now % 3600);
      store.add_sample("host:a", "store_paths", hour + 600, 30);
      expect(store.samples({ metrics: ["store_paths", "collection_freed_bytes"], since_epoch: hour, bucket_seconds: 3600 })).toEqual([
        { owner_id: "host:a", metric: "store_paths", epoch: hour, value: 20 },
        { owner_id: "host:a", metric: "collection_freed_bytes", epoch: hour + 60, value: 5 },
      ]);
    } finally {
      store.close();
    }
    // Opening it again runs no step twice.
    new Store(path).close();
  });

  it("moves the jobs a person stopped, or newer work superseded, from failed to their own states by their errors", () => {
    const path = old_database();
    const ended = ["Stopped by ada", "ada stopped it before it started", "Superseded by revision fedcba987654",
      "A test switch took its place before it started, taking over its build #4", "Exited with status 1"];
    const database = new DatabaseSync(path);
    for (const error of ended) {
      database.prepare(`INSERT INTO jobs (deployment_id, kind, command, state, error, trigger, started_epoch) VALUES ('web', 'switch', '{}', 'failed', ?, 'manual', ${now})`).run(error);
    }
    database.close();
    const store = new Store(path);
    try {
      const states = store.sql.prepare("SELECT error, state FROM jobs WHERE error IS NOT NULL ORDER BY id").all() as { error: string; state: string }[];
      expect(states.map((row) => row.state)).toEqual(["stopped", "stopped", "superseded", "superseded", "failed"]);
    } finally {
      store.close();
    }
  });
});

describe("stored rows", () => {
  it("read a corrupt JSON document as none, with a warning, rather than failing, and a build's unreadable products as none", () => {
    const path = join(mkdtempSync(join(tmpdir(), "x-nix-rows-")), "x-nix.sqlite");
    const store = new Store(path);
    store.save_evaluation("web", { revision: "abc" });
    store.save_cache_reading("cache", { rows: [] });
    const run = store.create_fleet_run("finished", { action: "build" });
    const kept = store.create_fleet_run("finished", { action: "switch" });
    const build = store.add_build({ job_id: 1, owner_id: "web", target: "web", agent: null, store_path: null, succeeded: true, started_epoch: 1, finished_epoch: 2, products: [] });
    const raw = new DatabaseSync(path);
    raw.prepare("UPDATE deployment_state SET evaluation = '{\"revision\":' WHERE deployment_id = 'web'").run();
    raw.prepare("UPDATE cache_state SET reading = '[1, 2]' WHERE cache_id = 'cache'").run();
    raw.prepare("UPDATE fleet_runs SET run = 'not json' WHERE id = ?").run(run);
    raw.prepare("UPDATE builds SET products = '[{\"name\": 3}]' WHERE id = ?").run(build);
    raw.close();
    const warnings: string[] = [];
    const warn = (message: string) => void warnings.push(message);
    const original = console.warn;
    console.warn = warn;
    try {
      expect(store.evaluation("web")).toBeNull();
      expect(store.cache_reading("cache")).toBeNull();
      expect(store.fleet_run(run)).toBeNull();
      expect(store.fleet_runs<{ action: string }>().map((entry) => entry.action)).toEqual(["switch"]);
      expect(store.fleet_run<{ action: string }>(kept)?.action).toBe("switch");
      expect(store.build(build)?.products).toEqual([]);
      expect(store.referencing_documents()).toEqual([[1, 2], { action: "switch", id: kept }]);
    } finally {
      console.warn = original;
    }
    expect(warnings.some((warning) => warning.startsWith("A stored document is not JSON"))).toBe(true);
    expect(warnings).toContain("A stored document is not a JSON object, so it is read as missing");
    expect(warnings).toContain("A stored document is not of the shape expected, so it is read as []");
    store.close();
  });

  it("refuse a job row whose column holds what its kind cannot, naming the table, row and column", () => {
    const path = join(mkdtempSync(join(tmpdir(), "x-nix-rows-")), "x-nix.sqlite");
    const store = new Store(path);
    const id = store.create_job({ deployment_id: "web", kind: "build", command: "{}", agent: null, run_id: null, trigger: "manual", started_epoch: 1 });
    const raw = new DatabaseSync(path);
    raw.prepare("UPDATE jobs SET kind = 'teleport' WHERE id = ?").run(id);
    raw.close();

    expect(() => store.job(id)).toThrow(`The kind of jobs row ${id} is the text "teleport", not one of eval,`);
    store.close();
  });

  it("reuses prepared statements across varying LIMIT values", () => {
    const store = new Store(":memory:");
    const prepared = (store as unknown as { statements: Map<string, unknown> }).statements;
    store.jobs({ limit: 1 });
    store.builds({ limit: 1 });
    store.fleet_runs({ limit: 1 });
    store.samples({ metrics: ["store_used_bytes"], since_epoch: 0, limit: 1 });
    const count = prepared.size;
    for (let limit = 2; limit <= 10; limit++) {
      store.jobs({ limit });
      store.builds({ limit });
      store.fleet_runs({ limit });
      store.samples({ metrics: ["store_used_bytes"], since_epoch: 0, limit });
    }
    expect(prepared.size).toBe(count);
    store.close();
  });
});
