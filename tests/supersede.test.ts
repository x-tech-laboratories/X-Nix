import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { AgentPool } from "../src/server/agents/agent.ts";
import { Cache } from "../src/server/cache.ts";
import { cache_settings, flake_settings } from "../src/server/config.ts";
import type { Deployment } from "../src/server/deployment.ts";
import type { DeploymentCore } from "../src/server/deployment/core.ts";
import { evaluated_operation, operation_hash, target_revision } from "../src/server/deployment/targets.ts";
import { RevisionRecorder } from "../src/server/revisions.ts";
import { Store } from "../src/server/store.ts";
import { chain_verdict, job_revision, note_stopped } from "../src/server/supersede.ts";
import { marker_token_of, switch_mark } from "../src/shared/operations.ts";
import { announcement, clock, cycle, eval_output, FakeAgent, make_deployment, mark_line, metadata, newer_closure, probe, result, target_closure, type Harness } from "./fake_agent.ts";

const commit = (letter: string) => letter.repeat(40);
const reason = (letter: string) => `Superseded by revision ${commit(letter).slice(0, 12)}`;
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

// Ends the evaluation the last cycle launched with `system` at revision `letter`, then cycles once more to fold it in.
async function finish_evaluation(harness: Harness, launched: Awaited<ReturnType<typeof cycle>>, letter: string, system: string | null) {
  const evaluation = system === null ? result(1, "", "error: broken") : result(0, `${system}\n`);
  harness.agent.end(launched!, eval_output(evaluation, metadata({ revision: commit(letter) }), marker_token_of(launched!.operation)), system === null ? 1 : 0);
  await harness.deployment.cycle();
}

// Evaluates revision `letter` to `system`: the cycle that folds it in may start the system's build.
async function evaluate(harness: Harness, letter: string, system: string | null = target_closure) {
  await finish_evaluation(harness, await cycle(harness), letter, system);
}

// A deployment at revision a, evaluated to target_closure, whose build absence started a Build of it.
async function building(values: Record<string, unknown> = {}, existing: Parameters<typeof make_deployment>[1] = {}) {
  const harness = declared(values, existing);
  place(harness.store, "a", 1);
  await evaluate(harness, "a");
  const build = harness.deployment.running_job()!;
  expect(build).toMatchObject({ kind: "build", trigger: "revision" });
  clock.now += 60;
  return { ...harness, build };
}

const run_of = (harness: { agent: FakeAgent; store: Store }, job_id: number) => {
  const run_id = harness.store.job(job_id)!.run_id;
  return harness.agent.long_runs.find((run) => run.run_id === run_id)!;
};
const events_of = (harness: Harness) => harness.store.events(harness.deployment.id).map((event) => event.message);

// ── Rule 1: evaluations ──────────────────────────────────────────────────────

describe("an evaluation of an older revision", () => {
  it("is stopped at once and the new revision evaluated in its place", async () => {
    const harness = declared();
    const a = place(harness.store, "a", 1);
    await harness.deployment.cycle();
    const old = harness.store.running_job(harness.deployment.id, ["eval"])!;
    expect(old.revision_id).toBe(a);
    clock.now += 60;

    const b = place(harness.store, "b", 2);
    await harness.deployment.cycle();

    expect(harness.store.job(old.id)).toMatchObject({ state: "superseded", error: reason("b") });
    expect(harness.store.job_from(old.id, 0, 0)!.superseded_by).toMatchObject({ id: b, commit: commit("b") });
    expect(harness.store.revision_evaluation(a, harness.deployment.id, harness.deployment.evaluations().operation_hash!)).toBeNull();
    expect(harness.store.running_job(harness.deployment.id, ["eval"])).toMatchObject({ revision_id: b });
  });
});

// ── Rule 2: builds ───────────────────────────────────────────────────────────

describe("a Build of an older revision", () => {
  it("waits for the new revision's evaluation, which runs beside it, and is stopped once that names another system", async () => {
    const harness = await building();
    place(harness.store, "b", 2);
    const launched = await cycle(harness);
    // The evaluation of b runs beside the build, which waits for it.
    expect(launched).toBeDefined();
    expect(harness.store.job(harness.build.id)!.state).toBe("running");

    await finish_evaluation(harness, launched, "b", newer_closure);

    expect(run_of(harness, harness.build.id).stopped).toBe(true);
    expect(harness.store.job(harness.build.id)).toMatchObject({ state: "superseded", error: reason("b") });
    expect(harness.store.job_from(harness.build.id, 0, 0)!.superseded_by?.commit).toBe(commit("b"));
    // Nothing remembers the stopped Build: the new revision's build absence builds its own system.
    await harness.deployment.cycle();
    const again = harness.deployment.running_job()!;
    expect(again).toMatchObject({ kind: "build", trigger: "revision" });
    expect(harness.store.system_builds_of_job(again.id).map((row) => row.out_path)).toEqual([newer_closure]);
  });

  it("runs on when the new revision builds the same system", async () => {
    const harness = await building();
    place(harness.store, "b", 2);
    await evaluate(harness, "b", target_closure);
    await harness.deployment.cycle();

    expect(harness.store.job(harness.build.id)!.state).toBe("running");
    expect(events_of(harness).filter((message) => message === `Job #${harness.build.id} (build) runs on: ${harness.deployment.settings.name} still targets ${target_closure}`)).toHaveLength(1);
  });

  it("runs on when the new revision's evaluation fails", async () => {
    const harness = await building();
    place(harness.store, "b", 2);
    await evaluate(harness, "b", null);

    expect(harness.store.job(harness.build.id)!.state).toBe("running");
    expect(events_of(harness)).toContain(`Job #${harness.build.id} (build) runs on: the evaluation of ${harness.deployment.settings.name} at revision ${commit("b").slice(0, 12)} failed`);
  });

  it("is never stopped with cancel_superseded off, though the new revision is still evaluated beside it", async () => {
    const harness = await building({ cancel_superseded: false });
    place(harness.store, "b", 2);
    const launched = await cycle(harness);
    expect(launched).toBeDefined();
    await finish_evaluation(harness, launched, "b", newer_closure);

    expect(harness.store.job(harness.build.id)!.state).toBe("running");
    expect(harness.deployment.evaluation().target).toBe(newer_closure);
  });

  it("is never stopped on a pinned deployment", async () => {
    const harness = await building({ pin: commit("a") });
    place(harness.store, "b", 2);
    await harness.deployment.cycle();
    await harness.deployment.cycle();

    expect(harness.store.job(harness.build.id)!.state).toBe("running");
    expect(target_revision(harness.deployment)?.commit).toBe(commit("a"));
  });

  it("shared by two deployments waits for both evaluations, and runs on while the other still targets its system", async () => {
    const store = new Store(":memory:");
    const agent = new FakeAgent();
    let siblings: Deployment[] = [];
    const first = declared({}, { store, agent, siblings: () => siblings });
    const second = declared({ id: "other-deploy" }, { store, agent, siblings: () => siblings });
    siblings = [first.deployment, second.deployment];
    place(store, "a", 1);
    await evaluate(second, "a");
    // The second's own Build of the same system waits for the first's.
    store.finish_system_build(target_closure, "elsewhere", { state: "failed", job_id: null, started_epoch: clock.now, finished_epoch: clock.now });
    await evaluate(first, "a");
    const build = first.deployment.running_job() ?? second.deployment.running_job()!;
    const owner = build.deployment_id === first.deployment.id ? first : second;
    const other = owner === first ? second : first;
    clock.now += 60;

    place(store, "b", 2);
    await evaluate(owner, "b", newer_closure);
    // The other deployment's evaluation of b has not ended, so the build waits for it.
    expect(store.job(build.id)!.state).toBe("running");

    await evaluate(other, "b", target_closure);
    await owner.deployment.cycle();
    expect(store.job(build.id)!.state).toBe("running");
    expect(events_of(owner)).toContain(`Job #${build.id} (build) runs on: ${other.deployment.settings.name} still targets ${target_closure}`);
  });
});

// ── Rule 3: switches ─────────────────────────────────────────────────────────

describe("a switch of an older revision", () => {
  // A deployment at revision a that builds on another host, whose system that host has built, so nothing builds it by itself.
  async function with_builder(values: Record<string, unknown> = {}) {
    const harness = declared({ build_agent: ["builder"], cache_url: "https://cache.example/fleet/", ...values });
    const builder = new FakeAgent();
    harness.agents.add("builder", builder);
    harness.store.finish_system_build(target_closure, "builder", { state: "succeeded", job_id: null, started_epoch: clock.now, finished_epoch: clock.now });
    place(harness.store, "a", 1);
    await evaluate(harness, "a");
    expect(harness.deployment.running_job()).toBeNull();
    return { ...harness, builder };
  }

  for (const trigger of ["automatic", "fleet #3"]) {
    it(`still building, started by ${trigger === "automatic" ? "an automatic switch" : "a fleet run"}, ends with its build once the new revision names another system`, async () => {
      const harness = await with_builder();
      const outcome = await harness.deployment.act("switch", trigger);
      const build_job = harness.deployment.evaluation().switch_wait!.step_job_id!;
      clock.now += 60;
      place(harness.store, "b", 2);

      await evaluate(harness, "b", newer_closure);

      expect(harness.store.job(outcome.job_id!)).toMatchObject({ state: "superseded", error: `${reason("b")} before its build finished` });
      expect(harness.store.job_from(outcome.job_id!, 0, 0)!.superseded_by?.commit).toBe(commit("b"));
      expect(harness.store.job(build_job)).toMatchObject({ state: "superseded", error: reason("b") });
      expect(harness.deployment.evaluation().switch_wait).toBeUndefined();
      expect(harness.deployment.evaluation().switch_failure).toBeUndefined();
    });
  }

  it("still building runs on when the new revision names the same system", async () => {
    const harness = await with_builder();
    const outcome = await harness.deployment.act("switch", "automatic");
    clock.now += 60;
    place(harness.store, "b", 2);

    await evaluate(harness, "b", target_closure);

    expect(harness.store.job(outcome.job_id!)!.state).toBe("running");
    expect(events_of(harness)).toContain(`Job #${outcome.job_id} (switch) runs on: revision ${commit("b").slice(0, 12)} builds the same system`);
    // The switch keeps the target it was started for until its own run starts.
    expect(harness.deployment.evaluation().target).toBe(target_closure);
  });

  it("someone asked for is never stopped, nor the build it waits on", async () => {
    const harness = await with_builder();
    const outcome = await harness.deployment.act("switch");
    const build_job = harness.deployment.evaluation().switch_wait!.step_job_id!;
    clock.now += 60;
    place(harness.store, "b", 2);

    await evaluate(harness, "b", newer_closure);

    expect(harness.store.job(outcome.job_id!)!.state).toBe("running");
    expect(harness.store.job(build_job)!.state).toBe("running");
    expect(events_of(harness)).toContain(`Job #${build_job} (build) runs on: the switch #${outcome.job_id} of ${harness.deployment.settings.name} waits on it`);
  });

  // A deployment at revision a running an automatic switch of its own on the host, whose run printed these phases.
  async function switching(phases: string[], trigger = "automatic") {
    const harness = declared();
    harness.store.finish_system_build(target_closure, "host", { state: "succeeded", job_id: null, started_epoch: clock.now, finished_epoch: clock.now });
    place(harness.store, "a", 1);
    await evaluate(harness, "a");
    const outcome = await harness.deployment.act("switch", trigger);
    const run = run_of(harness, outcome.job_id!);
    harness.agent.write(run, announcement(run.operation) + phases.map((phase) => mark_line(run.operation, switch_mark, phase)).join(""));
    clock.now += 60;
    place(harness.store, "b", 2);
    return { ...harness, job_id: outcome.job_id!, run };
  }

  it("whose own run is still in its build phase is stopped through its agent once the new revision names another system", async () => {
    const harness = await switching(["phase build", "phase pre-switch-checks", "phase fetch"]);
    // The new revision is evaluated beside the building switch.
    await evaluate(harness, "b", newer_closure);

    const asked = harness.agent.operations.find((operation) => operation.kind === "stop_switch");
    expect(asked).toMatchObject({ kind: "stop_switch", token: marker_token_of(harness.run.operation) });
    expect(harness.run.stopped).toBe(true);
    expect(harness.store.job(harness.job_id)).toMatchObject({ state: "superseded", error: reason("b") });
    expect(harness.store.host_deployments(harness.deployment.id, 1)[0]).toMatchObject({ state: "failed", reason: reason("b") });
  });

  it("in its build phase runs on when its agent says it has begun to change the host", async () => {
    const harness = await switching(["phase build"]);
    harness.agent.answers.push(["stop_switch", result(1, "", "The switch has begun to change the host, so it is not stopped")]);
    await evaluate(harness, "b", newer_closure);

    expect(harness.run.stopped).toBe(false);
    expect(harness.store.job(harness.job_id)!.state).toBe("running");
    expect(events_of(harness)).toContain(`Switch #${harness.job_id} was not stopped: it had begun to change the host`);
  });

  for (const [what, phases] of [
    ["from an agent that never says it is building", []],
    ["past its build phase", ["phase build", "phase fetch", "phase watch"]],
    ["that has activated", ["phase build", "phase switch", "activated"]],
  ] as const) {
    it(`${what} is never stopped, as its activation may have begun`, async () => {
      const harness = await switching([...phases]);
      await harness.deployment.cycle();
      await harness.deployment.cycle();

      expect(harness.agent.operations.some((operation) => operation.kind === "stop_switch")).toBe(false);
      expect(harness.run.stopped).toBe(false);
      expect(harness.store.job(harness.job_id)!.state).toBe("running");
    });
  }

  it("in its build phase is never stopped when someone asked for it", async () => {
    const harness = await switching(["phase build"], "manual");
    await evaluate(harness, "b", newer_closure);

    expect(harness.run.stopped).toBe(false);
    expect(harness.store.job(harness.job_id)!.state).toBe("running");
  });
});

// ── Rule 5: max_supersede_delay ──────────────────────────────────────────────

describe("max_supersede_delay", () => {
  it("lets the job of a chain that reached it run to its end, kept in the store across a restart", () => {
    const folder = mkdtempSync(join(tmpdir(), "x-nix-supersede-"));
    try {
      const path = join(folder, "state.db");
      let store = new Store(path);
      const job = (started_epoch: number) => store.job(store.create_job({ deployment_id: "d", kind: "build", command: "{}", agent: null, run_id: null, trigger: "t", started_epoch, revision_id: 1 }))!;
      const first = job(clock.now - 100);
      expect(chain_verdict(store, "config", first, 60, clock.now - 90)).toBe("stop");
      note_stopped(store, "config", first, 60, clock.now - 90);
      const second = job(clock.now - 80);
      store.close();

      // The server restarts: the chain still started with the first job.
      store = new Store(path);
      expect(chain_verdict(store, "config", second, 60, clock.now)).toBe("limit");
      store.close();
      store = new Store(path);
      expect(chain_verdict(store, "config", second, 60, clock.now)).toBe("kept");
      expect(store.supersede_chain("config", "build")).toMatchObject({ kept_job_id: second.id, kept_revision_id: 1, since_epoch: null });
      // A job after a quiet spell starts a chain afresh.
      expect(chain_verdict(store, "config", job(clock.now - 10), 60, clock.now)).toBe("stop");
      store.close();
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it("keeps a Build once reached, and an automatic deployment targets its revision until its host runs that system, then catches up", async () => {
    const harness = await building({ max_supersede_delay: "1m", auto_switch: true });
    clock.now += 60;
    const b = place(harness.store, "b", 2);
    await evaluate(harness, "b", newer_closure);

    expect(harness.store.job(harness.build.id)!.state).toBe("running");
    expect(events_of(harness)).toContain(`Job #${harness.build.id} (build) runs to its end: newer revisions have superseded its kind for 1 minute`);
    // The kept build's revision is deployed first: once it is built, it is the target.
    harness.agent.end(run_of(harness, harness.build.id), `${target_closure}\n`, 0);
    await harness.deployment.cycle();
    await harness.deployment.cycle();
    expect(harness.store.system_build(target_closure, "host")?.state).toBe("succeeded");
    expect(target_revision(harness.deployment)?.commit).toBe(commit("a"));
    expect(harness.deployment.evaluation().target).toBe(target_closure);

    // Once the host runs it, the deployment catches up with b.
    harness.agent.probe_result = probe({ current: target_closure });
    await harness.deployment.cycle();
    expect(target_revision(harness.deployment)?.id).toBe(b);
  });

  it("lands nothing for a deployment that does not switch automatically, or once the kept build failed", async () => {
    const harness = await building({ max_supersede_delay: "1m" });
    clock.now += 60;
    const b = place(harness.store, "b", 2);
    await evaluate(harness, "b", newer_closure);
    expect(harness.store.job(harness.build.id)!.state).toBe("running");
    expect(target_revision(harness.deployment)?.id).toBe(b);

    const automatic = declared({ auto_switch: true }, { store: harness.store, agent: harness.agent });
    harness.store.finish_revision_evaluation(
      { revision_id: harness.build.revision_id!, deployment_id: automatic.deployment.id, operation_hash: operation_hash(evaluated_operation(automatic.deployment)) },
      { state: "succeeded", out_path: target_closure, job_id: null, counted: false, started_epoch: clock.now, finished_epoch: clock.now },
    );
    expect(target_revision(automatic.deployment)?.commit).toBe(commit("a"));
    harness.store.end_system_builds_of_job(harness.build.id, "failed", "broke", clock.now);
    expect(target_revision(automatic.deployment)?.id).toBe(b);
  });
});

// ── Caches ───────────────────────────────────────────────────────────────────

describe("superseding a cache's jobs", () => {
  // A cache of the declared flake "config" serving one deployment, with a job of `kind` the cache runs at revision a.
  async function serving(kind: "build-target" | "build-all" | "push" | "collect", values: Record<string, unknown> = {}, deployment_values: Record<string, unknown> = { cache_url: "https://cache.example/fleet/" }) {
    const store = new Store(":memory:");
    const agent = new FakeAgent();
    let deployments: DeploymentCore[] = [];
    const { under_build_all, ...cache_values } = values;
    const cache = new Cache(cache_settings({ id: "fleet", flake: "config", configurations: ["host"], cache_url: "https://cache.example/fleet/", info_url: false, push_command: "attic push fleet", ...cache_values }, 0, flakes), {
      store, agents: new AgentPool("host", agent), now: () => clock.now, deployments: () => deployments,
    });
    const harness = declared(deployment_values, { store, agent, caches: [cache] });
    deployments = [harness.deployment];
    const hash = harness.deployment.evaluations().operation_hash!;
    const revision = (letter: string, position: number, out_path: string | null) => {
      const id = place(store, letter, position);
      if (out_path !== null) store.finish_revision_evaluation({ revision_id: id, deployment_id: harness.deployment.id, operation_hash: hash }, { state: "succeeded", out_path, job_id: null, counted: false, started_epoch: clock.now, finished_epoch: clock.now });
      return id;
    };
    const a = revision("a", 1, target_closure);
    // A Build all with no run of its own, whose child the job is, for a job of a Build all.
    const parent = under_build_all === true
      ? store.create_job({ deployment_id: "fleet", kind: "build-all", command: "{}", agent: null, run_id: null, trigger: "manual", started_epoch: clock.now, revision_id: a })
      : null;
    const id = store.create_job({
      deployment_id: "fleet", kind, command: JSON.stringify({ kind: "cache_build", target: { name: "host" } }), agent: null, run_id: "cache-run", trigger: "manual", started_epoch: clock.now,
      revision_id: a, parent_job_id: parent,
    });
    await agent.start("cache-run", { kind: "probe" } as never);
    if (kind === "push") store.set_cache_entry("fleet", target_closure, "pushing", id, clock.now);
    else if (kind !== "collect") store.start_system_build(target_closure, "host", null, id, clock.now);
    clock.now += 60;
    return { cache, store, agent, harness, hash, revision, id, parent };
  }

  it("judges each Build of a Build all on its own, never the Build all, which ends once its superseded Build has", async () => {
    const setup = await serving("build-target", { under_build_all: true });
    setup.revision("b", 2, newer_closure);
    await setup.cache.cycle();

    expect(setup.store.job(setup.id)).toMatchObject({ state: "superseded", error: reason("b") });
    await setup.cache.cycle();
    expect(setup.store.job(setup.parent!)).toMatchObject({ state: "succeeded", progress: "0 of 1 targets built (superseded: host)" });
    expect(setup.cache.reading()?.build_all?.results).toEqual([{ name: "host", result: "superseded", seconds: 60, job_id: setup.id }]);
  });

  it("keeps a build until the new revision is evaluated, then stops it once its system is no target, starting nothing again itself", async () => {
    const setup = await serving("build-target");
    const b = setup.revision("b", 2, null);
    await setup.cache.cycle();
    expect(setup.store.job(setup.id)!.state).toBe("running");

    setup.store.finish_revision_evaluation({ revision_id: b, deployment_id: setup.harness.deployment.id, operation_hash: setup.hash }, {
      state: "succeeded", out_path: newer_closure, job_id: null, counted: false, started_epoch: clock.now, finished_epoch: clock.now,
    });
    await setup.cache.cycle();

    expect(setup.store.job(setup.id)).toMatchObject({ state: "superseded", error: reason("b") });
    expect(setup.store.system_build(target_closure, "host")).toBeNull();
    expect(setup.cache.running_job()?.kind).not.toBe("build-target");
  });

  it("lets a build run on when the new revision builds the same system, or its evaluation failed", async () => {
    const same = await serving("build-all");
    same.revision("b", 2, target_closure);
    await same.cache.cycle();
    expect(same.store.job(same.id)!.state).toBe("running");
    expect(same.store.events("fleet").map((event) => event.message)).toContain(`Job #${same.id} (build-all) runs on: ${same.harness.deployment.settings.name} still targets ${target_closure}`);

    const failed = await serving("build-all");
    const b = failed.revision("b", 2, null);
    failed.store.finish_revision_evaluation({ revision_id: b, deployment_id: failed.harness.deployment.id, operation_hash: failed.hash }, {
      state: "failed", error: "boom", job_id: null, counted: true, started_epoch: clock.now, finished_epoch: clock.now,
    });
    await failed.cache.cycle();
    expect(failed.store.job(failed.id)!.state).toBe("running");
  });

  it("lets a build of one of the cache's own targets run on, as no evaluation names it", async () => {
    const setup = await serving("build-target");
    setup.store.forget_running_system_builds(setup.id);
    setup.store.start_system_build("/nix/store/kkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkk-kernel", "host", null, setup.id, clock.now);
    setup.revision("b", 2, newer_closure);
    await setup.cache.cycle();

    expect(setup.store.job(setup.id)!.state).toBe("running");
    expect(setup.store.events("fleet").map((event) => event.message)).toContain(`Job #${setup.id} (build-target) runs on: it builds a target no deployment evaluates`);
  });

  it("stops a push of a system that is no target any more, its entry unknown until a check, and keeps one still a target", async () => {
    const stale = await serving("push");
    stale.revision("b", 2, newer_closure);
    await stale.cache.cycle();
    expect(stale.store.job(stale.id)).toMatchObject({ state: "superseded", error: reason("b") });
    expect(stale.store.cache_entry("fleet", target_closure)?.state).toBe("unknown");

    const needed = await serving("push");
    needed.revision("b", 2, target_closure);
    await needed.cache.cycle();
    expect(needed.store.job(needed.id)!.state).toBe("running");
  });

  it("never stops a collection, nor anything with cancel_superseded off", async () => {
    const collecting = await serving("collect");
    collecting.revision("b", 2, newer_closure);
    await collecting.cache.cycle();
    expect(collecting.store.job(collecting.id)!.state).toBe("running");

    const off = await serving("build-all", { cancel_superseded: false });
    off.revision("b", 2, newer_closure);
    await off.cache.cycle();
    expect(off.store.job(off.id)!.state).toBe("running");
  });

  it("stops a check that started before the new revision was seen, and checks again at once, naming the update as its parent", async () => {
    const store = new Store(":memory:");
    const agent = new FakeAgent();
    const cache = new Cache(cache_settings({ id: "fleet", flake: "config", configurations: ["host"], cache_url: "https://cache.example/fleet/", info_url: false }, 0, flakes), {
      store, agents: new AgentPool("host", agent), now: () => clock.now,
    });
    place(store, "a", 1);
    await cache.cycle();
    const old = cache.running_job()!;
    expect(old.kind).toBe("check");
    clock.now += 60;

    // What an update's merge does to every cache naming the flake: ask for a check and cycle at once.
    place(store, "b", 2);
    cache.request_check(7);
    await cache.cycle();

    expect(store.job(old.id)).toMatchObject({ state: "superseded", error: reason("b") });
    expect(cache.running_job()).toMatchObject({ kind: "check", parent_job_id: 7 });
  });

  it("whose check evaluates its deployments does not deadlock: the deployment evaluates the new revision itself while the cache builds", async () => {
    const setup = await serving("build-all", {}, { cache: "fleet" });
    const d = setup.harness.deployment;
    expect(d.evaluating_cache()?.cache).toBe(setup.cache);
    setup.revision("b", 2, null);

    // The cache cannot check while it builds, so the deployment evaluates b on its own.
    expect(d.evaluating_cache()).toBeNull();
    const launched = await cycle(setup.harness);
    expect(launched).toBeDefined();
    await finish_evaluation(setup.harness, launched, "b", newer_closure);
    await setup.cache.cycle();

    expect(setup.store.job(setup.id)).toMatchObject({ state: "superseded", error: reason("b") });
    // With the target evaluated and the cache free, its check evaluates the deployment again.
    expect(d.evaluating_cache()?.cache).toBe(setup.cache);
  });
});

describe("job_revision", () => {
  it("reads the commit a pinned flake names, and null for a branch head", () => {
    expect(job_revision(JSON.stringify({ flake: `github:o/r?rev=${commit("a")}` }))).toBe(commit("a"));
    expect(job_revision(JSON.stringify({ flake: "github:o/r" }))).toBeNull();
  });
});
