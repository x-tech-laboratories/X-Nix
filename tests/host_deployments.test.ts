import { describe, expect, it } from "vitest";

import { AgentPool } from "../src/server/agents/agent.ts";
import { Cache } from "../src/server/cache.ts";
import { cache_settings, flake_settings } from "../src/server/config.ts";
import { record_pulls } from "../src/server/pull_reports.ts";
import { next_deadline } from "../src/server/deployment/deadlines.ts";
import { prune_history } from "../src/server/retention.ts";
import { RevisionRecorder } from "../src/server/revisions.ts";
import { Store } from "../src/server/store.ts";
import { wall_clock } from "../src/server/windows.ts";
import { marker_token_of } from "../src/shared/operations.ts";
import {
  announcement, clock, current_closure, cycle, eval_output, FakeAgent, make_deployment, mark_line, messages_of, metadata, newer_closure, probe, result, target_closure, type Harness,
} from "./fake_agent.ts";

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

// A deployment following the declared flake "config" that switches by itself, with revisions kept; the host starts on a
// system X-Nix never saw the flake build, unless a test says otherwise.
function declared(values: Record<string, unknown> = {}, existing: Parameters<typeof make_deployment>[1] = {}): Harness {
  const store = existing.store ?? new Store(":memory:");
  return make_deployment({ flake: "config", configuration: "host", auto_switch: true, auto_switch_after: "30m", ...values }, {
    store, flakes, revisions: new RevisionRecorder({ store, now: () => clock.now }), from_flake: false, ...existing,
  });
}

// Evaluates revision `letter` to `system` and folds it in, in the cycle after.
async function evaluate(harness: Harness, letter: string, system = target_closure) {
  const launched = await cycle(harness);
  harness.agent.end(launched!, eval_output(result(0, `${system}\n`), metadata({ revision: commit(letter) }), marker_token_of(launched!.operation)), 0);
  await cycle(harness);
}

// Notes that the host built a system some seconds ago, as a Build that ended then did.
function built(harness: Harness, system = target_closure, seconds_ago = 0) {
  harness.store.finish_system_build(system, "host", { state: "succeeded", job_id: null, started_epoch: clock.now - seconds_ago, finished_epoch: clock.now - seconds_ago });
}

// A host at revision a (current_closure), whose flake moved on to revision b (target_closure), built an hour ago.
async function behind(values: Record<string, unknown> = {}, existing: Parameters<typeof make_deployment>[1] = {}): Promise<Harness> {
  const harness = declared(values, existing);
  place(harness.store, "a", 1);
  await evaluate(harness, "a", current_closure);
  built(harness, target_closure, 3600);
  place(harness.store, "b", 2);
  await evaluate(harness, "b");
  return harness;
}

const automatic_switch = (harness: Harness) => harness.store.jobs({ kind: "switch" }).find((job) => job.trigger === "automatic") ?? null;
const waiting = (harness: Harness) => harness.store.waiting_host_deployment(harness.deployment.id);

// ── Store ────────────────────────────────────────────────────────────────────

describe("the host_deployments table", () => {
  it("keeps one row per switch, the waiting one apart, and names each one's revision", () => {
    const store = new Store(":memory:");
    const revision = place(store, "a", 1);
    const row = { deployment_id: "d", revision_id: revision, out_path: "/nix/store/a", kind: "switch", trigger: "automatic", job_id: null, reason: "frozen",
      started_epoch: 10, available_epoch: null, activated_epoch: null, finished_epoch: null } as const;
    const held = store.add_host_deployment({ ...row, state: "waiting" });
    store.add_host_deployment({ ...row, trigger: "manual", state: "switching", job_id: 4, reason: null });

    expect(store.waiting_host_deployment("d")?.id).toBe(held);
    expect(store.running_host_deployments("d").map((entry) => entry.job_id)).toEqual([4]);
    expect(store.host_deployments("d").map((entry) => [entry.state, entry.commit, entry.position])).toEqual([["switching", commit("a"), 1], ["waiting", commit("a"), 1]]);
    store.update_host_deployment(held, { state: "failed", job_id: 9, reason: "broke" });
    expect(store.automatic_switch_attempts("d", "/nix/store/a", 0)).toMatchObject([{ id: held, job_id: 9 }]);
    expect(store.automatic_switch_attempts("d", "/nix/store/a", held)).toEqual([]);
    expect(store.last_asked_switch_id("d")).toBe(held + 1);
    expect(store.last_host_deployment_id("d")).toBe(held + 1);
    expect(store.last_asked_switch_id("other")).toBe(0);
    store.forget_waiting_host_deployment("d");
    expect(store.host_deployments("d")).toHaveLength(2);
  });

  it("maps a running system to the revisions naming it, those on the branch before those abandoned", () => {
    const store = new Store(":memory:");
    const first = place(store, "a", 1);
    const second = place(store, "b", 2);
    const third = place(store, "c", 3);
    for (const id of [first, second, third]) {
      store.finish_revision_evaluation({ revision_id: id, deployment_id: "d", operation_hash: "h" }, { state: "succeeded", out_path: "/nix/store/a", job_id: null, counted: false, started_epoch: 1, finished_epoch: 2 });
    }
    store.abandon_revisions_after("config", 2);
    expect(store.revisions_running("d", "/nix/store/a").map((revision) => revision.commit[0])).toEqual(["b", "a", "c"]);
    expect(store.revisions_running("other", "/nix/store/a")).toEqual([]);
    expect(store.revision_system(second, "d")).toBe("/nix/store/a");
    expect(store.revision_system(second, "other")).toBeNull();
  });

  it("prunes finished switches past the retention beyond the newest kept, never a waiting one", () => {
    const store = new Store(":memory:");
    const row = { deployment_id: "d", revision_id: null, out_path: null, kind: "switch", trigger: "manual", job_id: null, reason: null, started_epoch: 1,
      available_epoch: null, activated_epoch: null, finished_epoch: 1 } as const;
    for (let index = 0; index < 25; index++) store.add_host_deployment({ ...row, state: "confirmed" });
    store.add_host_deployment({ ...row, state: "waiting", finished_epoch: null });

    expect(prune_history(store, 100, 1000).host_deployments).toBe(6);
    expect(store.waiting_host_deployment("d")).not.toBeNull();
  });
});

// ── Where the host stands ────────────────────────────────────────────────────

describe("a host behind its target revision", () => {
  it("switches to the target once its system is available, naming the build that made it so, and keeps the switch as a host deployment", async () => {
    const harness = await behind({ auto_switch_after: "0" });

    const job = automatic_switch(harness)!;
    expect(job).toMatchObject({ state: "running", trigger: "automatic" });
    expect(harness.store.host_deployments(harness.deployment.id)).toMatchObject([{ state: "switching", trigger: "automatic", job_id: job.id, out_path: target_closure, commit: commit("b"), position: 2 }]);
    expect(harness.deployment.target().host).toMatchObject({ relation: "behind", at: { commit: commit("a") }, target: { commit: commit("b") }, switch: { state: "switching", job_id: job.id } });

    harness.agent.end(harness.agent.last_run('"kind":"switch"')!, "done\n", 0);
    await cycle(harness);
    expect(harness.store.host_deployments(harness.deployment.id)[0]).toMatchObject({ state: "confirmed", finished_epoch: clock.now, activated_epoch: clock.now });
    harness.agent.probe_result = probe({ current: target_closure });
    await cycle(harness);
    expect(harness.deployment.target().host).toMatchObject({ relation: "target", switch: { state: "none" } });
    expect(waiting(harness)).toBeNull();
  });

  it("waits out auto_switch_after counted from when its system became available, not from when the revision arrived", async () => {
    const harness = declared();
    place(harness.store, "a", 1);
    await evaluate(harness, "a", current_closure);
    place(harness.store, "b", 2);
    await evaluate(harness, "b");
    // Not built yet: the build absence builds it, and the switch waits.
    const build = harness.deployment.running_job()!;
    expect(build.kind).toBe("build");
    expect(automatic_switch(harness)).toBeNull();

    clock.now += 7200;
    harness.agent.end(harness.agent.long_runs.find((run) => run.run_id === build.run_id)!, `${target_closure}\n`, 0);
    await cycle(harness);
    await cycle(harness);
    expect(automatic_switch(harness)).toBeNull();
    expect(messages_of(harness)).toContain("Switching automatically once its system has been available for 30 minutes");
    expect(waiting(harness)).toMatchObject({ available_epoch: clock.now, reason: "waits until its system has been available for 30 minutes (auto_switch_after)" });

    clock.now += 1800;
    await cycle(harness);
    expect(automatic_switch(harness)?.parent_job_id).toBe(build.id);
  });

  it("switches only once its system is built where it switches from, or a serving cache holds it", async () => {
    const harness = declared({ auto_switch_after: "0", build_agent: "builder", cache_url: "https://cache.example/fleet/" });
    harness.agents.add("builder", new FakeAgent());
    harness.store.finish_system_build(current_closure, "builder", { state: "succeeded", job_id: null, started_epoch: clock.now, finished_epoch: clock.now });
    place(harness.store, "a", 1);
    await evaluate(harness, "a", current_closure);
    place(harness.store, "b", 2);
    harness.store.set_fleet_freeze({ reason: "audit", by: "ada", since_epoch: clock.now });
    await evaluate(harness, "b");
    harness.store.set_fleet_freeze(null);
    expect(messages_of(harness)).toContain("Switching automatically once its system is built where it switches from, or a cache serving it holds it");
    expect(automatic_switch(harness)).toBeNull();

    // A cache serving it holds it.
    const store = new Store(":memory:");
    const agent = new FakeAgent();
    const cache = new Cache(cache_settings({ id: "fleet", flake: "config", configurations: ["host"], cache_url: "https://cache.example/fleet/", info_url: false }, 0, flakes), {
      store, agents: new AgentPool("host", agent), now: () => clock.now,
    });
    store.set_cache_entry("fleet", target_closure, "present", null, clock.now - 3600);
    const served = await behind({ auto_switch_after: "30m", cache_url: "https://cache.example/fleet/" }, { store, agent, caches: [cache] });
    expect(automatic_switch(served)).toMatchObject({ state: "running" });
  });

  it("never switches while another job of the deployment runs", async () => {
    const harness = await behind({ auto_switch_after: "2h" });
    expect(automatic_switch(harness)).toBeNull();
    const build = await harness.deployment.act("build");
    harness.store.update_host_deployment(waiting(harness)!.id, { available_epoch: clock.now - 7201 });

    await cycle(harness);
    expect(automatic_switch(harness)).toBeNull();

    harness.agent.end(harness.agent.long_runs.find((run) => run.run_id === harness.store.job(build.job_id!)!.run_id)!, `${target_closure}\n`, 0);
    await cycle(harness);
    await cycle(harness);
    expect(automatic_switch(harness)).toMatchObject({ state: "running" });
  });
});

describe("a host ahead of its target revision", () => {
  it("is never switched back after a force push took its revision off the branch, and is shown as ahead", async () => {
    const harness = declared({ auto_switch_after: "0" });
    // The host runs revision c's system, which a force push then takes off the branch.
    harness.agent.probe_result = probe({ current: newer_closure });
    built(harness, target_closure, 3600);
    place(harness.store, "a", 1);
    await evaluate(harness, "a", target_closure);
    place(harness.store, "c", 3);
    await evaluate(harness, "c", newer_closure);
    expect(automatic_switch(harness)).toBeNull();
    harness.store.abandon_revisions_after("config", 1);
    clock.now += 60;
    await cycle(harness);

    expect(automatic_switch(harness)).toBeNull();
    expect(messages_of(harness)).toContain(`Not switching back: the host runs revision ${commit("c").slice(0, 12)}, newer than the target ${commit("a").slice(0, 12)}`);
    expect(harness.deployment.target().host).toMatchObject({ relation: "ahead", at: { commit: commit("c") }, switch: { state: "none" }, attempts: null });
    expect(waiting(harness)).toBeNull();
    // It counts as in sync at the target revision: no drift raised, and later fleet stages read it as in sync.
    expect(harness.deployment.reading()).toMatchObject({ status: "online", up_to_date: true, ahead: true });
    expect(messages_of(harness)).toContain("System is ahead of the flake, which counts as in sync");
    expect(harness.deployment.evaluation()).toMatchObject({ drift_target: null, in_sync: { revision: commit("a") } });
  });

  it("follows a pin whichever side of it the host is", async () => {
    const harness = declared({ auto_switch_after: "0", pin: commit("a") });
    place(harness.store, "a", 1);
    place(harness.store, "c", 3);
    harness.store.finish_revision_evaluation({ revision_id: harness.store.revision_by_commit("config", commit("c"))!.id, deployment_id: harness.deployment.id, operation_hash: "x" }, {
      state: "succeeded", out_path: current_closure, job_id: null, counted: false, started_epoch: clock.now, finished_epoch: clock.now,
    });
    built(harness, target_closure, 3600);
    await evaluate(harness, "a");

    expect(harness.deployment.target().host?.relation).toBe("behind");
    expect(automatic_switch(harness)).toMatchObject({ state: "running" });
  });
});

describe("a host running a system no revision names", () => {
  async function unknown(unknown_system: "hold" | "replace") {
    const harness = declared({ auto_switch_after: "0" }, { unknown_system });
    built(harness, target_closure, 3600);
    place(harness.store, "b", 2);
    await evaluate(harness, "b");
    return harness;
  }

  it("is held by default, saying how to resume", async () => {
    const harness = await unknown("hold");
    expect(automatic_switch(harness)).toBeNull();
    expect(messages_of(harness).some((text) => text.startsWith("Not switching automatically: the running system was not built from this flake as far as X-Nix knows"))).toBe(true);
    expect(harness.deployment.target().host).toMatchObject({ relation: "unknown", at: null, switch: { state: "held" } });
  });

  it("is replaced with X_NIX_UNKNOWN_SYSTEM=replace", async () => {
    expect(automatic_switch(await unknown("replace"))).toMatchObject({ state: "running" });
  });

  it("counts as at the revision a system X-Nix saw the flake build before revisions were kept was evaluated at", async () => {
    const harness = declared({ auto_switch_after: "0" });
    place(harness.store, "a", 1);
    harness.store.save_evaluation(harness.deployment.id, { ...harness.store.evaluation<Record<string, unknown>>(harness.deployment.id), flake_system: { system: current_closure, revision: commit("a") } });
    built(harness, target_closure, 3600);
    place(harness.store, "b", 2);
    await evaluate(harness, "b");
    expect(harness.deployment.target().host).toMatchObject({ relation: "behind", at: { commit: commit("a") } });
    expect(automatic_switch(harness)).toMatchObject({ state: "running" });
  });
});

// ── Holds ────────────────────────────────────────────────────────────────────

describe("what holds the switch of a host behind", () => {
  // A window on every day, starting two hours from the test clock's time of day in UTC.
  const later_window = () => {
    const now = wall_clock(clock.now, "UTC").minute;
    return [{ days: [0, 1, 2, 3, 4, 5, 6], from: (now + 120) % 1440, to: (now + 180) % 1440 }];
  };

  it.each([
    ["the fleet's freeze", {}, (harness: Harness) => harness.store.set_fleet_freeze({ reason: "audit", by: "ada", since_epoch: clock.now }), "Not switching automatically: the fleet is frozen by ada: audit"],
    ["a maintenance window", {}, (harness: Harness) => {
      harness.deployment.settings = { ...harness.deployment.settings, time_zone: "UTC", auto_switch_windows: later_window() };
    }, /^Waiting to switch automatically: outside its maintenance windows/],
    ["old inputs", { auto_switch_max_input_age: "1h" }, (harness: Harness) => {
      harness.store.save_evaluation(harness.deployment.id, { ...harness.deployment.evaluation(), inputs_last_modified_epoch: clock.now - 86400, oldest_input: "nixpkgs" });
    }, /^Not switching automatically: the oldest locked input nixpkgs changed 1 day ago/],
    ["an absent build agent", { build_agent: "builder", cache_url: "https://cache.example/fleet/" }, (harness: Harness) => {
      harness.store.finish_system_build(target_closure, "builder", { state: "succeeded", job_id: null, started_epoch: clock.now, finished_epoch: clock.now });
    }, "Waiting to switch automatically: agent 'builder' is not connected"],
  ] as const)("holds for %s, with no job, saying why", async (_name, values, hold, message) => {
    const harness = declared({ auto_switch_after: "0", ...values });
    place(harness.store, "a", 1);
    await evaluate(harness, "a", current_closure);
    built(harness, target_closure, 3600);
    hold(harness);
    place(harness.store, "b", 2);
    await evaluate(harness, "b");

    expect(automatic_switch(harness)).toBeNull();
    expect(messages_of(harness).find((text) => typeof message === "string" ? text === message : message.test(text))).toBeDefined();
    expect(waiting(harness)).toMatchObject({ state: "waiting", job_id: null, out_path: target_closure });
    expect(harness.deployment.target().host?.switch.state).toBe("held");
  });

  it("asks an earlier fleet stage about the target revision, noting its hold once", async () => {
    const asked: (string | null)[] = [];
    const harness = await behind({ auto_switch_after: "0" }, {
      auto_switch_hold: (_deployment, revision) => {
        asked.push(revision);
        return { level: "info", text: "waiting for canary of stage 1 (@canary) to soak at bbbbbbbbbbbb for 10 minutes more" };
      },
    });
    await cycle(harness);

    expect(automatic_switch(harness)).toBeNull();
    expect(asked).toContain(commit("b"));
    expect(harness.store.events(harness.deployment.id).filter((event) => event.message.startsWith("Not switching automatically: waiting for canary"))).toHaveLength(1);
  });

  it("holds while the evaluation's revision disagrees with the pin", async () => {
    const harness = await behind({ auto_switch_after: "0", pin: commit("b") });
    expect(automatic_switch(harness)).toMatchObject({ state: "running" });
    const other = declared({ auto_switch_after: "0" });
    place(other.store, "a", 1);
    await evaluate(other, "a", current_closure);
    built(other, target_closure, 3600);
    place(other.store, "b", 2);
    other.store.save_evaluation(other.deployment.id, { ...other.deployment.evaluation(), pin_override: commit("c") });
    await evaluate(other, "b");
    expect(automatic_switch(other)).toBeNull();
  });

  it("tries an automatic switch that rolled back again after retry_interval, doubling, and locks after the third attempt", async () => {
    const start = clock.now;
    const harness = await behind({ auto_switch_after: "0", magic_rollback: true });
    const interval = harness.deployment.settings.retry_interval;
    const switches = () => harness.store.jobs({ kind: "switch" }).filter((job) => job.trigger === "automatic");
    const roll_back = async () => {
      const run = harness.agent.last_run('"kind":"switch"')!;
      const mark = (words: string) => mark_line(run.operation, "@@x-nix-switch", words);
      harness.agent.write(run, announcement(run.operation) + mark("activated"));
      await cycle(harness);
      harness.agent.end(run, mark("outcome rolled-back Health check 1 (curl) failed"), 1);
      await cycle(harness);
      await cycle(harness);
    };

    const first = automatic_switch(harness)!;
    await roll_back();
    expect(harness.store.host_deployments(harness.deployment.id).find((row) => row.job_id === first.id)).toMatchObject({ state: "rolled_back" });
    expect(switches()).toHaveLength(1);
    expect(messages_of(harness)).toContain(`Switching automatically again in ${interval / 60} minutes: the automatic switch #${first.id} rolled back`);
    expect(harness.deployment.target().host?.attempts).toMatchObject({ count: 1, limit: 3, locked: false, last_job_id: first.id, last_state: "rolled_back" });
    expect(next_deadline(harness.deployment)).toBe(harness.deployment.target().host!.attempts!.retry_epoch);

    clock.now += interval;
    await cycle(harness);
    expect(switches()).toHaveLength(2);
    expect(switches()[0]!.parent_job_id).toBe(first.id);
    await roll_back();
    clock.now += interval;
    await cycle(harness);
    expect(switches()).toHaveLength(2);
    clock.now += interval;
    await cycle(harness);
    expect(switches()).toHaveLength(3);
    await roll_back();

    clock.now += 86400;
    await cycle(harness);
    expect(switches()).toHaveLength(3);
    expect(messages_of(harness).find((text) => text.startsWith("Not switching automatically: locked after 3 automatic switches to this system"))).toBeDefined();
    expect(harness.deployment.target().host).toMatchObject({ switch: { state: "held" }, attempts: { count: 3, locked: true, retry_epoch: null } });
    expect(harness.store.events(harness.deployment.id).filter((event) => event.message.startsWith("Automatic switch locked after 3"))).toHaveLength(1);
    expect(harness.deployment.evaluation().switch_failure?.revision).toBe(commit("b"));
    expect(next_deadline(harness.deployment)).toBeNull();

    // Clearing the attempts switches it again at once.
    expect(await harness.deployment.clear_switch_attempts("ada")).toMatchObject({ ok: true });
    expect(harness.store.events(harness.deployment.id).some((event) => event.message === `ada cleared the automatic switch's attempts at ${target_closure}`)).toBe(true);
    await cycle(harness);
    expect(switches()).toHaveLength(4);
    clock.now = start;
  });

  it("starts afresh at a newer revision with another system, and after a switch a person starts", async () => {
    const start = clock.now;
    const harness = await behind({ auto_switch_after: "0" });
    for (let attempt = 0; attempt < 3; attempt++) {
      harness.agent.end(harness.agent.last_run('"kind":"switch"')!, "", 1);
      await cycle(harness);
      await cycle(harness);
      clock.now += harness.deployment.settings.retry_interval * 4;
      await cycle(harness);
    }
    expect(harness.store.jobs({ kind: "switch" })).toHaveLength(3);
    expect(harness.deployment.target().host?.attempts?.locked).toBe(true);

    // A switch a person starts lifts the lock: the next automatic switch is due once it ended.
    await harness.deployment.act("switch");
    harness.agent.end(harness.agent.last_run('"kind":"switch"')!, "", 1);
    await cycle(harness);
    await cycle(harness);
    expect(harness.store.jobs({ kind: "switch" })).toHaveLength(5);
    harness.agent.end(harness.agent.last_run('"kind":"switch"')!, "", 1);
    await cycle(harness);

    built(harness, newer_closure, 3600);
    place(harness.store, "c", 3);
    await evaluate(harness, "c", newer_closure);
    expect(harness.store.jobs({ kind: "switch" })).toHaveLength(6);
    expect(harness.deployment.target().host?.attempts ?? null).toBeNull();
    clock.now = start;
  });

  it("switches a host rolled back by hand to the system again, once retry_interval has passed since it was found off it", async () => {
    const start = clock.now;
    const harness = await behind({ auto_switch_after: "0" });
    const job = automatic_switch(harness)!;
    harness.agent.end(harness.agent.last_run('"kind":"switch"')!, "done\n", 0);
    harness.agent.probe_result = probe({ current: target_closure });
    await cycle(harness);
    await cycle(harness);
    expect(harness.deployment.target().host?.attempts ?? null).toBeNull();

    clock.now += 86400;
    harness.agent.probe_result = probe({ current: current_closure });
    // The running system changed, so the flake is evaluated again before the switch is judged.
    await cycle(harness);
    await cycle(harness);
    expect(harness.store.jobs({ kind: "switch" })).toHaveLength(1);
    expect(harness.deployment.target().host?.attempts).toMatchObject({ count: 1, last_state: "confirmed", last_reason: null });
    expect(harness.deployment.target().host?.switch.note).toMatch(new RegExp(`^waits \\d+ minutes to try again: the automatic switch #${job.id} to this system was switched away from by hand \\(attempt 1 of 3\\)$`));

    clock.now += harness.deployment.settings.retry_interval;
    await cycle(harness);
    expect(harness.store.jobs({ kind: "switch" })).toHaveLength(2);
    clock.now = start;
  });
});

// ── Other switches ───────────────────────────────────────────────────────────

describe("every switch as a host deployment", () => {
  it("keeps a switch a person or a fleet run starts, a dry activation not, and a failed start as failed", async () => {
    const harness = declared({ auto_switch: false });
    place(harness.store, "a", 1);
    await evaluate(harness, "a");
    await cycle(harness);
    harness.agent.end(harness.agent.long_runs.find((run) => run.run_id === harness.deployment.running_job()!.run_id)!, `${target_closure}\n`, 0);
    await cycle(harness);

    const manual = await harness.deployment.act("switch");
    harness.agent.end(harness.agent.last_run('"kind":"switch"')!, "", 1);
    await cycle(harness);
    await harness.deployment.act("dry-activate");
    harness.agent.end(harness.agent.last_run('"mode":"dry-activate"')!, "", 0);
    await cycle(harness);
    harness.agent.start_error = new Error("Could not start sh.") as never;
    await harness.deployment.act("switch", "fleet run #3");
    harness.agent.start_error = null;

    const rows = harness.store.host_deployments(harness.deployment.id);
    expect(rows.map((row) => [row.trigger, row.state, row.out_path, row.commit])).toEqual([
      ["fleet run #3", "failed", target_closure, commit("a")], ["manual", "failed", target_closure, commit("a")],
    ]);
    expect(rows[1]!.job_id).toBe(manual.job_id);
  });

  it("keeps a switch an agent ran by itself in pull mode, at the system its revision names", () => {
    const harness = declared();
    const revision = place(harness.store, "a", 1);
    harness.store.finish_revision_evaluation({ revision_id: revision, deployment_id: harness.deployment.id, operation_hash: "h" }, {
      state: "succeeded", out_path: target_closure, job_id: null, counted: false, started_epoch: 1, finished_epoch: 2,
    });
    const report = { run_id: "pull-1", remote: "origin", branch: "main", revision: commit("a"), command: "pull", started_epoch: clock.now - 60, finished_epoch: clock.now, exit_code: 0, output: "" };

    record_pulls(harness.store, [harness.deployment], harness.deployment.settings.host ?? "server", "server", [report, { ...report, run_id: "pull-2", revision: commit("f"), exit_code: 1 }], clock.now);

    expect(harness.store.host_deployments(harness.deployment.id).map((row) => [row.trigger, row.state, row.out_path, row.revision_id])).toEqual([
      ["agent pull", "failed", null, null], ["agent pull", "confirmed", target_closure, revision],
    ]);
  });

  it("pre-fetches a cached target closure once while held by auto_switch_after", async () => {
    const store = new Store(":memory:");
    const agent = new FakeAgent();
    const cache = new Cache(cache_settings({ id: "fleet", flake: "config", configurations: ["host"], cache_url: "https://cache.example/fleet/", info_url: false, host: "builder" }, 0, flakes), {
      store, agents: new AgentPool("host", agent), now: () => clock.now,
    });
    const harness = declared({ auto_switch: true, auto_switch_after: "10m", cache_url: "https://cache.example/fleet/" }, { store, agent, caches: [cache] });
    harness.agents.add("builder", new FakeAgent());
    place(store, "a", 1);
    store.set_cache_entry("fleet", target_closure, "present", null, clock.now);
    await evaluate(harness, "a");
    await cycle(harness);

    expect(harness.deployment.evaluation().prefetched_system).toBe(target_closure);
    const prefetches = agent.commands.filter((command) => command.includes("Pre-fetching"));
    expect(prefetches).toHaveLength(1);
    expect(prefetches[0]).toContain(target_closure);

    // A second cycle while still held does not pre-fetch the same closure again.
    await cycle(harness);
    expect(agent.commands.filter((command) => command.includes("Pre-fetching"))).toHaveLength(1);

    // Pre-fetch also runs when held by an earlier fleet stage, and is skipped when the fleet is frozen.
    const staged_store = new Store(":memory:");
    const staged_agent = new FakeAgent();
    const staged_cache = new Cache(cache_settings({ id: "fleet", flake: "config", configurations: ["host"], cache_url: "https://cache.example/fleet/", info_url: false, host: "builder" }, 0, flakes), {
      store: staged_store, agents: new AgentPool("host", staged_agent), now: () => clock.now,
    });
    const staged_harness = declared(
      { auto_switch: true, cache_url: "https://cache.example/fleet/" },
      { store: staged_store, agent: staged_agent, caches: [staged_cache], auto_switch_hold: () => ({ level: "info", text: "waiting for canary" }) },
    );
    staged_harness.agents.add("builder", new FakeAgent());
    place(staged_store, "a", 1);
    staged_store.set_cache_entry("fleet", target_closure, "present", null, clock.now);
    staged_store.set_fleet_freeze({ reason: "maintenance", since_epoch: clock.now, by: "admin" });
    await evaluate(staged_harness, "a");
    await cycle(staged_harness);
    expect(staged_harness.deployment.evaluation().prefetched_system).toBeUndefined();
    staged_store.set_fleet_freeze(null);
    await cycle(staged_harness);
    expect(staged_harness.deployment.evaluation().prefetched_system).toBe(target_closure);

    // A failed pre-fetch does not mark prefetched_system, so a later cycle can retry.
    const failing = declared({ auto_switch: true, auto_switch_after: "10m", cache_url: "https://cache.example/fleet/" }, { store: new Store(":memory:"), agent: new FakeAgent(), caches: [] });
    const failing_cache = new Cache(cache_settings({ id: "fleet", flake: "config", configurations: ["host"], cache_url: "https://cache.example/fleet/", info_url: false, host: "builder" }, 0, flakes), {
      store: failing.store, agents: new AgentPool("host", failing.agent), now: () => clock.now,
    });
    const retry_harness = declared({ auto_switch: true, auto_switch_after: "10m", cache_url: "https://cache.example/fleet/" }, { store: failing.store, agent: failing.agent, caches: [failing_cache] });
    retry_harness.agents.add("builder", new FakeAgent());
    place(failing.store, "a", 1);
    failing.store.set_cache_entry("fleet", target_closure, "present", null, clock.now);
    failing.agent.answers.push(["Pre-fetching", result(1)]);
    await evaluate(retry_harness, "a");
    await cycle(retry_harness);
    expect(retry_harness.deployment.evaluation().prefetched_system).toBeUndefined();

    // Inline push_command on a deployment build (when building_cache() is null) marks matching serving cache entries present on success.
    const store2 = new Store(":memory:");
    const agent2 = new FakeAgent();
    const cache2 = new Cache(cache_settings({ id: "fleet", flake: "config", configurations: ["host"], cache_url: "https://cache.example/fleet/", info_url: false, host: "host", push_command: "attic push fleet" }, 0, flakes), {
      store: store2, agents: new AgentPool("host", agent2), now: () => clock.now,
    });
    const inline_harness = declared({ auto_switch: false, cache: "fleet" }, { store: store2, agent: agent2, caches: [cache2] });
    inline_harness.deployment.settings.cache_url = null;
    place(store2, "a", 1);
    await evaluate(inline_harness, "a");
    const build_job = inline_harness.deployment.running_job()!;
    agent2.end(agent2.long_runs.find((run) => run.run_id === build_job.run_id)!, `${target_closure}\n`, 0);
    await cycle(inline_harness);
    expect(store2.system_build(target_closure, "host")?.state).toBe("succeeded");
    expect(store2.cache_entry("fleet", target_closure)?.state).toBe("present");
  });
});
