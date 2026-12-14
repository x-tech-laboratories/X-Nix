// Every place a flake revision becomes known writes it, and names it on the jobs that work on it.

import { describe, expect, it } from "vitest";

import { AgentPool } from "../src/server/agents/agent.ts";
import { Cache } from "../src/server/cache.ts";
import { cache_settings, flake_settings } from "../src/server/config.ts";
import { Flake } from "../src/server/flake.ts";
import { report_mark } from "../src/server/nixos/attic.ts";
import { RevisionRecorder } from "../src/server/revisions.ts";
import { Store } from "../src/server/store.ts";
import { clock, cycle, eval_output, FakeAgent, make_deployment, metadata, result, target_closure } from "./fake_agent.ts";

const commit = (letter: string) => letter.repeat(40);

// ── Flake ────────────────────────────────────────────────────────────────────

function make_flake(values: Record<string, unknown> = {}) {
  const store = new Store(":memory:");
  const agent = new FakeAgent();
  agent.answers.push(["flake metadata", metadata({ revision: commit("a"), nar_hash: "sha256-a" })]);
  const revisions = new RevisionRecorder({ store, now: () => clock.now });
  const flake = new Flake(flake_settings({ id: "config", url: "/etc/nixos", ...values }), { store, agents: new AgentPool("host", agent), now: () => clock.now, revisions });
  const listed = () => store.revisions("config").map((revision) => [revision.commit[0], revision.position, revision.seen_by, revision.seen_by_job_id]);
  return { flake, agent, store, listed };
}

describe("a flake", () => {
  it("records the revision each read finds, once", async () => {
    const { flake, listed, store } = make_flake();
    await flake.cycle();
    await flake.cycle({ force_eval: true });

    expect(listed()).toEqual([["a", 1, "read", null]]);
    expect(store.revisions("config")[0]).toMatchObject({ nar_hash: "sha256-a", last_modified_epoch: clock.now - 7200, committed_epoch: clock.now - 7200 });
  });

  it("records a revision a push announced as the push's", async () => {
    const { flake, agent, listed } = make_flake();
    await flake.cycle();
    agent.answers.unshift(["flake metadata", metadata({ revision: commit("b") })]);

    flake.note_push();
    await flake.cycle({ force_eval: true });

    expect(listed()).toEqual([["b", 2, "push", null], ["a", 1, "read", null]]);
  });

  it("records the head the head watcher saw move, with when GitHub says it was committed, before reading it", async () => {
    const { flake, agent, listed, store } = make_flake({ url: "github:owner/config" });
    await flake.cycle();
    agent.answers.unshift(["flake metadata", metadata({ revision: commit("b"), nar_hash: "sha256-b" })]);

    await flake.take_watched_heads({ own: { revision: commit("b"), committed_epoch: 1234 }, inputs: new Map(), refused: new Set() });

    expect(listed()).toEqual([["b", 2, "head_watch", null], ["a", 1, "read", null]]);
    expect(store.revision_by_commit("config", commit("b"))).toMatchObject({ committed_epoch: 1234, nar_hash: "sha256-b" });
  });

  it("names the revision an update made on the update's job, and none on an update that changed nothing", async () => {
    const { flake, agent, listed, store } = make_flake();
    await flake.cycle();
    const unchanged = await flake.update();
    agent.end(agent.last_run("flake update")!, "Nothing to update\n", 0);
    await flake.cycle();
    expect(store.job(unchanged.job_id!)?.revision_id).toBeNull();

    const outcome = await flake.update();
    agent.answers.unshift(["flake metadata", metadata({ revision: commit("c") })]);
    agent.end(agent.last_run("flake update")!, "• Updated input 'nixpkgs'\n", 0);
    await flake.cycle();

    expect(listed()).toEqual([["c", 2, "update", outcome.job_id], ["a", 1, "read", null]]);
    expect(store.job(outcome.job_id!)?.revision_id).toBe(store.revision_by_commit("config", commit("c"))!.id);
  });

  it("records a revision read after a failed update as a read's", async () => {
    const { flake, agent, listed } = make_flake();
    await flake.cycle();
    await flake.update();
    agent.answers.unshift(["flake metadata", metadata({ revision: commit("b") })]);
    agent.end(agent.last_run("flake update")!, "error: cannot write lock\n", 1);
    await flake.cycle();

    expect(listed()).toEqual([["b", 2, "read", null], ["a", 1, "read", null]]);
  });
});

// ── Deployment ───────────────────────────────────────────────────────────────

describe("a deployment", () => {
  it("names the revision its evaluation read, unplaced, and the evaluated revision on the build fixed at it", async () => {
    const flakes = new Map([["config", flake_settings({ id: "config", url: "github:owner/config" })]]);
    const store = new Store(":memory:");
    const revisions = new RevisionRecorder({ store, now: () => clock.now });
    const harness = make_deployment({ flake: "config", configuration: "host" }, { store, flakes, revisions });

    const launched = (await cycle(harness))!;
    harness.agent.end(launched, eval_output(result(0, `${target_closure}\n`), metadata({ revision: commit("d") })), 0);
    await cycle(harness);

    const revision = store.revision_by_commit("config", commit("d"))!;
    expect(revision).toMatchObject({ position: null, seen_by: "read" });
    const evaluation = store.jobs({ kind: "eval" })[0]!;
    expect([evaluation.revision_id, revision.seen_by_job_id]).toEqual([revision.id, evaluation.id]);

    const build = await harness.deployment.act("build");
    expect(store.job(build.job_id!)?.revision_id).toBe(revision.id);
    expect(harness.deployment.evaluated_revision_id()).toBe(revision.id);
  });

  it("names no revision on jobs of a flake that is not declared", async () => {
    const harness = make_deployment({}, { revisions: new RevisionRecorder({ store: new Store(":memory:") }) });
    const launched = (await cycle(harness))!;
    harness.agent.end(launched, eval_output(result(0, `${target_closure}\n`), metadata({ revision: commit("d") })), 0);
    await cycle(harness);

    expect(harness.store.jobs({ kind: "eval" })[0]?.revision_id).toBeNull();
    expect(harness.deployment.evaluated_revision_id()).toBeNull();
  });
});

// ── Cache ────────────────────────────────────────────────────────────────────

describe("a cache", () => {
  const line = (name: string, key: string, value: string | number) => `${report_mark}\t${name}\t${key}\t${value}\n`;

  it("names the revision its check read on the check, and on the builds it starts after", async () => {
    const store = new Store(":memory:");
    const agent = new FakeAgent();
    const revisions = new RevisionRecorder({ store, now: () => clock.now });
    const flakes = new Map([["config", flake_settings({ id: "config", url: "github:owner/fleet" })]]);
    const settings = cache_settings({ id: "fleet", flake: "config", configurations: ["Alpha"], cache_url: "https://cache.example/fleet" }, 0, flakes);
    const cache = new Cache(settings, { store, agents: new AgentPool("host", agent), now: () => clock.now, fetch: async () => ({ ok: false, status: 404, text: async () => "" }), revisions });

    await cache.cycle();
    const flake_metadata = JSON.stringify({ lastModified: 1, locked: { rev: commit("e"), lastModified: 1 } });
    agent.end(agent.last_run("cache_check")!, line("Alpha", "target", "/nix/store/x-a") + line("@flake", "metadata", flake_metadata), 0);
    await cache.cycle();

    const revision = store.revision_by_commit("config", commit("e"))!;
    expect(store.jobs({ kind: "check" })[0]?.revision_id).toBe(revision.id);
    const built = await cache.build_all();
    expect(store.job(built.job_id!)?.revision_id).toBe(revision.id);
  });
});
