import { describe, expect, it } from "vitest";

import { AgentPool } from "../src/server/agents/agent.ts";
import { Cache } from "../src/server/cache.ts";
import { cache_settings, flake_settings } from "../src/server/config.ts";
import { evaluation_attempts } from "../src/server/deployment/targets.ts";
import { RevisionRecorder } from "../src/server/revisions.ts";
import { Store, type EvaluationKey } from "../src/server/store.ts";
import { clock, cycle, eval_output, FakeAgent, make_deployment, metadata, newer_closure, result, target_closure, type Harness } from "./fake_agent.ts";
import { marker_token_of } from "../src/shared/operations.ts";

const commit = (letter: string) => letter.repeat(40);
const flakes = new Map([["config", flake_settings({ id: "config", url: "github:owner/config" })]]);

// A deployment following the declared flake "config", with revisions kept. Its systems are built already, so no
// evaluation here is followed by a build of its system.
function declared(values: Record<string, unknown> = {}): Harness {
  const store = new Store(":memory:");
  for (const system of [target_closure, newer_closure]) {
    store.finish_system_build(system, "host", { state: "succeeded", job_id: null, started_epoch: clock.now, finished_epoch: clock.now });
  }
  return make_deployment({ flake: "config", configuration: "host", ...values }, { store, flakes, revisions: new RevisionRecorder({ store, now: () => clock.now }) });
}

// Places a revision on the flake's branch, as the flake's read of a new head does, answering its id.
function place(store: Store, letter: string, position: number): number {
  const kept = store.upsert_revision({
    flake_id: "config", commit: commit(letter), nar_hash: null, last_modified_epoch: clock.now, committed_epoch: null, parent_commit: null, seen_by: "read", seen_by_job_id: null,
  }, clock.now);
  store.place_revision(kept.id, position);
  return kept.id;
}

// Runs a cycle and ends the evaluation it launched with these results, then folds it in with another cycle.
async function evaluate(harness: Harness, revision: string, evaluation = result(0, `${target_closure}\n`)) {
  const launched = await cycle(harness);
  if (launched === undefined) return undefined;
  harness.agent.end(launched, eval_output(evaluation, metadata({ revision }), marker_token_of(launched.operation)), evaluation.exit_code === 0 ? 0 : 1);
  await cycle(harness);
  return launched;
}

// ── Store ────────────────────────────────────────────────────────────────────

describe("the evaluations table", () => {
  const key: EvaluationKey = { revision_id: 1, deployment_id: "d", operation_hash: "h" };

  it("keeps one row per revision, deployment and operation, through running, failed and succeeded", () => {
    const store = new Store(":memory:");
    store.start_revision_evaluation(key, 7, 100);
    expect(store.revision_evaluation(1, "d", "h")).toMatchObject({ state: "running", job_id: 7, attempts: 0, started_epoch: 100, finished_epoch: null });
    expect(store.revision_evaluation_by_job(7)?.state).toBe("running");

    store.finish_revision_evaluation(key, { state: "failed", error: "broken", job_id: 7, counted: true, started_epoch: 100, finished_epoch: 110 });
    store.finish_revision_evaluation(key, { state: "failed", error: "unreachable", job_id: 8, counted: false, started_epoch: 120, finished_epoch: 130 });
    expect(store.revision_evaluation(1, "d", "h")).toMatchObject({ state: "failed", error: "unreachable", attempts: 1, job_id: 8 });

    store.finish_revision_evaluation(key, { state: "succeeded", out_path: "/nix/store/a", drv_path: "/nix/store/a.drv", job_id: 9, counted: false, started_epoch: 140, finished_epoch: 150 });
    expect(store.revision_evaluation(1, "d", "h")).toMatchObject({ state: "succeeded", out_path: "/nix/store/a", drv_path: "/nix/store/a.drv", error: null });
    expect(store.revision_evaluation(1, "d", "other")).toBeNull();
  });

  it("never lets a failure or a new start overwrite a success", () => {
    const store = new Store(":memory:");
    store.finish_revision_evaluation(key, { state: "succeeded", out_path: "/nix/store/a", job_id: 1, counted: false, started_epoch: 1, finished_epoch: 2 });
    store.start_revision_evaluation(key, 2, 3);
    store.finish_revision_evaluation(key, { state: "failed", error: "x", job_id: 2, counted: true, started_epoch: 3, finished_epoch: 4 });
    expect(store.revision_evaluation(1, "d", "h")).toMatchObject({ state: "succeeded", out_path: "/nix/store/a", job_id: 1, attempts: 0 });
  });

  it("forgets only a running row, lists a deployment's rows with their commits, and counts them per revision", () => {
    const store = new Store(":memory:");
    const first = place(store, "a", 1);
    const second = place(store, "b", 2);
    store.start_revision_evaluation({ revision_id: first, deployment_id: "d", operation_hash: "h" }, 5, 10);
    store.forget_running_evaluation(5);
    expect(store.revision_evaluation(first, "d", "h")).toBeNull();

    store.finish_revision_evaluation({ revision_id: first, deployment_id: "d", operation_hash: "h" }, { state: "succeeded", out_path: "/nix/store/a", job_id: null, counted: false, started_epoch: 10, finished_epoch: 11 });
    store.finish_revision_evaluation({ revision_id: second, deployment_id: "d", operation_hash: "h" }, { state: "failed", error: "x", job_id: null, counted: true, started_epoch: 20, finished_epoch: 21 });
    store.start_revision_evaluation({ revision_id: second, deployment_id: "e", operation_hash: "h" }, 6, 30);
    store.forget_running_evaluation(6 + 100);

    expect(store.revision_evaluations("d").map((row) => [row.commit, row.state])).toEqual([[commit("b"), "failed"], [commit("a"), "succeeded"]]);
    expect(store.latest_revision_evaluation("d", "h")?.revision_id).toBe(second);
    const counts = store.revisions("config").map((row) => [row.commit, row.evaluations_succeeded, row.evaluations_failed, row.evaluations_running]);
    expect(counts).toEqual([[commit("b"), 0, 1, 1], [commit("a"), 1, 0, 0]]);
  });

  it("drops a pruned revision's evaluations and the jobs pruned from its rows", () => {
    const store = new Store(":memory:");
    const gone = place(store, "a", 1);
    store.abandon_revisions_after("config", 0);
    store.finish_revision_evaluation({ revision_id: gone, deployment_id: "d", operation_hash: "h" }, { state: "succeeded", out_path: "/x", job_id: 99, counted: false, started_epoch: 1, finished_epoch: 2 });
    const limits = { before_epoch: clock.now + 10, kept_per_kind: 0, kept_events_per_owner: 0, kept_fleet_runs: 0, lasting_kinds: ["switch" as const] };
    const job = store.create_job({ deployment_id: "d", kind: "eval", command: "{}", agent: null, run_id: null, trigger: "t", started_epoch: 1 });
    store.finish_job(job, "succeeded", 0, null, 2);
    const kept = place(store, "b", 2);
    store.finish_revision_evaluation({ revision_id: kept, deployment_id: "d", operation_hash: "h" }, { state: "succeeded", out_path: "/y", job_id: job, counted: false, started_epoch: 1, finished_epoch: 2 });

    store.prune_jobs(limits, []);
    store.prune_revisions(limits);

    expect(store.revision_evaluation(gone, "d", "h")).toBeNull();
    expect(store.revision_evaluation(kept, "d", "h")?.job_id).toBeNull();
  });
});

// ── Due by absence ───────────────────────────────────────────────────────────

describe("evaluating per revision", () => {
  it("evaluates the target revision at its commit once, and not again on a timer", async () => {
    const harness = declared();
    const first = place(harness.store, "a", 1);

    const launched = await cycle(harness);
    expect(launched?.command).toContain(`github:owner/config?rev=${commit("a")}`);
    const job = harness.store.jobs({ kind: "eval" })[0]!;
    expect(job.revision_id).toBe(first);
    expect(harness.store.revision_evaluation_by_job(job.id)).toMatchObject({ state: "running", revision_id: first });
    expect(harness.deployment.due_for_evaluation()).toBe(false);

    harness.agent.end(launched!, eval_output(result(0, `${target_closure}\n`), metadata({ revision: commit("a") }), marker_token_of(launched!.operation)), 0);
    await cycle(harness);

    expect(harness.store.revision_evaluation_by_job(job.id)).toMatchObject({ state: "succeeded", out_path: target_closure });
    expect(harness.deployment.evaluation()).toMatchObject({ target: target_closure, flake_revision: commit("a") });
    clock.now += 3 * 86_400;
    expect(harness.deployment.due_for_evaluation()).toBe(false);
    expect(await cycle(harness)).toBeUndefined();
  });

  it("evaluates a new revision as soon as it is recorded, and takes its system as the target", async () => {
    const harness = declared();
    place(harness.store, "a", 1);
    await evaluate(harness, commit("a"));

    place(harness.store, "b", 2);
    expect(harness.deployment.due_for_evaluation()).toBe(true);
    const launched = await evaluate(harness, commit("b"), result(0, `${newer_closure}\n`));

    expect(launched?.command).toContain(`rev=${commit("b")}`);
    expect(harness.deployment.evaluation()).toMatchObject({ target: newer_closure, flake_revision: commit("b") });
    expect(harness.deployment.evaluations().evaluations.map((row) => [row.commit, row.state])).toEqual([[commit("b"), "succeeded"], [commit("a"), "succeeded"]]);
  });

  it("goes back to an older revision's system without evaluating again when a force push abandons the newer one", async () => {
    const harness = declared();
    place(harness.store, "a", 1);
    await evaluate(harness, commit("a"));
    place(harness.store, "b", 2);
    await evaluate(harness, commit("b"), result(0, `${newer_closure}\n`));

    harness.store.abandon_revisions_after("config", 1);
    expect(harness.deployment.due_for_evaluation()).toBe(false);
    expect(await cycle(harness)).toBeUndefined();

    expect(harness.deployment.evaluation()).toMatchObject({ target: target_closure, flake_revision: commit("a") });
    expect(harness.deployment.evaluations().target?.commit).toBe(commit("a"));
  });

  it("retries a failed revision after retry_interval, backing off, and stops after a few attempts", async () => {
    const harness = declared({ retry_interval: "10m" });
    place(harness.store, "a", 1);
    const broken = result(1, "", "error: broken");

    for (let attempt = 1; attempt <= evaluation_attempts; attempt += 1) {
      expect(await evaluate(harness, commit("a"), broken)).toBeDefined();
      const wait = 600 * 2 ** (attempt - 1);
      clock.now += wait - 1;
      expect(harness.deployment.due_for_evaluation()).toBe(false);
      clock.now += 1;
    }
    expect(harness.deployment.due_for_evaluation()).toBe(false);
    expect(harness.deployment.evaluations().evaluations[0]).toMatchObject({ state: "failed", attempts: evaluation_attempts, error: "error: broken" });

    // A newer revision, or someone asking, evaluates again.
    harness.deployment.request_evaluation();
    expect(harness.deployment.due_for_evaluation()).toBe(true);
    harness.deployment.force_eval = false;
    place(harness.store, "b", 2);
    expect(harness.deployment.due_for_evaluation()).toBe(true);
  });

  it("does not count an evaluation whose host never answered towards the cap", async () => {
    const harness = declared({ retry_interval: "10m" });
    place(harness.store, "a", 1);
    harness.agent.start_error = new (await import("../src/server/agents/agent.ts")).AgentError("No agent named 'host' is connected", true);

    await cycle(harness);

    expect(harness.deployment.evaluations().evaluations[0]).toMatchObject({ state: "failed", attempts: 0 });
    clock.now += 600;
    expect(harness.deployment.due_for_evaluation()).toBe(true);
  });

  it("evaluates again when a run fixed at the target read another commit", async () => {
    const harness = declared();
    const first = place(harness.store, "a", 1);
    await evaluate(harness, commit("c"));

    expect(harness.store.revision_evaluation(first, harness.deployment.id, harness.deployment.evaluations().operation_hash!)).toBeNull();
    expect(harness.deployment.due_for_evaluation()).toBe(true);
  });

  it("keeps the slow resync for a flake not declared, evaluating every eval_interval", async () => {
    const harness = make_deployment({ flake: "github:owner/config", configuration: "host", eval_interval: "1h" });
    await evaluate(harness, commit("a"));
    expect(harness.deployment.evaluations()).toMatchObject({ mode: "interval", target: null, operation_hash: null, evaluations: [] });

    clock.now += 3599;
    expect(harness.deployment.due_for_evaluation()).toBe(false);
    clock.now += 1;
    expect(harness.deployment.due_for_evaluation()).toBe(true);
  });

  it("keeps the slow resync for a declared path: flake, while still keeping its evaluations", async () => {
    const store = new Store(":memory:");
    const local = new Map([["config", flake_settings({ id: "config", url: "path:/srv/config" })]]);
    const harness = make_deployment({ flake: "config", configuration: "host", eval_interval: "1h" }, { store, flakes: local, revisions: new RevisionRecorder({ store, now: () => clock.now }) });
    await evaluate(harness, commit("a"));

    expect(harness.deployment.evaluations()).toMatchObject({ mode: "interval", evaluations: [{ commit: commit("a"), state: "succeeded" }] });
    clock.now += 3600;
    expect(harness.deployment.due_for_evaluation()).toBe(true);
  });

  it("evaluates a pinned deployment once at its pin", async () => {
    const harness = declared({ pin: commit("d") });
    place(harness.store, "a", 1);

    const launched = await evaluate(harness, commit("d"));

    expect(launched?.command).toContain(`rev=${commit("d")}`);
    expect(harness.deployment.evaluations().target?.commit).toBe(commit("d"));
    expect(harness.deployment.due_for_evaluation()).toBe(false);
  });

  it("asks for a new evaluation of the same revision when what it evaluates changes", async () => {
    const harness = declared();
    place(harness.store, "a", 1);
    await evaluate(harness, commit("a"));

    harness.deployment.settings = { ...harness.deployment.settings, eval_timeout: harness.deployment.settings.eval_timeout + 60 };

    expect(harness.deployment.due_for_evaluation()).toBe(true);
  });
});

// ── A cache evaluating for the deployment ────────────────────────────────────

describe("a cache's check", () => {
  it("keeps the system it found as the deployment's evaluation of the revision it read", async () => {
    const store = new Store(":memory:");
    const agent = new FakeAgent();
    const cache = new Cache(cache_settings({ id: "fleet", flake: "config", configurations: ["host"], cache_url: "https://cache.example/fleet/", info_url: false }, 0, flakes), {
      store, agents: new AgentPool("host", agent), now: () => clock.now,
    });
    const harness = make_deployment({ flake: "config", configuration: "host", cache: "fleet" }, { store, agent, caches: [cache], flakes });
    const revision = place(store, "a", 1);
    const check = store.create_job({ deployment_id: "fleet", kind: "check", command: "{}", agent: null, run_id: null, trigger: "t", started_epoch: clock.now, revision_id: revision });
    store.finish_job(check, "succeeded", 0, null, clock.now);
    store.save_cache_reading("fleet", {
      status: "online", checked_epoch: clock.now, messages: [], revision: commit("a"), rows: [{ name: "host", target: target_closure, eval_error: null, host: null }],
      build_all: null, evaluated_epoch: clock.now, flake: null, checked_by: check,
    });

    harness.agent.probe_result = (await import("./fake_agent.ts")).probe();
    await harness.deployment.cycle();

    expect(harness.deployment.evaluations().evaluations).toMatchObject([{ commit: commit("a"), state: "succeeded", out_path: target_closure, job_id: check }]);
    expect(harness.deployment.due_for_evaluation()).toBe(false);
  });
});
