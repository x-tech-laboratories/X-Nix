import { describe, expect, it } from "vitest";

import { AgentPool } from "../src/server/agents/agent.ts";
import { Cache } from "../src/server/cache.ts";
import { cache_settings, deployment_settings, flake_settings, host_settings } from "../src/server/config.ts";
import type { Deployment } from "../src/server/deployment.ts";
import { build_absence } from "../src/server/deployment/absences.ts";
import { build_host_gate } from "../src/server/deployment/build_gate.ts";
import { report_mark } from "../src/server/nixos/attic.ts";
import { prune_history } from "../src/server/retention.ts";
import { RevisionRecorder } from "../src/server/revisions.ts";
import { Store } from "../src/server/store.ts";
import { note_builds_ended, retry_due, store_path_attempts } from "../src/server/store_paths.ts";
import { marker_token_of } from "../src/shared/operations.ts";
import { clock, current_closure, cycle, eval_output, FakeAgent, make_deployment, metadata, newer_closure, probe, result, target_closure, type Harness } from "./fake_agent.ts";

const commit = (letter: string) => letter.repeat(40);
const flakes = new Map([["config", flake_settings({ id: "config", url: "github:owner/config" })]]);

// Places a revision on the flake's branch, as the flake's read of a new head does, answering its id.
function place(store: Store, letter: string, position: number): number {
  const kept = store.upsert_revision({
    flake_id: "config", commit: commit(letter), nar_hash: null, last_modified_epoch: clock.now, committed_epoch: null, parent_commit: null, seen_by: "read", seen_by_job_id: null,
  }, clock.now);
  store.place_revision(kept.id, position);
  return kept.id;
}

// A deployment following the declared flake "config", with revisions kept.
function declared(values: Record<string, unknown> = {}, existing: Parameters<typeof make_deployment>[1] = {}): Harness {
  const store = existing.store ?? new Store(":memory:");
  return make_deployment({ flake: "config", configuration: "host", ...values }, { store, flakes, revisions: new RevisionRecorder({ store, now: () => clock.now }), ...existing });
}

// Evaluates revision `letter` to `system` and folds it in: the cycle that folds it may start the system's build.
async function evaluate(harness: Harness, letter: string, system = target_closure) {
  const launched = await cycle(harness);
  harness.agent.end(launched!, eval_output(result(0, `${system}\n`), metadata({ revision: commit(letter) }), marker_token_of(launched!.operation)), 0);
  await cycle(harness);
  return harness.store.jobs({ kind: "eval" })[0]!;
}

// The deployment's running Build, failing the test when there is none.
function running_build(harness: Harness) {
  const job = harness.deployment.running_job();
  expect(job?.kind).toBe("build");
  return job!;
}

// Ends the Build's run, printing the store path it made when it succeeded.
async function end_build(harness: Harness, exit_code: number, printed = target_closure) {
  const job = running_build(harness);
  const run = harness.agent.long_runs.find((candidate) => candidate.run_id === job.run_id)!;
  harness.agent.end(run, exit_code === 0 ? `${printed}\n` : "error: builder failed\n", exit_code);
  await harness.deployment.cycle();
  return job;
}

// ── Store ────────────────────────────────────────────────────────────────────

describe("the system_builds table", () => {
  it("keeps one row per store path and host, through running, failed and succeeded", () => {
    const store = new Store(":memory:");
    store.start_system_build("/nix/store/a", "builder", "/nix/store/a.drv", 7, 100);
    expect(store.system_build("/nix/store/a", "builder")).toMatchObject({ state: "running", job_id: 7, drv_path: "/nix/store/a.drv", attempts: 0 });
    expect(store.system_builds_of_job(7).map((row) => row.out_path)).toEqual(["/nix/store/a"]);

    store.end_system_builds_of_job(7, "failed", "out of memory", 110);
    expect(store.system_build("/nix/store/a", "builder")).toMatchObject({ state: "failed", error: "out of memory", attempts: 1, finished_epoch: 110 });
    store.finish_system_build("/nix/store/a", "builder", { state: "failed", job_id: 8, error: "again", started_epoch: 120, finished_epoch: 130 });
    expect(store.system_build("/nix/store/a", "builder")).toMatchObject({ attempts: 2, job_id: 8, drv_path: "/nix/store/a.drv" });

    store.finish_system_build("/nix/store/a", "builder", { state: "succeeded", job_id: 9, started_epoch: 140, finished_epoch: 150 });
    expect(store.system_build("/nix/store/a", "builder")).toMatchObject({ state: "succeeded", attempts: 0, error: null, job_id: 9 });
    expect(store.system_build("/nix/store/a", "elsewhere")).toBeNull();
  });

  it("never lets a failure, a new start or a path found again overwrite a success", () => {
    const store = new Store(":memory:");
    store.finish_system_build("/nix/store/a", "h", { state: "succeeded", job_id: 1, started_epoch: 1, finished_epoch: 2 });
    store.start_system_build("/nix/store/a", "h", null, 2, 3);
    store.finish_system_build("/nix/store/a", "h", { state: "failed", job_id: 2, error: "x", started_epoch: 3, finished_epoch: 4 });
    store.finish_system_build("/nix/store/a", "h", { state: "succeeded", job_id: 3, started_epoch: 5, finished_epoch: 6, learnt: true });
    expect(store.system_build("/nix/store/a", "h")).toMatchObject({ state: "succeeded", job_id: 1 });
  });

  it("ends a noted build its job did not report as failed when the job built another path, and as the job ended otherwise", () => {
    const store = new Store(":memory:");
    const path = (name: string) => `/nix/store/${"a".repeat(32)}-${name}`;
    const job = (id: number) => ({ ...store.job(id)!, state: "succeeded" as const, finished_epoch: 20 });
    for (const id of [1, 2]) {
      const created = store.create_job({ deployment_id: "c", kind: "build-target", command: "{}", agent: null, run_id: null, trigger: "t", started_epoch: 10 });
      store.start_system_build(path(`old${id}`), "h", null, created, 10);
      expect(created).toBe(id);
    }
    note_builds_ended(store, job(1), "h", [{ store_path: path("new"), succeeded: true }], 20);
    expect(store.system_build(path("old1"), "h")).toMatchObject({ state: "failed", attempts: 1, error: "The build made another store path" });
    expect(store.system_build(path("new"), "h")).toMatchObject({ state: "succeeded", job_id: 1 });
    note_builds_ended(store, job(2), "h", [], 20);
    expect(store.system_build(path("old2"), "h")).toMatchObject({ state: "succeeded" });
  });

  it("forgets only a succeeded build when a host's store no longer holds the path", () => {
    const store = new Store(":memory:");
    store.finish_system_build("/nix/store/a", "h", { state: "succeeded", job_id: 1, started_epoch: 1, finished_epoch: 2 });
    store.finish_system_build("/nix/store/a", "other", { state: "succeeded", job_id: 1, started_epoch: 1, finished_epoch: 2 });
    store.start_system_build("/nix/store/b", "h", null, 3, 4);
    store.forget_succeeded_system_build("/nix/store/a", "h");
    store.forget_succeeded_system_build("/nix/store/b", "h");
    expect(store.system_builds("/nix/store/a").map((row) => row.builder_host)).toEqual(["other"]);
    expect(store.system_build("/nix/store/b", "h")?.state).toBe("running");
  });

  it("forgets only a running build of a superseded job, and lists every host's build of a path", () => {
    const store = new Store(":memory:");
    store.start_system_build("/nix/store/a", "one", null, 5, 10);
    store.finish_system_build("/nix/store/a", "two", { state: "succeeded", job_id: 6, started_epoch: 20, finished_epoch: 30 });
    store.forget_running_system_builds(5);
    store.forget_running_system_builds(6);
    expect(store.system_builds("/nix/store/a").map((row) => row.builder_host)).toEqual(["two"]);
  });
});

describe("the cache_entries table", () => {
  it("counts failed pushes until the path is present, and marks entries unknown after a collection", () => {
    const store = new Store(":memory:");
    store.set_cache_entry("c", "/nix/store/a", "pushing", 4, 10);
    expect(store.cache_entries_of_job(4).map((entry) => entry.state)).toEqual(["pushing"]);
    store.set_cache_entry("c", "/nix/store/a", "failed", 4, 11, "refused");
    store.set_cache_entry("c", "/nix/store/a", "absent", 5, 12);
    expect(store.cache_entry("c", "/nix/store/a")).toMatchObject({ state: "absent", attempts: 1, error: null, checked_epoch: 12 });
    store.set_cache_entry("c", "/nix/store/a", "present", 6, 13);
    expect(store.cache_entry("c", "/nix/store/a")).toMatchObject({ state: "present", attempts: 0 });
    store.set_cache_entry("c", "/nix/store/b", "pushing", 7, 14);

    expect(store.forget_cache_entries("c", 20)).toBe(1);
    expect(store.cache_entries("c").map((entry) => [entry.out_path, entry.state])).toEqual([["/nix/store/a", "unknown"], ["/nix/store/b", "pushing"]]);
    expect(store.cache_entries("other")).toEqual([]);
  });

  it("names the revisions whose evaluations name each store path", () => {
    const store = new Store(":memory:");
    const first = place(store, "a", 1);
    const second = place(store, "b", 2);
    for (const [revision, deployment] of [[first, "d"], [second, "d"], [second, "e"]] as const) {
      store.finish_revision_evaluation({ revision_id: revision, deployment_id: deployment, operation_hash: "h" }, {
        state: "succeeded", out_path: "/nix/store/a", job_id: null, counted: false, started_epoch: 1, finished_epoch: 2,
      });
    }
    const named = store.revisions_naming(["/nix/store/a", "/nix/store/none"]);
    expect(named.get("/nix/store/a")?.map((revision) => [revision.commit.slice(0, 1), revision.deployment_id])).toEqual([["b", "d"], ["b", "e"], ["a", "d"]]);
    expect(named.has("/nix/store/none")).toBe(false);
    expect(store.revisions_naming([]).size).toBe(0);
  });
});

describe("pruning", () => {
  it("prunes jobs past the retention when no kind lasts, which NOT IN (NULL) never did", () => {
    const store = new Store(":memory:");
    const job = store.create_job({ deployment_id: "d", kind: "build", command: "{}", agent: null, run_id: null, trigger: "t", started_epoch: 1 });
    store.finish_job(job, "succeeded", 0, null, 2);
    store.finish_system_build("/nix/store/a", "h", { state: "succeeded", job_id: job, started_epoch: 1, finished_epoch: 2 });
    store.set_cache_entry("c", "/nix/store/a", "present", job, 2);
    const limits = { before_epoch: 10, kept_per_kind: 0, kept_events_per_owner: 0, kept_fleet_runs: 0, lasting_kinds: [] };

    expect(store.prune_jobs(limits, [])).toBe(1);
    expect(store.system_build("/nix/store/a", "h")?.job_id).toBeNull();
    expect(store.cache_entry("c", "/nix/store/a")?.job_id).toBeNull();
  });

  it("keeps the builds and entries of a store path a kept evaluation names, and those still running", () => {
    const store = new Store(":memory:");
    const revision = place(store, "a", 1);
    store.finish_revision_evaluation({ revision_id: revision, deployment_id: "d", operation_hash: "h" }, {
      state: "succeeded", out_path: "/nix/store/kept", job_id: null, counted: false, started_epoch: 1, finished_epoch: 2,
    });
    for (const path of ["/nix/store/kept", "/nix/store/gone"]) {
      store.finish_system_build(path, "h", { state: "succeeded", job_id: null, started_epoch: 1, finished_epoch: 2 });
      store.set_cache_entry("c", path, "present", null, 2);
    }
    store.start_system_build("/nix/store/building", "h", null, 9, 1);
    store.set_cache_entry("c", "/nix/store/pushing", "pushing", 9, 1);

    const counts = prune_history(store, 100, 1000);

    expect(counts.store_paths).toBe(2);
    expect(store.system_build("/nix/store/kept", "h")).not.toBeNull();
    expect(store.system_build("/nix/store/gone", "h")).toBeNull();
    expect(store.system_build("/nix/store/building", "h")).not.toBeNull();
    expect(store.cache_entries("c").map((entry) => entry.out_path).sort()).toEqual(["/nix/store/kept", "/nix/store/pushing"]);
  });
});

describe("the retry back-off", () => {
  it("waits twice as long after each failure, and stops after a few", () => {
    expect(retry_due(1, 0, 600, 599)).toBe(false);
    expect(retry_due(1, 0, 600, 600)).toBe(true);
    expect(retry_due(2, 0, 600, 1199)).toBe(false);
    expect(retry_due(2, 0, 600, 1200)).toBe(true);
    expect(retry_due(store_path_attempts, 0, 600, 1_000_000)).toBe(false);
  });
});

// ── A deployment's build absence ─────────────────────────────────────────────

describe("building the target revision's system", () => {
  it("builds the system as soon as its revision is evaluated, naming the evaluation as the parent", async () => {
    const harness = declared();
    const revision = place(harness.store, "a", 1);
    const evaluation = await evaluate(harness, "a");

    const job = running_build(harness);
    expect(job).toMatchObject({ trigger: "revision", parent_job_id: evaluation.id, revision_id: revision });
    expect(harness.store.system_build(target_closure, "host")).toMatchObject({ state: "running", job_id: job.id });
    expect(harness.store.events(harness.deployment.id).map((event) => event.message)).toContain(
      "Build of revision aaaaaaaaaaaa started on host: its system is not built there and no cache holds it");
    expect(harness.deployment.target()).toMatchObject({ revision: { id: revision }, build_hosts: ["host"], builds: [{ state: "running" }], absence: { kind: "none" } });

    await end_build(harness, 0);
    expect(harness.store.system_build(target_closure, "host")).toMatchObject({ state: "succeeded", job_id: job.id });
    // A build that ended asks for no evaluation, as the target revision is evaluated already.
    expect(harness.deployment.due_for_evaluation()).toBe(false);
    await harness.deployment.cycle();
    expect(harness.deployment.running_job()).toBeNull();
    expect(harness.deployment.target().absence).toEqual({ kind: "none", note: "Built on host" });
  });

  it("builds a new revision's system once, and nothing for a revision with the same system", async () => {
    const harness = declared();
    place(harness.store, "a", 1);
    await evaluate(harness, "a");
    await end_build(harness, 0);

    place(harness.store, "b", 2);
    await evaluate(harness, "b");
    expect(harness.deployment.running_job()).toBeNull();

    place(harness.store, "c", 3);
    await evaluate(harness, "c", newer_closure);
    expect(running_build(harness).trigger).toBe("revision");
  });

  it("retries a failed build after retry_interval, backing off, and stops after a few attempts", async () => {
    const harness = declared({ retry_interval: "10m" });
    place(harness.store, "a", 1);
    await evaluate(harness, "a");
    for (let attempt = 1; attempt <= store_path_attempts; attempt += 1) {
      await end_build(harness, 1);
      expect(harness.store.system_build(target_closure, "host")).toMatchObject({ state: "failed", attempts: attempt });
      expect(harness.deployment.running_job()).toBeNull();
      clock.now += 600 * 2 ** (attempt - 1) - 1;
      await harness.deployment.cycle();
      expect(harness.deployment.running_job()).toBeNull();
      clock.now += 1;
      await harness.deployment.cycle();
      if (attempt < store_path_attempts) running_build(harness);
    }
    expect(harness.deployment.running_job()).toBeNull();
    expect(harness.deployment.target().absence.note).toBe("Its build on host failed 3 times; it waits for a revision with another system or a Build");
  });

  it("builds nothing a serving cache holds, the host runs, another job builds, or while the fleet is frozen", async () => {
    // Held by the cache serving it.
    const store = new Store(":memory:");
    const agent = new FakeAgent();
    const cache = new Cache(cache_settings({ id: "fleet", flake: "config", configurations: ["host"], cache_url: "https://cache.example/fleet/", info_url: false }, 0, flakes), {
      store, agents: new AgentPool("host", agent), now: () => clock.now,
    });
    const served = declared({ cache_url: "https://cache.example/fleet/" }, { store, agent, caches: [cache] });
    store.set_cache_entry("fleet", target_closure, "present", null, clock.now);
    place(store, "a", 1);
    await evaluate(served, "a");
    expect(served.deployment.running_job()).toBeNull();
    expect(build_absence(served.deployment)).toEqual({ due: false, note: "Held by the fleet cache" });

    // Running on the host that builds it.
    const running = declared();
    running.agent.probe_result = probe({ current: target_closure });
    place(running.store, "a", 1);
    await evaluate(running, "a");
    expect(running.deployment.running_job()).toBeNull();
    expect(running.store.system_build(target_closure, "host")).toMatchObject({ state: "succeeded", job_id: null });

    // Built by another job.
    const shared = declared();
    const other = shared.store.create_job({ deployment_id: "other", kind: "build", command: "{}", agent: "builder", run_id: "r", trigger: "t", started_epoch: clock.now });
    shared.store.start_system_build(target_closure, "builder", null, other, clock.now);
    place(shared.store, "a", 1);
    await evaluate(shared, "a");
    expect(shared.deployment.running_job()).toBeNull();
    expect(build_absence(shared.deployment)).toEqual({ due: false, note: `Being built on builder by job #${other}` });

    // Frozen.
    const frozen = declared();
    frozen.store.set_fleet_freeze({ reason: "audit", by: "ada", since_epoch: clock.now });
    place(frozen.store, "a", 1);
    await evaluate(frozen, "a");
    expect(frozen.deployment.running_job()).toBeNull();
    expect(build_absence(frozen.deployment)).toEqual({ due: false, note: "Not built while the fleet is frozen by ada: audit" });
  });

  it("waits while another system builds on its build host", async () => {
    const harness = declared();
    const other = harness.store.create_job({ deployment_id: "other", kind: "build", command: "{}", agent: null, run_id: "r", trigger: "t", started_epoch: clock.now });
    place(harness.store, "a", 1);
    await evaluate(harness, "a");
    expect(harness.deployment.running_job()).toBeNull();
    expect(build_absence(harness.deployment)).toEqual({ due: false, note: `Waits to build on host: job #${other} of other is building there` });

    harness.store.finish_job(other, "succeeded", 0, null, clock.now);
    await build_host_gate.hold("host", async () => {
      expect(build_absence(harness.deployment)).toEqual({ due: false, note: "Waits to build on host: another build is starting there" });
    });
    await harness.deployment.cycle();
    running_build(harness);
  });

  it("allows multiple concurrent builds on a host configured with max_concurrent_builds > 1", async () => {
    const harness = declared();
    build_host_gate.set_limits([{ id: "host", max_concurrent_builds: 2 }]);
    try {
      const first = harness.store.create_job({ deployment_id: "other-1", kind: "build", command: "{}", agent: null, run_id: "r1", trigger: "t", started_epoch: clock.now });
      expect(build_host_gate.blocker(harness.store, "host", "host")).toBeNull();
      const second = harness.store.create_job({ deployment_id: "other-2", kind: "build", command: "{}", agent: null, run_id: "r2", trigger: "t", started_epoch: clock.now });
      expect(build_host_gate.blocker(harness.store, "host", "host")).toBe("2 of 2 builds are already running there");
      harness.store.finish_job(first, "succeeded", 0, null, clock.now);
      expect(build_host_gate.blocker(harness.store, "host", "host")).toBeNull();
      harness.store.finish_job(second, "succeeded", 0, null, clock.now);
      expect(() => host_settings({ id: "host", max_concurrent_builds: 0 })).toThrow(/max_concurrent_builds/);
      expect(host_settings({ id: "host", max_concurrent_builds: 3 }).max_concurrent_builds).toBe(3);
      await build_host_gate.hold("host", async () => {
        expect(build_host_gate.blocker(harness.store, "host", "host")).toBeNull();
        await build_host_gate.hold("host", async () => {
          expect(build_host_gate.blocker(harness.store, "host", "host")).toBe("another build is starting there");
        });
      });
    } finally {
      build_host_gate.set_limits([]);
    }
  });

  it("gives a free build slot to the highest-priority waiting build first", () => {
    const harness = declared();
    const host = "priority-host";
    const waiter = (key: string, priority: number, now = clock.now, record = true) => ({ key, name: key, priority, now, asks_within: 30, record });
    const other = harness.store.create_job({ deployment_id: "other", kind: "build", command: "{}", agent: host, run_id: "r", trigger: "t", started_epoch: clock.now });
    try {
      // Both wait while another system builds; the page's view of the low one only asks.
      expect(build_host_gate.blocker(harness.store, host, "server", waiter("high", 40))).toBe(`job #${other} of other is building there`);
      expect(build_host_gate.blocker(harness.store, host, "server", waiter("low", 0))).toBe(`job #${other} of other is building there`);
      expect(build_host_gate.blocker(harness.store, host, "server", waiter("viewer", 50, clock.now, false))).toBe(`job #${other} of other is building there`);
      harness.store.finish_job(other, "succeeded", 0, null, clock.now);
      // The low one asks first once the slot frees, yet the high one gets it; a running build is never stopped for it.
      expect(build_host_gate.blocker(harness.store, host, "server", waiter("low", 0))).toBe("a higher-priority build (high) is waiting there");
      expect(build_host_gate.blocker(harness.store, host, "server", waiter("equal", 40))).toBeNull();
      expect(build_host_gate.blocker(harness.store, host, "server", waiter("high", 40))).toBeNull();
      expect(build_host_gate.blocker(harness.store, host, "server", waiter("low", 0))).toBeNull();

      // A high one that stops asking for twice its asks_within, and a minute more, no longer holds the slot back.
      expect(build_host_gate.blocker(harness.store, host, "server", waiter("gone", 40))).toBeNull();
      const busy = harness.store.create_job({ deployment_id: "other", kind: "build", command: "{}", agent: host, run_id: "r2", trigger: "t", started_epoch: clock.now });
      build_host_gate.blocker(harness.store, host, "server", waiter("gone", 40));
      harness.store.finish_job(busy, "succeeded", 0, null, clock.now);
      expect(build_host_gate.blocker(harness.store, host, "server", waiter("low", 0, clock.now + 120))).toBe("a higher-priority build (gone) is waiting there");
      expect(build_host_gate.blocker(harness.store, host, "server", waiter("low", 0, clock.now + 121))).toBeNull();

      // One stopped before it started is forgotten at once.
      const again = harness.store.create_job({ deployment_id: "other", kind: "build", command: "{}", agent: host, run_id: "r3", trigger: "t", started_epoch: clock.now });
      build_host_gate.blocker(harness.store, host, "server", waiter("stopped", 40));
      harness.store.finish_job(again, "succeeded", 0, null, clock.now);
      expect(build_host_gate.blocker(harness.store, host, "server", waiter("low", 0))).toBe("a higher-priority build (stopped) is waiting there");
      build_host_gate.forget("stopped");
      expect(build_host_gate.blocker(harness.store, host, "server", waiter("low", 0))).toBeNull();

      // With two slots free, one waiting high build leaves the other slot to a lower one.
      build_host_gate.set_limits([{ id: host, max_concurrent_builds: 2 }]);
      const first = harness.store.create_job({ deployment_id: "a", kind: "build", command: "{}", agent: host, run_id: "r4", trigger: "t", started_epoch: clock.now });
      const second = harness.store.create_job({ deployment_id: "b", kind: "build", command: "{}", agent: host, run_id: "r5", trigger: "t", started_epoch: clock.now });
      build_host_gate.blocker(harness.store, host, "server", waiter("high", 40));
      harness.store.finish_job(first, "succeeded", 0, null, clock.now);
      expect(build_host_gate.blocker(harness.store, host, "server", waiter("low", 0))).toBe("a higher-priority build (high) is waiting there");
      harness.store.finish_job(second, "succeeded", 0, null, clock.now);
      expect(build_host_gate.blocker(harness.store, host, "server", waiter("low", 0))).toBeNull();
    } finally {
      build_host_gate.forget("high");
      build_host_gate.set_limits([]);
    }
  });

  it("reads a deployment's build_priority, 0 by default", () => {
    expect(deployment_settings({ id: "a" }).build_priority).toBe(0);
    expect(deployment_settings({ id: "a", build_priority: 40 }).build_priority).toBe(40);
    expect(deployment_settings({ id: "a", build_priority: -5 }).build_priority).toBe(-5);
    expect(() => deployment_settings({ id: "a", build_priority: 1.5 })).toThrow(/build_priority/);
    expect(() => deployment_settings({ id: "a", build_priority: "high" })).toThrow(/build_priority/);
  });

  it("holds a lower-priority deployment's build absence for a higher-priority Build waiting on the host", async () => {
    const harness = declared({ build_priority: 0 });
    const other = harness.store.create_job({ deployment_id: "other", kind: "build", command: "{}", agent: null, run_id: "r", trigger: "t", started_epoch: clock.now });
    build_host_gate.blocker(harness.store, "host", "host", { key: "deployment:odin", name: "odin", priority: 40, now: clock.now, asks_within: 30 });
    harness.store.finish_job(other, "succeeded", 0, null, clock.now);
    try {
      place(harness.store, "a", 1);
      await evaluate(harness, "a");
      expect(harness.deployment.running_job()).toBeNull();
      expect(build_absence(harness.deployment)).toEqual({ due: false, note: "Waits to build on host: a higher-priority build (odin) is waiting there" });
    } finally {
      build_host_gate.forget("deployment:odin");
    }
    await harness.deployment.cycle();
    running_build(harness);
  });

  it("builds nothing for a deployment that does not evaluate per revision", async () => {
    const harness = make_deployment({ flake: "github:owner/config", configuration: "host" });
    await cycle(harness);
    expect(build_absence(harness.deployment)).toEqual({ due: false, note: "The target revision has no evaluated system yet" });
    expect(harness.deployment.target()).toMatchObject({ revision: null, evaluation: null, builds: [], caches: [] });
  });

  it("lets a switch building elsewhere skip its build when a serving cache holds the system", async () => {
    const store = new Store(":memory:");
    const agent = new FakeAgent();
    const cache = new Cache(cache_settings({ id: "fleet", flake: "config", configurations: ["host"], cache_url: "https://cache.example/fleet/", info_url: false, host: "builder" }, 0, flakes), {
      store, agents: new AgentPool("host", agent), now: () => clock.now,
    });
    const harness = declared({ cache_url: "https://cache.example/fleet/" }, { store, agent, caches: [cache] });
    harness.agents.add("builder", new FakeAgent());
    place(store, "a", 1);
    store.set_cache_entry("fleet", target_closure, "present", null, clock.now);
    await evaluate(harness, "a");
    expect(harness.deployment.running_job()).toBeNull();

    const outcome = await harness.deployment.act("switch");

    expect(outcome.ok).toBe(true);
    const output = harness.store.job(outcome.job_id!)!.output;
    expect(output).toContain(`The fleet cache holds ${target_closure} already, so nothing is built`);
    expect(output).toContain("The cache holds the system; switching");
    expect(harness.store.jobs({ kind: "build" })).toEqual([]);
    expect(store.cache_entry("fleet", target_closure)).toMatchObject({ state: "present", job_id: outcome.job_id });
  });
});

// ── A cache pushing a deployment's system ───────────────────────────────────

describe("a cache serving a deployment", () => {
  function served(values: Record<string, unknown> = {}) {
    const store = new Store(":memory:");
    const agent = new FakeAgent();
    let deployments: Deployment[] = [];
    const cache = new Cache(cache_settings({
      id: "fleet", flake: "config", configurations: ["host"], cache_url: "https://cache.example/fleet/", info_url: false, push_command: "attic push fleet", ...values,
    }, 0, flakes), { store, agents: new AgentPool("host", agent), now: () => clock.now, deployments: () => deployments });
    const harness = declared({ cache_url: "https://cache.example/fleet/" }, { store, agent, caches: [cache] });
    deployments = [harness.deployment];
    return { harness, cache, store, agent };
  }

  it("pushes the system a deployment's build made where the cache pushes from, as soon as the build ends", async () => {
    const { harness, cache, store, agent } = served();
    place(store, "a", 1);
    const evaluation = await evaluate(harness, "a");
    const build = running_build(harness);
    // The deployment's build is the cache's own, which prints its report; this one's push left the cache short.
    const run = agent.long_runs.find((candidate) => candidate.run_id === build.run_id)!;
    const token = marker_token_of(run.operation);
    const report = (key: string, value: string | number) => `${report_mark}${token === null ? "" : `:${token}`}\thost\t${key}\t${value}\n`;
    agent.end(run, report("target", target_closure) + report("built", 1) + report("own", 3) + report("missing", "/nix/store/dddd-dep"), 0);
    await harness.deployment.cycle();
    await cache.reconcile();

    expect(store.system_build(target_closure, "host")?.state).toBe("succeeded");
    const push = cache.running_job()!;
    expect(push).toMatchObject({ kind: "push", trigger: "revision", parent_job_id: evaluation.id });
    expect(push.command).toContain(target_closure);
    expect(store.cache_entry("fleet", target_closure)).toMatchObject({ state: "pushing", job_id: push.id });
    expect(cache.entries()).toMatchObject([{ out_path: target_closure, state: "pushing", revisions: [{ commit: commit("a"), deployment_id: harness.deployment.id }] }]);
    expect(harness.deployment.target()).toMatchObject({ caches: [{ cache_id: "fleet", entry: { state: "pushing" } }], absence: { kind: "push" } });
  });

  it("pushes nothing it already holds, or with retry_push off", async () => {
    for (const [values, entry] of [[{}, "present"], [{ retry_push: false }, null]] as const) {
      const { harness, cache, store } = served(values);
      store.finish_system_build(target_closure, "host", { state: "succeeded", job_id: null, started_epoch: clock.now, finished_epoch: clock.now });
      if (entry !== null) store.set_cache_entry("fleet", target_closure, entry, null, clock.now);
      place(store, "a", 1);
      await evaluate(harness, "a");
      await cache.reconcile();
      expect(cache.running_job()).toBeNull();
    }
  });
});

// ── Superseding a shared build ───────────────────────────────────────────────

describe("superseding a build two deployments share", () => {
  it("lets it run on while another deployment still targets its system", async () => {
    const store = new Store(":memory:");
    const agent = new FakeAgent();
    let siblings: Deployment[] = [];
    const first = declared({ cancel_superseded: true }, { store, agent, siblings: () => siblings });
    const second = make_deployment({ id: "other-deploy", flake: "config", configuration: "host" }, { store, agent, flakes, siblings: () => siblings });
    siblings = [first.deployment, second.deployment];
    place(store, "a", 1);
    await evaluate(first, "a");
    const build = running_build(first);
    store.save_evaluation(second.deployment.id, { ...store.evaluation<Record<string, unknown>>(second.deployment.id), target: target_closure });

    place(store, "b", 2);
    // The new revision is evaluated beside the build.
    const launched = (await cycle(first))!;
    agent.end(launched, eval_output(result(0, `${newer_closure}\n`), metadata({ revision: commit("b") }), marker_token_of(launched.operation)), 0);
    await first.deployment.cycle();
    await first.deployment.cycle();

    expect(store.job(build.id)!.state).toBe("running");
    expect(store.events(first.deployment.id).map((event) => event.message)).toContain(`Job #${build.id} (build) runs on: ${second.deployment.settings.name} still targets ${target_closure}`);
    expect(current_closure).not.toBe(target_closure);
  });
});
