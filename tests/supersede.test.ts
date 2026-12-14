import { describe, expect, it } from "vitest";

import { AgentPool } from "../src/server/agents/agent.ts";
import { Cache } from "../src/server/cache.ts";
import { cache_settings } from "../src/server/config.ts";
import { Store, type Job } from "../src/server/store.ts";
import { job_revision, Supersessions } from "../src/server/supersede.ts";
import { clock, collect, FakeAgent, make_deployment, metadata, newer_closure, result, target_closure, type Harness } from "./fake_agent.ts";

const older = "a".repeat(40);
const newer = "b".repeat(40);
const reason = `Superseded by revision ${newer.slice(0, 12)}`;

function job(values: Partial<Job> = {}): Job {
  return { id: 1, deployment_id: "d", kind: "build", command: "{}", agent: null, run_id: "r", trigger: "manual", started_epoch: clock.now, ...values } as Job;
}

// The fake run that follows a job.
function run_of(harness: { agent: FakeAgent; store: Store }, job_id: number) {
  const run_id = harness.store.job(job_id)!.run_id;
  return harness.agent.long_runs.find((run) => run.run_id === run_id)!;
}

// A deployment whose flake was evaluated, with nothing running.
async function evaluated_deployment(values: Record<string, unknown> = {}): Promise<Harness> {
  const harness = make_deployment(values);
  await collect(harness);
  return harness;
}

// ── Revisions and chains ─────────────────────────────────────────────────────

describe("job_revision", () => {
  it("reads the commit a pinned flake names, and null for a branch head", () => {
    expect(job_revision(JSON.stringify({ flake: `github:o/r?rev=${older}` }))).toBe(older);
    expect(job_revision(JSON.stringify({ flake: "github:o/r" }))).toBeNull();
  });
});

describe("Supersessions", () => {
  it("stops a job at an older revision, and leaves one at the new revision or started this second", () => {
    const chains = new Supersessions();
    expect(chains.verdict(job({ started_epoch: clock.now - 60 }), newer, 1800, clock.now)).toBe("stop");
    expect(chains.verdict(job({ command: `{"flake":"github:o/r?rev=${newer}"}`, started_epoch: clock.now - 60 }), newer, 1800, clock.now)).toBe("current");
    expect(chains.verdict(job({ started_epoch: clock.now }), newer, 1800, clock.now)).toBe("current");
  });

  it("keeps the job running once its kind has been superseded for max_delay, then starts a fresh chain", () => {
    const chains = new Supersessions();
    chains.stopped(job({ id: 1, started_epoch: clock.now - 100 }), clock.now - 90);
    const second = job({ id: 2, started_epoch: clock.now - 80 });
    expect(chains.verdict(second, newer, 60, clock.now)).toBe("limit");
    expect(chains.verdict(second, newer, 60, clock.now)).toBe("kept");
    expect(chains.verdict(job({ id: 3, started_epoch: clock.now - 10 }), newer, 60, clock.now)).toBe("stop");
  });

  it("starts a chain afresh after a quiet spell", () => {
    const chains = new Supersessions();
    chains.stopped(job({ id: 1, started_epoch: clock.now - 5000 }), clock.now - 4990);
    expect(chains.verdict(job({ id: 2, started_epoch: clock.now - 10 }), newer, 60, clock.now)).toBe("stop");
  });
});

// ── Deployments ──────────────────────────────────────────────────────────────

describe("superseding a deployment's jobs", () => {
  it("keeps a Build until the newer revision is evaluated beside it, stops it when the system changed, and builds again", async () => {
    const harness = await evaluated_deployment();
    const outcome = await harness.deployment.act("build");
    const run = run_of(harness, outcome.job_id!);
    clock.now += 60;

    await harness.deployment.supersede(newer);

    expect(run.stopped).toBe(false);
    expect(harness.deployment.evaluation().superseding).toMatchObject({ revision: newer, job_id: outcome.job_id, out_path: target_closure });

    await collect(harness, { evaluation: result(0, `${newer_closure}\n`), metadata: metadata({ revision: newer }) });

    expect(run.stopped).toBe(true);
    expect(harness.store.job(outcome.job_id!)).toMatchObject({ state: "failed", error: reason });
    expect(harness.deployment.evaluation().superseding).toBeUndefined();
    expect(harness.deployment.evaluation().superseded_build).toMatchObject({ trigger: "manual", revision: newer });

    await harness.deployment.cycle();

    const again = harness.deployment.running_job()!;
    expect(again).toMatchObject({ kind: "build", trigger: "manual" });
    expect(again.id).not.toBe(outcome.job_id);
    expect(harness.deployment.evaluation().superseded_build).toBeUndefined();
  });

  it("lets a Build run on when the newer revision builds the same system", async () => {
    const harness = await evaluated_deployment();
    const outcome = await harness.deployment.act("build");
    const run = run_of(harness, outcome.job_id!);
    clock.now += 60;

    await harness.deployment.supersede(newer);
    await collect(harness, { metadata: metadata({ revision: newer }) });

    expect(run.stopped).toBe(false);
    expect(harness.store.job(outcome.job_id!)!.state).toBe("running");
    expect(harness.deployment.evaluation().superseding).toBeUndefined();
    expect(harness.store.events(harness.deployment.id).map((event) => event.message)).toContain(`Job #${outcome.job_id} (build) runs on: revision ${newer.slice(0, 12)} builds the same system`);
  });

  it("lets a Build run on when the newer revision's evaluation fails", async () => {
    const harness = await evaluated_deployment();
    const outcome = await harness.deployment.act("build");
    clock.now += 60;

    await harness.deployment.supersede(newer);
    await collect(harness, { evaluation: result(1, "", "error: broken"), metadata: metadata({ revision: newer }) });

    expect(harness.store.job(outcome.job_id!)!.state).toBe("running");
    expect(harness.store.events(harness.deployment.id).map((event) => event.message)).toContain(`Job #${outcome.job_id} (build) runs on: the evaluation of revision ${newer.slice(0, 12)} failed`);
  });

  it("forgets the wait once the Build ends before the newer revision is evaluated", async () => {
    const harness = await evaluated_deployment();
    const outcome = await harness.deployment.act("build");
    clock.now += 60;
    await harness.deployment.supersede(newer);
    harness.agent.end(run_of(harness, outcome.job_id!), "", 0);

    await harness.deployment.cycle();
    await harness.deployment.cycle();

    expect(harness.deployment.evaluation().superseding).toBeUndefined();
  });

  it("leaves a Build alone with cancel_superseded off", async () => {
    const harness = await evaluated_deployment({ cancel_superseded: false });
    const outcome = await harness.deployment.act("build");
    clock.now += 60;

    await harness.deployment.supersede(newer);

    expect(run_of(harness, outcome.job_id!).stopped).toBe(false);
    expect(harness.store.job(outcome.job_id!)!.state).toBe("running");
  });

  it("leaves a Build a fleet run started alone", async () => {
    const harness = await evaluated_deployment();
    const outcome = await harness.deployment.act("build", "fleet #3");
    clock.now += 60;

    await harness.deployment.supersede(newer);

    expect(harness.store.job(outcome.job_id!)!.state).toBe("running");
  });

  it("never stops a switch", async () => {
    const harness = await evaluated_deployment();
    const outcome = await harness.deployment.act("switch");
    clock.now += 60;

    await harness.deployment.supersede(newer);

    expect(run_of(harness, outcome.job_id!).stopped).toBe(false);
    expect(harness.store.job(outcome.job_id!)!.state).toBe("running");
  });

  it("stops a running evaluation and evaluates again", async () => {
    const harness = make_deployment();
    await harness.deployment.cycle();
    const evaluating = harness.store.running_job(harness.deployment.id, ["eval"])!;
    clock.now += 60;

    await harness.deployment.supersede(newer);

    expect(harness.store.job(evaluating.id)).toMatchObject({ state: "failed", error: reason });
    expect(harness.deployment.due_for_evaluation()).toBe(true);
    expect(harness.deployment.evaluation().eval_error).toBeNull();
  });
});

// ── Switches building elsewhere ──────────────────────────────────────────────

describe("superseding a switch still building", () => {
  function with_builder() {
    const store = new Store(":memory:");
    const agent = new FakeAgent();
    const cache = new Cache(cache_settings({ id: "fleet", name: "Fleet", host: "builder", flake: "/etc/nixos", configurations: ["host"], cache_url: "https://cache.example/fleet/", info_url: false }), {
      store, agents: new AgentPool("host", agent), now: () => clock.now,
    });
    const harness = make_deployment({ configuration: "host", cache: "fleet" }, { store, agent, caches: [cache] });
    const builder = new FakeAgent();
    harness.agents.add("builder", builder);
    store.save_evaluation(harness.deployment.id, { ...store.evaluation<Record<string, unknown>>(harness.deployment.id), target: "/nix/store/x", evaluated_epoch: clock.now });
    return { ...harness, builder };
  }

  it("ends an automatic switch together with its build", async () => {
    const harness = with_builder();
    const outcome = await harness.deployment.act("switch", "automatic");
    const build_job = harness.deployment.evaluation().switch_wait!.step_job_id!;
    const build = harness.builder.last_run('"kind":"cache_build"')!;
    clock.now += 60;

    await harness.deployment.supersede(newer);
    expect(build.stopped).toBe(false);
    // The cache that evaluates for the deployment checks the newer revision, which names another system.
    harness.store.save_cache_reading("fleet", {
      status: "online", checked_epoch: clock.now, messages: [], revision: newer, rows: [{ name: "host", target: newer_closure, eval_error: null, host: null }],
      build_all: null, evaluated_epoch: clock.now, flake: null, checked_by: null,
    });
    await harness.deployment.cycle();

    expect(build.stopped).toBe(true);
    expect(harness.store.job(build_job)).toMatchObject({ state: "failed", error: reason });
    expect(harness.store.job(outcome.job_id!)).toMatchObject({ state: "failed", error: `${reason} before its build finished` });
    expect(harness.deployment.evaluation().switch_wait).toBeUndefined();
    expect(harness.deployment.evaluation().switch_failure).toBeUndefined();
  });

  it("leaves a switch someone asked for building", async () => {
    const harness = with_builder();
    const outcome = await harness.deployment.act("switch");
    const build = harness.builder.last_run('"kind":"cache_build"')!;
    clock.now += 60;

    await harness.deployment.supersede(newer);

    expect(build.stopped).toBe(false);
    expect(harness.store.job(outcome.job_id!)!.state).toBe("running");
  });
});

// ── Caches ───────────────────────────────────────────────────────────────────

describe("superseding a cache's jobs", () => {
  function make_cache(values: Record<string, unknown> = {}) {
    const store = new Store(":memory:");
    const agent = new FakeAgent();
    const settings = cache_settings({ id: "fleet", flake: "/etc/nixos", configurations: ["host"], cache_url: "https://cache.example/fleet/", info_url: false, push_command: "attic push fleet", ...values });
    const cache = new Cache(settings, { store, agents: new AgentPool("host", agent), now: () => clock.now });
    return { cache, agent, store };
  }

  it("stops Build all and starts it again from the new revision", async () => {
    const harness = make_cache();
    const outcome = await harness.cache.build_all();
    const run = run_of(harness, outcome.job_id!);
    clock.now += 60;

    await harness.cache.supersede(newer);

    expect(run.stopped).toBe(true);
    expect(harness.store.job(outcome.job_id!)).toMatchObject({ state: "failed", error: reason });
    const again = harness.cache.running_job()!;
    expect(again.kind).toBe("build-all");
    expect(again.id).not.toBe(outcome.job_id);
  });

  it("starts a build_pending Build all again as pending, remembering the new revision as built", async () => {
    const harness = make_cache({ build_pending: true });
    const id = harness.store.create_job({ deployment_id: "fleet", kind: "build-all", command: "{}", agent: null, run_id: "pending-run", trigger: "pending", started_epoch: clock.now });
    await harness.agent.start("pending-run", { kind: "probe" } as never);
    clock.now += 60;

    await harness.cache.supersede(newer);

    expect(harness.store.job(id)).toMatchObject({ state: "failed", error: reason });
    expect(harness.cache.running_job()).toMatchObject({ kind: "build-all", trigger: "pending" });
    expect(harness.store.evaluation<{ pending_build: string }>("fleet")?.pending_build).toBe(newer);
  });

  it("stops one target's build and builds that target again", async () => {
    const harness = make_cache();
    const outcome = await harness.cache.act("build", "host");
    clock.now += 60;

    await harness.cache.supersede(newer);

    expect(harness.store.job(outcome.job_id!)).toMatchObject({ state: "failed", error: reason });
    const again = harness.cache.running_job()!;
    expect(again.kind).toBe("build-target");
    expect(again.command).toContain('"name":"host"');
  });

  it("checks the new revision at once after a merged update stops the old check, the check naming the update as its parent", async () => {
    const harness = make_cache();
    await harness.cache.cycle();
    const old = harness.cache.running_job()!;
    expect(old.kind).toBe("check");
    clock.now += 60;

    // What an update's merge does to every cache naming the flake: ask for a check, stop what is stale, cycle at once.
    harness.cache.request_check(7);
    await harness.cache.supersede(newer);
    await harness.cache.cycle();

    expect(harness.store.job(old.id)).toMatchObject({ state: "failed", error: reason });
    expect(harness.cache.running_job()).toMatchObject({ kind: "check", parent_job_id: 7 });
  });

  it("never stops a push", async () => {
    const harness = make_cache();
    const id = harness.store.create_job({ deployment_id: "fleet", kind: "push", command: "{}", agent: null, run_id: "push-run", trigger: "manual", started_epoch: clock.now });
    await harness.agent.start("push-run", { kind: "probe" } as never);
    clock.now += 60;

    await harness.cache.supersede(newer);

    expect(harness.store.job(id)!.state).toBe("running");
    expect(harness.agent.long_runs[0]?.stopped).toBe(false);
  });
});
