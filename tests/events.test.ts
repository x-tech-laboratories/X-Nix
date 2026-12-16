import { afterEach, describe, expect, it, vi } from "vitest";

import { AgentPool } from "../src/server/agents/agent.ts";
import { Cache } from "../src/server/cache.ts";
import { cache_settings, flake_settings } from "../src/server/config.ts";
import type { Deployment } from "../src/server/deployment.ts";
import { next_deadline } from "../src/server/deployment/deadlines.ts";
import { candidate_build_operation, candidate_builder } from "../src/server/deployment/jobs.ts";
import { evaluated_operation, operation_hash } from "../src/server/deployment/targets.ts";
import { Events } from "../src/server/events.ts";
import { Flake } from "../src/server/flake.ts";
import { report_mark } from "../src/server/nixos/attic.ts";
import { Poller } from "../src/server/poller.ts";
import { RevisionRecorder } from "../src/server/revisions.ts";
import { Store } from "../src/server/store.ts";
import { wall_clock } from "../src/server/windows.ts";
import { innermost, marker_token_of } from "../src/shared/operations.ts";
import { announcement, clock, current_closure, eval_output, FakeAgent, make_deployment, metadata, probe, result, target_closure } from "./fake_agent.ts";

const commit = (letter: string) => letter.repeat(40);
const flakes = new Map([["config", flake_settings({ id: "config", url: "github:owner/config" })]]);
// Every owner's own timer waits a week, so nothing in a test that ends well before it comes from the slow resync.
const a_week = "7d";

afterEach(() => {
  vi.useRealTimers();
});

// Places a revision on the flake's branch, as the flake's read of a new head does, answering its id.
function place(store: Store, letter: string, position: number): number {
  const kept = store.upsert_revision({
    flake_id: "config", commit: commit(letter), nar_hash: null, last_modified_epoch: clock.now, committed_epoch: null, parent_commit: null, seen_by: "read", seen_by_job_id: null,
  }, clock.now);
  store.place_revision(kept.id, position);
  return kept.id;
}

// ── The whole chain ──────────────────────────────────────────────────────────

// A fleet of one flake, one deployment following it on the host "host" with a cache serving it, at revision a and in
// sync, every owner's timer set a week out, wired by Events as the server wires them.
function fleet(values: Record<string, unknown> = {}) {
  const store = new Store(":memory:");
  const agent = new FakeAgent();
  const agents = new AgentPool("host", agent);
  const revisions = new RevisionRecorder({ store, now: () => clock.now });
  let deployments: Deployment[] = [];
  const cache = new Cache(cache_settings({
    id: "fleet", flake: "config", configurations: ["host"], cache_url: "https://cache.example/fleet/", info_url: false, push_command: "attic push fleet",
    interval: a_week,
  }, 0, flakes), { store, agents, now: () => clock.now, deployments: () => deployments, revisions });
  const harness = make_deployment({
    flake: "config", configuration: "host", cache_url: "https://cache.example/fleet/", auto_switch: true, auto_switch_after: "0s", interval: a_week, eval_interval: a_week, ...values,
  }, { store, agent, flakes, caches: [cache], revisions, siblings: () => deployments, from_flake: false });
  deployments = [harness.deployment];
  const flake = new Flake(flake_settings({ id: "config", url: "github:owner/config", interval: a_week }), {
    store, agents, now: () => clock.now, revisions, on_updated: (changed, job_id) => events.revision_recorded(changed, job_id),
  });
  const poller = new Poller([harness.deployment], null, [cache], [], [flake], [harness.host]);
  poller.follow_new_jobs(store);
  const events = new Events({
    store, poller, deployments: () => deployments, caches: () => [cache], flakes: () => [flake], hosts: () => [harness.host], server_name: "host",
  });
  events.start();

  // In sync at revision a: its evaluation names the running system, which the host built and the cache holds.
  const a = place(store, "a", 1);
  const hash = operation_hash(evaluated_operation(harness.deployment));
    store.finish_revision_evaluation({ revision_id: a, deployment_id: harness.deployment.id, operation_hash: hash }, {
    state: "succeeded", out_path: current_closure, job_id: null, counted: false, started_epoch: clock.now, finished_epoch: clock.now,
  });
  store.save_evaluation(harness.deployment.id, {
    ...store.evaluation<Record<string, unknown>>(harness.deployment.id), target: current_closure, flake_revision: commit("a"), evaluated_epoch: clock.now,
    evaluated_operation: evaluated_operation(harness.deployment),
  });
  store.finish_system_build(current_closure, "host", { state: "succeeded", job_id: null, started_epoch: clock.now, finished_epoch: clock.now });
  store.set_cache_entry("fleet", current_closure, "present", null, clock.now);
  store.save_evaluation("fleet", { check_epoch: clock.now });
  agent.probe_result = probe({ current: current_closure });
  agent.answers.push(["flake metadata", metadata({ revision: commit("a") })]);
  return { store, agent, cache, harness, flake, poller, events };
}

// Plays the agent: ends every run that is still going as a healthy host would, the evaluation naming `system`, the
// build making it with one path the cache still lacks, the push and the switch succeeding, and the switch leaving the
// host running it.
function play(agent: FakeAgent, system: string, at: string): void {
  for (const run of agent.long_runs.filter((candidate) => candidate.alive)) {
    const inner = innermost(run.operation);
    const token = marker_token_of(run.operation);
    const report = (key: string, value: string | number) => `${report_mark} ${token}\thost\t${key}\t${value}\n`;
    if (inner.kind === "evaluate") agent.end(run, eval_output(result(0, `${system}\n`), metadata({ revision: commit(at) }), token), 0);
    else if (inner.kind === "cache_build") agent.end(run, announcement(run.operation) + report("target", system) + report("built", 1) + report("own", 3) + report("missing", "/nix/store/dddd-dep"), 0);
    else if (inner.kind === "cache_push") agent.end(run, announcement(run.operation) + report("target", system) + report("built", 1) + report("own", 3), 0);
    else if (inner.kind === "switch") {
      agent.end(run, "", 0);
      agent.probe_result = probe({ current: system });
    } else agent.end(run, "", 0);
  }
}

describe("a new revision, driven by events alone", () => {
  it("is evaluated, built, pushed to the cache and switched to without any owner's slow resync", async () => {
    vi.useFakeTimers();
    const { store, agent, cache, harness, flake, poller } = fleet();
    poller.start();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(store.jobs({ include_evaluations: true })).toEqual([]);

    // The head watch sees the branch move to b, which records the revision and reads the flake.
    agent.answers.unshift(["flake metadata", metadata({ revision: commit("b") })]);
    await flake.take_watched_heads({ own: { revision: commit("b"), committed_epoch: clock.now }, inputs: new Map(), refused: new Set() });

    // Ten minutes of job polling and nudges, with the agent ending each run as soon as it is looked at.
    const settled = () => harness.deployment.reading()?.current === target_closure && store.all_running_jobs().length === 0;
    let seconds = 0;
    for (; seconds < 600 && !settled(); seconds += 1) {
      play(agent, target_closure, "b");
      await vi.advanceTimersByTimeAsync(1_000);
    }
    poller.stop();
    expect(seconds).toBeLessThan(600);

    const kinds = store.jobs({ include_evaluations: true }).map((job) => [job.deployment_id, job.kind, job.state]).reverse();
    expect(kinds).toEqual(expect.arrayContaining([
      [harness.deployment.id, "eval", "succeeded"], [harness.deployment.id, "build", "succeeded"], [cache.id, "push", "succeeded"], [harness.deployment.id, "switch", "succeeded"],
    ]));
    expect(store.cache_entry("fleet", target_closure)?.state).toBe("present");
    expect(harness.deployment.reading()?.current).toBe(target_closure);
    expect(store.host_deployments(harness.deployment.id, 5)[0]).toMatchObject({ out_path: target_closure, state: "confirmed", commit: commit("b") });
    // No cache check ran: the cache's slow resync is a week away, and nothing asked for one but the new revision,
    // whose check the cache ran once.
    expect(store.jobs({ kind: "check" }).length).toBeLessThanOrEqual(1);
  });

  it("switches once auto_switch_after has run out, woken for it rather than by the host's probe", async () => {
    vi.useFakeTimers();
    const { store, agent, harness, flake, poller } = fleet({ auto_switch_after: "10m" });
    poller.start();
    await vi.advanceTimersByTimeAsync(5_000);
    agent.answers.unshift(["flake metadata", metadata({ revision: commit("b") })]);
    await flake.take_watched_heads({ own: { revision: commit("b"), committed_epoch: clock.now }, inputs: new Map(), refused: new Set() });
    for (let second = 0; second < 60; second += 1) {
      play(agent, target_closure, "b");
      await vi.advanceTimersByTimeAsync(1_000);
    }
    expect(store.jobs({ kind: "switch" })).toEqual([]);
    const waiting = store.waiting_host_deployment(harness.deployment.id)!;
    expect(waiting.available_epoch).not.toBeNull();
    expect(harness.deployment.idle_interval()).toBe(waiting.available_epoch! + 600 - clock.now);

    // The deployment's clock passes the hold; its timer, set for that moment, starts the switch.
    clock.now += 600;
    await vi.advanceTimersByTimeAsync(601_000);
    poller.stop();
    expect(store.jobs({ kind: "switch" })).toHaveLength(1);
    clock.now -= 600;
  });
});

// ── Which owners each event cycles ───────────────────────────────────────────

// A poller that only notes what it was asked to cycle, and cycles nothing.
class NotingPoller {
  readonly soon_ids: string[] = [];
  readonly refreshed: string[] = [];
  readonly cycling = new Set<string>();
  private readonly listeners: ((id: string) => void)[] = [];
  soon(watched: { id: string }): void {
    this.soon_ids.push(watched.id);
  }
  soon_for(owner_id: string): void {
    this.soon_ids.push(owner_id);
  }
  async refresh(watched: { id: string }): Promise<void> {
    this.refreshed.push(watched.id);
  }
  on_cycled(listener: (id: string) => void): () => void {
    this.listeners.push(listener);
    return () => {};
  }
  is_cycling(id: string): boolean {
    return this.cycling.has(id);
  }
  // A cycle of the owner ends, passing on what ended during it.
  cycled(id: string): void {
    for (const listener of this.listeners) listener(id);
  }
  take(): string[] {
    return [...new Set(this.soon_ids.splice(0))].sort();
  }
}

// Two deployments of the flake on two hosts, a cache serving the first, a deployment of another flake, and their hosts.
function wired() {
  const { store, agent, cache, harness, flake } = fleet();
  const other = make_deployment({ id: "other-deploy", flake: "config", configuration: "other", host: "other" }, { store, agent, flakes });
  const elsewhere = make_deployment({ id: "far-deploy", flake: "/srv/far", host: "far" }, { store, agent });
  const deployments = [harness.deployment, other.deployment, elsewhere.deployment];
  const poller = new NotingPoller();
  const events = new Events({
    store, poller, deployments: () => deployments, caches: () => [cache], flakes: () => [flake], hosts: () => [harness.host], server_name: "host",
  });
  events.start();
  const job = (owner: string, kind: Parameters<Store["create_job"]>[0]["kind"], agent_name: string | null = null) =>
    store.create_job({ deployment_id: owner, kind, command: "{}", agent: agent_name, run_id: "r", trigger: "revision", started_epoch: clock.now });
  // Ends a job inside its owner's cycle, as a poll does, answering what the end cycles.
  const end = (job_id: number, owner: string) => {
    poller.take();
    poller.cycling.add(owner);
    store.finish_job(job_id, "succeeded", 0, null, clock.now);
    expect(poller.take()).toEqual([]);
    poller.cycling.delete(owner);
    poller.cycled(owner);
    return poller.take();
  };
  return { store, cache, flake, harness, other, elsewhere, poller, events, job, end };
}

describe("the events", () => {
  it("cycle a deployment and the caches serving it when its evaluation ends", () => {
    const { job, end } = wired();
    expect(end(job("host-deploy", "eval"), "host-deploy")).toEqual(["fleet", "host-deploy"]);
  });

  it("cycle, when a build ends, the caches serving it and every deployment building on that host or sharing its system", () => {
    const { store, job, end, other } = wired();
    const build = job("host-deploy", "build");
    store.start_system_build(target_closure, "host", null, build, clock.now);
    // The other deployment builds on its own host, but targets the same system.
    store.save_evaluation(other.deployment.id, { ...store.evaluation<Record<string, unknown>>(other.deployment.id), target: target_closure });
    expect(end(build, "host-deploy")).toEqual(["fleet", "host-deploy"]);

    const shared = job("host-deploy", "build", "far");
    expect(end(shared, "host-deploy")).toEqual(["far-deploy", "fleet", "host-deploy"]);
  });

  it("cycle the host when a switch or rollback ends, and the deployments on a host when its job ends", () => {
    const { job, end } = wired();
    expect(end(job("host-deploy", "switch"), "host-deploy")).toEqual(["host-deploy", "host:host"]);
    expect(end(job("host:host", "reboot"), "host:host")).toEqual(["host-deploy"]);
  });

  it("cycle every deployment a cache serves or evaluates for when any of its jobs ends", () => {
    const { job, end } = wired();
    for (const kind of ["check", "push", "build-target", "build-all"] as const) expect(end(job("fleet", kind), "fleet")).toEqual(["host-deploy"]);
  });

  it("cycle every deployment building on a cache build's host when it ends, as the build held that host's build gate", () => {
    const { job, end } = wired();
    expect(end(job("fleet", "build-target", "far"), "fleet")).toEqual(["far-deploy", "host-deploy"]);
    expect(end(job("fleet", "push", "far"), "fleet")).toEqual(["host-deploy"]);
  });

  it("pass on a job that ended outside its owner's cycle once the owner, cycled for it, has written what it found", () => {
    const { store, job, poller } = wired();
    const eval_job = job("host-deploy", "eval");
    poller.take();
    store.finish_job(eval_job, "failed", null, "stopped by ada", clock.now);
    expect(poller.take()).toEqual(["host-deploy"]);
    poller.cycled("host-deploy");
    expect(poller.take()).toEqual(["fleet", "host-deploy"]);
    // A job no owner has is passed on at once, concerning nobody.
    store.finish_job(job("nobody", "eval"), "succeeded", 0, null, clock.now);
    expect(poller.take()).toEqual([]);
  });

  it("cycle the later fleet stages after a cycle of an earlier stage's deployment that changed what they wait on", () => {
    const { store, harness, other } = wired();
    // The other deployment of the flake is of a later fleet stage than the first.
    const poller = new NotingPoller();
    new Events({
      store, poller, deployments: () => [harness.deployment, other.deployment], caches: () => [], flakes: () => [], hosts: () => [], server_name: "host",
      later_stages: (deployment) => deployment.id === harness.deployment.id ? [other.deployment] : [],
    }).start();
    const cycled = () => {
      poller.take();
      poller.cycled(harness.deployment.id);
      return poller.take();
    };
    // Its first cycle since the server started counts as a change; a cycle that changes nothing cycles nobody.
    expect(cycled()).toEqual(["other-deploy"]);
    expect(cycled()).toEqual([]);
    const save = (values: Record<string, unknown>) => store.save_evaluation(harness.deployment.id, { ...harness.deployment.evaluation(), ...values });
    save({ switch_failure: { revision: commit("b"), reason: "activation failed" } });
    expect(cycled()).toEqual(["other-deploy"]);
    save({ switch_failure: undefined });
    expect(cycled()).toEqual(["other-deploy"]);
    save({ in_sync: { revision: commit("b"), since_epoch: clock.now } });
    expect(cycled()).toEqual(["other-deploy"]);
    expect(cycled()).toEqual([]);
    // A deployment no later stage waits on cycles nobody, and an owner that is no deployment is passed over.
    poller.cycled("fleet");
    poller.cycled("other-deploy");
    poller.cycled("other-deploy");
    expect(poller.take()).toEqual([]);
  });

  it("cycle a connecting agent's host and whatever runs there, and a host's deployments when it reports pulls", () => {
    const { events, poller } = wired();
    events.agent_connected("host");
    expect(poller.take()).toEqual(["config", "fleet", "host-deploy", "host:host"]);
    events.agent_connected("far");
    expect(poller.take()).toEqual(["far-deploy"]);
    events.pulls_reported("other");
    expect(poller.take()).toEqual(["other-deploy"]);
  });

  it("have every deployment and cache of a flake evaluate and check a new revision at once, naming the job that found it", async () => {
    const { events, poller, flake, harness, cache, store } = wired();
    events.revision_recorded(flake, 7);
    expect(poller.refreshed.sort()).toEqual(["fleet", "host-deploy", "other-deploy"]);
    expect(harness.deployment.eval_cause).toBe(7);
    // The cache's next cycle checks though its interval has not passed.
    await cache.cycle();
    expect(store.jobs({ kind: "check" })[0]).toMatchObject({ parent_job_id: 7, state: "running" });
  });
});

// ── The poller ───────────────────────────────────────────────────────────────

describe("the poller", () => {
  it("keeps a nudge that comes while the owner's own cycle runs, cycling it again soon after", async () => {
    vi.useFakeTimers();
    let cycles = 0;
    let poller: Poller;
    const owner = {
      id: "owner", settings: { interval: 86_400, job_poll: 10 }, busy: () => false,
      cycle: async () => {
        cycles += 1;
        if (cycles === 1) poller.soon(owner as never);
      },
    };
    poller = new Poller([], null, [], [owner as never]);
    const ended: string[] = [];
    poller.on_cycled((id) => ended.push(id));
    poller.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(cycles).toBe(1);
    expect(poller.is_cycling("owner")).toBe(false);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(cycles).toBe(2);
    expect(ended).toEqual(["owner", "owner"]);
    // Without a nudge, the next cycle is a day out.
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(cycles).toBe(2);
    poller.stop();
  });

  it("judges readiness by each owner's interval, not by an idle interval shortened for a deadline", () => {
    const owner = { id: "owner", settings: { interval: 600, job_poll: 10 }, busy: () => false, idle_interval: () => 1, cycle: async () => {} };
    expect(new Poller([], null, [], [owner as never]).shortest_interval()).toBe(600);
  });
});

describe("the store", () => {
  it("tells its listeners once when a job stops running, naming its owner", () => {
    const store = new Store(":memory:");
    const heard: [number, string][] = [];
    store.on_job_finished((job_id, owner) => heard.push([job_id, owner]));
    const id = store.create_job({ deployment_id: "d", kind: "switch", command: "{}", agent: null, run_id: "r", trigger: "t", started_epoch: 1 });
    store.finish_job(id, "succeeded", 0, null, 2);
    store.finish_job(id, "failed", 1, "rolled back", 3);
    expect(heard).toEqual([[id, "d"]]);
  });
});

// ── The slow resync ──────────────────────────────────────────────────────────

describe("an owner's own timer", () => {
  it("checks a cache only once its interval has passed since the last check, or sooner for a push to try again", async () => {
    const { store, cache } = fleet();
    // The fleet's cache checked just now, so a nudge only resolves absences.
    await cache.cycle();
    expect(store.jobs({ kind: "check" })).toEqual([]);
    expect(cache.idle_interval()).toBe(7 * 86_400);

    store.set_cache_entry("fleet", target_closure, "failed", null, clock.now - 60, "refused");
    expect(cache.idle_interval()).toBe(900 - 60);

    clock.now += 7 * 86_400;
    try {
      await cache.cycle();
      expect(store.jobs({ kind: "check" })).toHaveLength(1);
    } finally {
      clock.now -= 7 * 86_400;
    }
  });

  it("wakes a deployment when a failed evaluation is tried again or its daily build comes round, else after its interval", () => {
    const { store, harness } = fleet({ build_at: "03:00", retry_interval: "10m" });
    const b = place(store, "b", 2);
    const hash = operation_hash(evaluated_operation(harness.deployment));
    const key = { revision_id: b, deployment_id: harness.deployment.id, operation_hash: hash };
    store.finish_revision_evaluation(key, { state: "failed", error: "broken", job_id: null, counted: true, started_epoch: clock.now - 120, finished_epoch: clock.now - 60 });
    expect(next_deadline(harness.deployment)).toBe(clock.now + 540);
    expect(harness.deployment.idle_interval()).toBe(540);

    store.finish_revision_evaluation(key, { state: "failed", error: "broken", job_id: null, counted: true, started_epoch: clock.now, finished_epoch: clock.now });
    store.finish_revision_evaluation(key, { state: "failed", error: "broken", job_id: null, counted: true, started_epoch: clock.now, finished_epoch: clock.now });
    // Failed too often to be tried again: only the daily build is left, within a day.
    const slot = next_deadline(harness.deployment)!;
    expect(slot - clock.now).toBeGreaterThan(0);
    expect(slot - clock.now).toBeLessThanOrEqual(86_400);
    expect(new Date(slot * 1000).getMinutes()).toBe(0);
  });

  it("wakes a waiting automatic switch held outside its maintenance windows when the next one opens", () => {
    const { store, harness } = fleet();
    const minute = wall_clock(clock.now, null).minute;
    const opens = (minute + 90) % 1440;
    const text = (at: number) => `${String(Math.floor(at / 60)).padStart(2, "0")}:${String(at % 60).padStart(2, "0")}`;
    harness.deployment.settings = { ...harness.deployment.settings, auto_switch_windows: [{ days: [0, 1, 2, 3, 4, 5, 6], from: opens, to: (opens + 60) % 1440 }] };
    store.add_host_deployment({
      deployment_id: harness.deployment.id, revision_id: null, out_path: target_closure, kind: "switch", trigger: "automatic", state: "waiting", job_id: null, reason: null,
      started_epoch: clock.now, available_epoch: null, activated_epoch: null, finished_epoch: null,
    });
    const deadline = next_deadline(harness.deployment)!;
    expect(deadline - (clock.now - (clock.now % 60))).toBe(90 * 60);
    expect(text(wall_clock(deadline, null).minute)).toBe(text(opens));
  });

  it("reads a flake again its interval after the last read, however often it was nudged in between", async () => {
    const { flake, agent } = fleet();
    await flake.cycle();
    expect(flake.idle_interval()).toBe(7 * 86_400);
    clock.now += 86_400;
    try {
      await flake.cycle();
      expect(agent.commands.filter((command) => command.includes("flake metadata"))).toHaveLength(1);
      expect(flake.idle_interval()).toBe(6 * 86_400);
    } finally {
      clock.now -= 86_400;
    }
  });
});

// ── An update's candidate ────────────────────────────────────────────────────

describe("an update's candidate", () => {
  it("is built for the deployment by the cache that builds it, which keeps what it built for the landed revision", async () => {
    const { store, agent, harness } = fleet();
    const flake = new Flake(flake_settings({ id: "config", url: "github:owner/config", interval: a_week, check_update: "build", push_ssh_key: "/k", input_check_interval: null }), {
      store, agents: new AgentPool("host", agent), now: () => clock.now,
      checked_attributes: () => ["nixosConfigurations.host.config.system.build.toplevel"], candidate_builders: () => [candidate_builder(harness.deployment)],
    });
    await flake.cycle();
    const job_id = (await flake.update()).job_id!;
    agent.end(agent.last_run('"kind":"github_update"')!, `Candidate ${commit("c")} on x-nix/flake-update\n`, 0);
    await flake.cycle();

    const build = agent.long_runs.find((run) => innermost(run.operation).kind === "cache_build")!;
    expect(innermost(build.operation)).toMatchObject({ target: { installable: `github:owner/config?rev=${commit("c")}#nixosConfigurations."host".config.system.build.toplevel` } });
    const token = marker_token_of(build.operation);
    const report = (key: string, value: string | number) => `${report_mark} ${token}\thost\t${key}\t${value}\n`;
    agent.end(build, announcement(build.operation) + report("target", target_closure) + report("built", 1) + report("own", 3), 0);
    await flake.cycle();

    expect(store.system_build(target_closure, "host")).toMatchObject({ state: "succeeded" });
    expect(store.child_jobs(job_id).map((child) => [child.kind, child.target, child.state])).toEqual([["build", harness.deployment.id, "succeeded"], ["land", null, "running"]]);
  });

  it("is built by the deployment's own build, rooted apart, or not at all from a local checkout", () => {
    const own = make_deployment({ flake: "github:owner/config", configuration: "host", build_root_dir: "/var/lib/x-nix/roots" });
    expect(candidate_build_operation(own.deployment, commit("c"))).toMatchObject({
      kind: "build", flake: `github:owner/config?rev=${commit("c")}`, root_link: "/var/lib/x-nix/roots/host-deploy.update", attribute: "host",
    });
    const unrooted = make_deployment({ flake: "github:owner/config" });
    expect(candidate_build_operation(unrooted.deployment, commit("c"))).toMatchObject({ root_link: null });
    const local = make_deployment({ flake: "path:/etc/nixos" });
    expect(candidate_build_operation(local.deployment, commit("c"))).toBeNull();
    const builder = candidate_builder(own.deployment);
    expect([builder.id, builder.agent(), builder.host_name(null)]).toEqual(["host-deploy", null, "host"]);
  });
});

describe("fleet advancement on events", () => {
  it("calls advance_fleet as soon as a deployment's job ends", async () => {
    const harness = make_deployment({ flake: "github:owner/config" });
    const poller = new Poller([harness.deployment], null);
    let advanced = 0;
    const events = new Events({
      store: harness.store, poller, deployments: () => [harness.deployment], caches: () => [], flakes: () => [], hosts: () => [], server_name: "host",
      advance_fleet: () => {
        advanced++;
      },
    });
    const stop = events.start();
    try {
      const job_id = harness.store.create_job({ deployment_id: harness.deployment.id, kind: "build", command: "{}", agent: null, run_id: null, trigger: "manual", started_epoch: 100 });
      harness.store.finish_job(job_id, "succeeded", 0, null, 101);
      await poller.refresh(harness.deployment);
      expect(advanced).toBeGreaterThanOrEqual(1);
    } finally {
      stop();
    }
  });
});
