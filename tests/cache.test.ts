import { describe, expect, it } from "vitest";

import { AgentError, AgentPool } from "../src/server/agents/agent.ts";
import { Cache } from "../src/server/cache.ts";
import { parse_metrics, parse_storage, probe_cache_server, type Fetcher } from "../src/server/cache_server.ts";
import { ConfigError, cache_settings, parse_config, type CacheSettings } from "../src/server/config.ts";
import { build_operation, check_operation, parse_report, push_operation, report_mark, target_row } from "../src/server/nixos/attic.ts";
import { command_marker_token, marker_token_of, type CacheStorageFacts, type ProgramsOperation, type CacheBuildOperation, type CacheCheckOperation, type CachePushOperation } from "../src/shared/operations.ts";
import { Store } from "../src/server/store.ts";
import { announcement, clock, FakeAgent } from "./fake_agent.ts";
import { defined } from "./helpers/defined.ts";

const alpha = `/nix/store/${"a".repeat(32)}-nixos-system-Alpha`;
const beta = `/nix/store/${"b".repeat(32)}-nixos-system-Beta`;
const kernel = `/nix/store/${"k".repeat(32)}-linux`;

const base = {
  id: "fleet",
  flake: "github:owner/fleet",
  configurations: ["Alpha", "Beta"],
  installables: { kernel: "packages.aarch64-linux.kernel" },
  cache_url: "https://cache.example/fleet",
};

function settings(values: Record<string, unknown> = {}): CacheSettings {
  return cache_settings({ ...base, ...values });
}

// A report line, as the operations print them.
function line(name: string, key: string, value: string | number): string {
  return `${report_mark}\t${name}\t${key}\t${value}\n`;
}

function built(name: string, path: string, own: number, missing: string[] = []): string {
  return line(name, "target", path) + line(name, "built", 1) + line(name, "own", own) + missing.map((item) => line(name, "missing", item)).join("");
}

const metadata = line("@flake", "metadata", JSON.stringify({ lastModified: 1, locked: { rev: "0123456789abcdef0123456789abcdef01234567", lastModified: 1 } }));

// ── Harness ──────────────────────────────────────────────────────────────────

interface Harness {
  cache: Cache;
  agent: FakeAgent;
  agents: AgentPool;
  store: Store;
  // What each URL the cache server is asked for answers, by URL; a missing one cannot be reached.
  answers: Map<string, [status: number, body: string]>;
}

// A cache server answering from a table of URLs.
function fake_fetch(answers: Map<string, [number, string]>): Fetcher {
  return async (url) => {
    const answer = answers.get(url);
    if (answer === undefined) throw new Error("connect ECONNREFUSED");
    return { ok: answer[0] >= 200 && answer[0] < 300, status: answer[0], text: async () => answer[1] };
  };
}

const cache_info = "StoreDir: /nix/store\nWantMassQuery: 1\nPriority: 41\n";

function make_cache(values: Record<string, unknown> = {}): Harness {
  const store = new Store(":memory:");
  const agent = new FakeAgent();
  const answers = new Map<string, [number, string]>([["https://cache.example/fleet/nix-cache-info", [200, cache_info]]]);
  const agents = new AgentPool("host", agent);
  const cache = new Cache(settings(values), { store, agents, now: () => clock.now, fetch: fake_fetch(answers) });
  return { cache, agent, agents, store, answers };
}

// Launches a check and ends it with this output.
// A check someone asked for, as a refresh or a new revision asks, run to its end with this output.
async function check(harness: Harness, output: string, exit_code: number | null = 0): Promise<void> {
  await harness.cache.cycle({ force_eval: true });
  harness.agent.end(harness.agent.last_run("cache_check")!, output, exit_code);
  await harness.cache.cycle();
}

// The target's row in the cache's latest reading, failing the test when there is none.
function row(harness: Harness, name: string) {
  return defined(harness.cache.reading()?.rows.find((candidate) => candidate.name === name), `row for ${name}`);
}

// ── Operations ───────────────────────────────────────────────────────────────

describe("check operation", () => {
  it("checks every target against the cache, refreshing a remote flake, under the timeout", () => {
    const timed = check_operation(settings());
    expect(timed).toMatchObject({ kind: "timed", seconds: 1800 });
    const check = (timed as { operation: CacheCheckOperation }).operation;
    expect(check.kind).toBe("cache_check");
    expect(check.cache).toMatchObject({ cache_url: "https://cache.example/fleet", refresh: true, flake: "github:owner/fleet" });
    expect(check.targets.map((target) => [target.name, target.installable])).toEqual([
      ["Alpha", 'github:owner/fleet#nixosConfigurations."Alpha".config.system.build.toplevel'],
      ["Beta", 'github:owner/fleet#nixosConfigurations."Beta".config.system.build.toplevel'],
      ["kernel", "github:owner/fleet#packages.aarch64-linux.kernel"],
    ]);
    const local = (check_operation(settings({ flake: "/etc/nixos" })) as { operation: CacheCheckOperation }).operation;
    expect(local.cache.refresh).toBe(false);
  });

  it("passes the upstream keys whose paths are left out", () => {
    const check = (check_operation(settings({ upstream_keys: ["cache.nixos.org-1", "other-1"] })) as { operation: CacheCheckOperation }).operation;
    expect(check.cache.upstream_keys).toEqual(["cache.nixos.org-1", "other-1"]);
  });

  it("passes a root and list only for targets named in drop_pushed", () => {
    const check = (check_operation(settings({ build_root_dir: "/roots", drop_pushed: ["Alpha"], build_links: { Alpha: "alpha-deploy" } })) as { operation: CacheCheckOperation }).operation;
    expect(check.targets[0]).toMatchObject({ name: "Alpha", link: "/roots/alpha-deploy", list: "/roots/alpha-deploy.closure" });
    expect(check.targets[1]).toMatchObject({ name: "Beta", link: "/roots/fleet-Beta", list: null });
  });
});

describe("build and push operations", () => {
  it("are stopped once they run past build_timeout", () => {
    for (const operation of [build_operation(settings(), "Alpha"), push_operation(settings(), "Alpha", "/nix/store/x")]) {
      expect(operation).toMatchObject({ kind: "timed", seconds: 8 * 3600 });
    }
    expect(build_operation(settings({ build_timeout: "1h" }), "Alpha").seconds).toBe(3600);
  });

  it("build from the latest flake, rooted under its link", () => {
    const build = (build_operation(settings(), "Alpha").operation as CacheBuildOperation);
    expect(build).toMatchObject({ kind: "cache_build", target: { installable: 'github:owner/fleet#nixosConfigurations."Alpha".config.system.build.toplevel', link: null } });
    expect(build.cache).toMatchObject({ build_args: ["--log-format", "internal-json", "-v", "--keep-going", "--print-build-logs"], refresh: true });
    expect((build_operation(settings({ build_progress: false }), "Alpha").operation as CacheBuildOperation).cache.build_args).toEqual(["--keep-going", "--print-build-logs"]);
    expect((push_operation(settings(), "Alpha", "/nix/store/x").operation as CachePushOperation).cache.build_args).not.toContain("internal-json");
    expect(() => build_operation(settings(), "Gone")).toThrow("The cache has no target named Gone");
    const rooted = settings({ build_root_dir: "/roots/", build_links: { Alpha: "alpha-deploy" } });
    expect((build_operation(rooted, "Alpha").operation as CacheBuildOperation).target.link).toBe("/roots/alpha-deploy");
    expect((build_operation(rooted, "Beta").operation as CacheBuildOperation).target.link).toBe("/roots/fleet-Beta");
  });

  it("push the row's store path with push_command", () => {
    expect((push_operation(settings({ push_command: "attic push fleet" }), "Alpha", alpha).operation as CachePushOperation)).toMatchObject({
      kind: "cache_push", path: alpha, cache: { push_command: "attic push fleet" }, target: { name: "Alpha" },
    });
  });
});

// ── Build all ────────────────────────────────────────────────────────────────

describe("build all", () => {
  // The running Build of a target, as its operation names it.
  const build_of = (harness: Harness, name: string) => harness.agent.long_runs.filter((run) => run.command.includes('"kind":"cache_build"') && run.command.includes(`"name":"${name}"`)).pop();
  const messages = (harness: Harness) => harness.store.events("fleet").map((event) => event.message);

  it("builds each target the cache lacks as a Build of its own, one at a time, so a failed target fails only itself", async () => {
    const harness = make_cache();
    await check(harness, built("Alpha", alpha, 1) + built("Beta", beta, 3, [beta]) + metadata);

    const started = await harness.cache.build_all();
    expect(started).toMatchObject({ ok: true, message: "Build all started" });
    const parent = defined(started.job_id, "Build all");
    expect(harness.store.job(parent)).toMatchObject({ kind: "build-all", state: "running", run_id: null, trigger: "manual" });
    expect(harness.cache.running_job()?.id).toBe(parent);
    expect(harness.cache.build_all_refusal()).toContain("already running");
    // Alpha is in the cache already; Beta builds first, and kernel waits for the host.
    expect(build_of(harness, "Alpha")).toBeUndefined();
    expect(build_of(harness, "kernel")).toBeUndefined();
    const beta_run = defined(build_of(harness, "Beta"), "Beta's Build");
    const beta_job = defined(harness.store.child_jobs(parent)[0], "Beta's job");
    expect(beta_job).toMatchObject({ kind: "build-target", parent_job_id: parent, trigger: "manual", target: "Beta" });

    harness.agent.end(beta_run, "error: builder failed\n", 1);
    await harness.cache.cycle();
    expect(harness.store.job(beta_job.id)?.state).toBe("failed");
    expect(harness.store.job(parent)?.state).toBe("running");
    const kernel_run = defined(build_of(harness, "kernel"), "kernel's Build");

    harness.agent.end(kernel_run, built("kernel", kernel, 1), 0);
    await harness.cache.cycle();

    const ended = harness.store.job(parent)!;
    expect(ended).toMatchObject({ state: "failed", error: "1 of 3 targets failed: Beta" });
    expect(ended.output).toContain("Alpha: " + alpha + " is in the cache already, so it is not built again");
    const children = harness.store.child_jobs(parent);
    expect(children.map((child) => child.state)).toEqual(["failed", "succeeded"]);
    expect(harness.cache.reading()?.build_all?.results).toEqual([
      { name: "Alpha", result: "present", seconds: null, job_id: null },
      { name: "Beta", result: "failed", seconds: 0, job_id: children[0]!.id },
      { name: "kernel", result: "ok", seconds: 0, job_id: children[1]!.id },
    ]);
    expect(row(harness, "kernel").pushed).toBe("All 1");
    expect(messages(harness)).toContain("Build all failed: 2 of 3 targets built (failed: Beta; built: kernel; in the cache already: Alpha)");
    expect(harness.cache.running_job()).toBeNull();

    // A later check keeps the last Build all.
    await check(harness, built("Alpha", alpha, 1) + built("Beta", beta, 3) + metadata);
    expect(harness.cache.reading()?.build_all?.job_id).toBe(parent);
  });

  it("succeeds once every target is built or in the cache, and names a Build that built but could not push", async () => {
    const harness = make_cache({ configurations: ["Alpha"], installables: {} });
    const started = await harness.cache.build_all();
    harness.agent.end(defined(build_of(harness, "Alpha"), "Alpha's Build"), built("Alpha", alpha, 1), 0);
    await harness.cache.cycle();
    expect(harness.store.job(started.job_id!)).toMatchObject({ state: "succeeded", error: null, progress: "1 of 1 targets built (built: Alpha)" });
    expect(messages(harness)).toContain("Build all finished: 1 of 1 targets built (built: Alpha)");

    // Alpha is in the cache now, so a second Build all skips it and succeeds at once.
    const skipped = await harness.cache.build_all();
    expect(harness.store.job(skipped.job_id!)?.state).toBe("succeeded");
    expect(harness.cache.reading()?.build_all?.results[0]).toMatchObject({ name: "Alpha", result: "present" });

    const pushing = make_cache({ configurations: ["Alpha"], installables: {} });
    const again = await pushing.cache.build_all();
    pushing.agent.end(defined(build_of(pushing, "Alpha"), "Alpha's Build"), built("Alpha", alpha, 1, [alpha]), 1);
    await pushing.cache.cycle();
    expect(pushing.cache.reading()?.build_all?.results[0]).toMatchObject({ name: "Alpha", result: "push_failed" });
    expect(pushing.store.job(again.job_id!)?.state).toBe("failed");
  });

  it("builds side by side on each of the cache's hosts that is up, one target at a time on each", async () => {
    const harness = make_cache({ host: ["orbit", "tide"] });
    const orbit = new FakeAgent();
    const tide = new FakeAgent();
    harness.agents.add("orbit", orbit);
    harness.agents.add("tide", tide);
    const started = await harness.cache.build_all();
    expect(orbit.long_runs.map((run) => run.command.includes('"name":"Alpha"'))).toEqual([true]);
    expect(tide.long_runs.map((run) => run.command.includes('"name":"Beta"'))).toEqual([true]);
    expect(harness.store.job(started.job_id!)?.progress).toBe("0 of 3 targets done; building Alpha, Beta; 1 to start");

    orbit.end(orbit.long_runs[0]!, built("Alpha", alpha, 1), 0);
    await harness.cache.cycle();
    expect(orbit.long_runs.at(-1)?.command).toContain('"name":"kernel"');
    expect(tide.long_runs).toHaveLength(1);
  });

  it("waits while another system builds on the host, and while another job builds the same store path", async () => {
    const harness = make_cache({ configurations: ["Alpha"], installables: {} });
    await check(harness, built("Alpha", alpha, 1, [alpha]) + metadata);
    const other = harness.store.create_job({ deployment_id: "web", kind: "build", command: "{}", agent: "elsewhere", run_id: "web-build", trigger: "manual", started_epoch: clock.now });
    harness.store.start_system_build(alpha, "elsewhere", null, other, clock.now);
    const started = await harness.cache.build_all();
    expect(build_of(harness, "Alpha")).toBeUndefined();
    expect(harness.store.job(started.job_id!)?.progress).toBe("0 of 1 targets done; 1 to start");

    harness.store.finish_job(other, "succeeded", 0, null, clock.now);
    harness.store.set_cache_entry("fleet", alpha, "present", other, clock.now);
    await harness.cache.cycle();
    expect(harness.store.job(started.job_id!)).toMatchObject({ state: "succeeded" });
    expect(harness.cache.reading()?.build_all?.results[0]).toMatchObject({ result: "present" });
  });

  it("records a Build that could not start as a failed child and goes on with the others", async () => {
    const harness = make_cache({ configurations: ["Alpha"], installables: { kernel: "packages.aarch64-linux.kernel" } });
    harness.agent.start_error = new AgentError("disk full");
    const started = await harness.cache.build_all();
    harness.agent.start_error = null;
    const [failed] = harness.store.child_jobs(started.job_id!);
    expect(failed).toMatchObject({ kind: "build-target", state: "failed", parent_job_id: started.job_id, target: "Alpha" });
    await harness.cache.cycle();
    harness.agent.end(defined(build_of(harness, "kernel"), "kernel's Build"), built("kernel", kernel, 1), 0);
    await harness.cache.cycle();
    expect(harness.cache.reading()?.build_all?.results.map((result) => result.result)).toEqual(["failed", "ok"]);
  });

  it("stops its running Builds and starts no more when stopped, ending once they have", async () => {
    const harness = make_cache();
    const started = await harness.cache.build_all();
    const parent = started.job_id!;
    expect(await harness.cache.stop_before_start(999, "ada")).toBeNull();
    expect(await harness.cache.stop_before_start(parent, "ada")).toMatchObject({ ok: true, job_id: parent });
    expect(harness.store.job(parent)).toMatchObject({ state: "stopped", error: "Stopped by ada: 0 of 3 targets built (stopped or not started: Alpha, Beta, kernel)" });
    expect(harness.agent.long_runs).toHaveLength(1);
    expect(harness.cache.reading()?.build_all?.results.map((result) => result.result)).toEqual(["stopped", "not_started", "not_started"]);
  });

  it("carries on a Build all an older server started as one run", async () => {
    const harness = make_cache();
    await check(harness, built("Alpha", alpha, 1, [alpha]) + built("Beta", beta, 3) + metadata);
    const job_id = harness.store.create_job({ deployment_id: "fleet", kind: "build-all", command: JSON.stringify({ kind: "cache_build_all" }), agent: null, run_id: "fleet-build-all", trigger: "manual", started_epoch: clock.now });
    await harness.agent.start("fleet-build-all", { kind: "cache_build_all" } as never);
    harness.agent.end(harness.agent.last_run("cache_build_all")!, `Alpha: ok\n${line("Alpha", "build", "ok")}${line("Alpha", "build_seconds", 42)}${built("Alpha", alpha, 1)}`
      + line("Beta", "error", "error: boom") + line("Beta", "build", "eval_failed"), 1);
    await harness.cache.cycle();

    expect(harness.store.job(job_id)?.state).toBe("failed");
    expect(harness.cache.reading()?.build_all?.results).toEqual([
      { name: "Alpha", result: "ok", seconds: 42 },
      { name: "Beta", result: "eval_failed", seconds: null },
      { name: "kernel", result: "not_reported", seconds: null },
    ]);
    expect(row(harness, "Beta").status).toBe("failed");
    expect(messages(harness)).toContain("Build all failed: 1 of 3 targets built; Exited with status 1");
  });
});

// ── Rows ─────────────────────────────────────────────────────────────────────

describe("rows", () => {
  it("are online when built and pushed, with the revision", async () => {
    const harness = make_cache();
    await check(harness, built("Alpha", alpha, 12) + built("Beta", beta, 3) + built("kernel", kernel, 1) + metadata);
    const reading = harness.cache.reading()!;
    expect(reading.status).toBe("online");
    expect(reading.revision).toBe("0123456789abcdef0123456789abcdef01234567");
    expect(row(harness, "Alpha")).toMatchObject({ pushed: "All 12", target: alpha, pushed_ok: true, summary: "Built and pushed" });
    expect(reading.messages[0]?.text).toBe("3 of 3 targets built, 3 fully pushed");
  });

  it("are pending with missing paths, capped at missing_limit", async () => {
    const harness = make_cache({ missing_limit: 1 });
    await check(harness, built("Alpha", alpha, 12, ["/nix/store/dddd-dep", "/nix/store/ffff-dep"]) + built("Beta", beta, 3) + built("kernel", kernel, 1));
    expect(harness.cache.reading()?.status).toBe("warning");
    expect(row(harness, "Alpha")).toMatchObject({ pushed: "2 of 12 missing", summary: "2 of 12 paths are not in the cache", missing_count: 2, missing: ["/nix/store/dddd-dep"] });
  });

  it("are pending when not built, with the root's own state", async () => {
    const harness = make_cache();
    await check(harness, line("Alpha", "target", alpha) + line("Alpha", "built", 0) + line("Alpha", "own", 1) + line("Alpha", "missing", alpha)
      + line("Beta", "target", beta) + line("Beta", "built", 0) + line("Beta", "own", 1));
    expect(harness.cache.reading()?.status).toBe("warning");
    expect(row(harness, "Alpha")).toMatchObject({ built: false, pushed: "No", summary: "Not built from the latest flake" });
    expect(row(harness, "Beta").built).toBe(true);
  });

  it("run on the most preferred of their hosts that is connected", async () => {
    const harness = make_cache({ host: ["orbit", "host"] });
    await harness.cache.cycle();
    expect(harness.store.jobs({ include_evaluations: true })[0]?.agent).toBe("host");

    harness.agents.add("orbit", new FakeAgent());
    expect(harness.cache.host()).toBe("orbit");
  });

  it("count a target another host built and pushed as kept only in the cache", async () => {
    const harness = make_cache({ configurations: ["Alpha"], installables: {} });
    await check(harness, line("Alpha", "target", alpha) + line("Alpha", "built", 0) + line("Alpha", "own", 1));
    expect(harness.cache.reading()?.status).toBe("online");
    expect(row(harness, "Alpha")).toMatchObject({ built: true, local: false, pushed: "Yes", summary: "Pushed, kept only in the cache" });
  });

  it("take their pending status from pending_status", async () => {
    const harness = make_cache({ configurations: ["Alpha"], installables: {}, pending_status: "failed" });
    await check(harness, line("Alpha", "target", alpha) + line("Alpha", "built", 0) + line("Alpha", "own", 1) + line("Alpha", "missing", alpha));
    expect(harness.cache.reading()?.status).toBe("failed");
  });

  it("fail on a failed evaluation and leave unchecked targets unavailable", async () => {
    const harness = make_cache();
    await check(harness, line("Alpha", "error", "error: attribute missing"));
    expect(harness.cache.reading()?.status).toBe("failed");
    expect(row(harness, "Alpha").summary).toBe("Evaluation failed: error: attribute missing");
    expect(row(harness, "Beta").status).toBe("unavailable");
  });

  it("are unavailable when the cache does not answer", async () => {
    const harness = make_cache();
    await check(harness, built("Alpha", alpha, 5) + line("Alpha", "cache_error", "unable to download"));
    expect(row(harness, "Alpha")).toMatchObject({ status: "unavailable", pushed: "Unknown" });
  });

  it("say when a pushed target is kept only in the cache, and refuse to push it", async () => {
    const harness = make_cache({ push_command: "attic push fleet" });
    await check(harness, line("Alpha", "target", alpha) + line("Alpha", "built", 1) + line("Alpha", "local", 0) + line("Alpha", "own", 2));
    expect(row(harness, "Alpha")).toMatchObject({ status: "online", summary: "Pushed, kept only in the cache", local: false });
    expect(harness.cache.action_refusal("push", "Alpha")).toContain("kept only in the cache");
  });

  it("drop a reported target that is not a store path, failing its row", () => {
    const report = parse_report(line("Alpha", "target", "/etc/../tmp/system") + line("Alpha", "built", 1) + line("Beta", "target", "") + line("Beta", "build", "failed"), null);

    expect(report.targets.get("Alpha")).toEqual({ missing: [], built: "1", error: 'Reported "/etc/../tmp/system" as its store path, which is not one' });
    expect(report.targets.get("Beta")).toEqual({ missing: [], build: "failed" });
    expect(target_row(settings(), "Alpha", report.targets.get("Alpha"))).toMatchObject({ target: null, status: "failed" });
  });

  it("ignore output that is not a report line", () => {
    expect(parse_report(`Alpha\ttarget\t${alpha}\nbuilding '/nix/store/x.drv'...\n`, null).targets.size).toBe(0);
  });
});

// ── Checks ───────────────────────────────────────────────────────────────────

describe("checks", () => {
  it("run as a long run on the host, left out of the job history", async () => {
    const harness = make_cache();
    await harness.cache.cycle();
    const job = harness.cache.running_job()!;
    expect([job.kind, job.trigger, job.agent]).toEqual(["check", "schedule", null]);
    expect(harness.store.jobs()).toHaveLength(0);
    expect(harness.store.jobs({ include_evaluations: true })).toHaveLength(1);
  });

  it("read only the report lines with their run's marker token once the run printed it", async () => {
    const harness = make_cache();
    await harness.cache.cycle();
    const run = harness.agent.last_run("cache_check")!;
    const token = marker_token_of(run.operation)!;
    const tokened = (name: string, key: string, value: string | number) => `${report_mark} ${token}\t${name}\t${key}\t${value}\n`;
    const real = tokened("Alpha", "target", alpha) + tokened("Alpha", "built", 1) + tokened("Alpha", "own", 1);
    harness.agent.end(run, `${announcement(run.operation)}${line("Alpha", "target", beta)}${line("Beta", "error", "forged")}${real}`, 0);
    await harness.cache.cycle();

    expect(command_marker_token(defined(harness.store.job(defined(harness.store.jobs({ include_evaluations: true })[0]).id)).command)).toBe(token);
    expect(row(harness, "Alpha")).toMatchObject({ target: alpha });
    expect(row(harness, "Beta").target).toBeNull();
    expect(row(harness, "Beta").summary).not.toContain("forged");
  });

  it("keep the previous reading while they run, showing progress", async () => {
    const harness = make_cache();
    await check(harness, built("Alpha", alpha, 1));
    const before = harness.cache.reading();
    await harness.cache.cycle({ force_eval: true });
    harness.agent.write(harness.agent.last_run("cache_check")!, line("Alpha", "target", alpha));
    await harness.cache.cycle();
    expect(harness.cache.reading()).toEqual(before);
    expect(harness.cache.running_job()?.progress).toBe("1 of 3 targets evaluated");
  });

  it("are unavailable when they report nothing, or could not start", async () => {
    const silent = make_cache();
    await check(silent, "", 1);
    expect(silent.cache.reading()?.status).toBe("unavailable");

    const offline = make_cache();
    offline.agent.start_error = new AgentError("No agent named 'builder' is connected", true);
    await offline.cache.cycle();
    expect(offline.cache.reading()?.messages[0]?.text).toContain("Could not start the check");
    expect(offline.cache.running_job()).toBeNull();
  });

  it("name a timeout and keep what was reported", async () => {
    const harness = make_cache();
    await check(harness, built("Alpha", alpha, 1), 124);
    expect(harness.store.jobs({ include_evaluations: true })[0]).toMatchObject({ state: "failed", error: "Timed out after 30 minutes" });
    expect(harness.cache.reading()?.messages.at(-1)?.text).toBe("The check ended badly: Timed out after 30 minutes");
  });

  it("keep running when the host does not answer a poll", async () => {
    const harness = make_cache();
    await harness.cache.cycle();
    harness.agent.poll_error = new AgentError("No agent named 'host' is connected", true);
    await harness.cache.cycle();
    expect(harness.cache.running_job()).not.toBeNull();
  });
});

// ── Actions ──────────────────────────────────────────────────────────────────

describe("actions", () => {
  async function checked(values: Record<string, unknown> = {}, alpha_built = true): Promise<Harness> {
    const harness = make_cache(values);
    const alpha_lines = alpha_built ? built("Alpha", alpha, 1, [alpha]) : line("Alpha", "target", alpha) + line("Alpha", "built", 0) + line("Alpha", "own", 1) + line("Alpha", "missing", alpha);
    await check(harness, alpha_lines + built("Beta", beta, 3) + metadata);
    return harness;
  }

  it("build a target as a job", async () => {
    const harness = await checked();
    const outcome = await harness.cache.act("build", "Alpha");
    expect(outcome).toMatchObject({ ok: true, message: "Build of Alpha started" });
    expect(harness.cache.running_job()?.kind).toBe("build-target");
    expect(harness.store.jobs()[0]?.command).toContain("cache_build");
  });

  it("refuse an untracked target and a second job, and build a target before pushing it", async () => {
    const harness = await checked();
    expect((await harness.cache.act("build", "Gamma")).message).toContain("not a tracked target");
    expect((await harness.cache.act("push", "Alpha")).message).toContain("No push_command");

    const unbuilt = await checked({ push_command: "attic push fleet" }, false);
    expect((await unbuilt.cache.act("push", "Alpha")).message).toBe("Build of Alpha started; Alpha is not built here from the latest flake, so it is built first and then pushed");
    expect(unbuilt.cache.running_job()?.kind).toBe("build-target");

    await harness.cache.act("build", "Alpha");
    expect((await harness.cache.act("build", "Beta")).message).toContain("already running");
  });

  it("push the row's store path", async () => {
    const harness = await checked({ push_command: "attic push fleet", retry_push: false });
    expect((await harness.cache.act("push", "Alpha")).ok).toBe(true);
    expect(harness.cache.running_job()?.command).toContain("attic push fleet");
    expect(harness.cache.running_job()?.command).toContain(alpha);
  });

  it("push from the host that read the row, even once a more preferred host is up", async () => {
    const harness = await checked({ push_command: "attic push fleet", retry_push: false, host: ["orbit", "host"] });
    expect(row(harness, "Alpha").host).toBe("host");
    harness.agents.add("orbit", new FakeAgent());

    await harness.cache.act("push", "Alpha");

    expect(harness.cache.running_job()?.agent).toBe("host");
  });

  it("update only their own row once they finish", async () => {
    const harness = await checked({ push_command: "attic push fleet", retry_push: false });
    await harness.cache.act("push", "Alpha");
    harness.agent.end(harness.agent.last_run("attic push")!, `pushing...\n${built("Alpha", alpha, 1)}`, 0);
    await harness.cache.cycle();
    expect(row(harness, "Alpha").pushed).toBe("All 1");
    expect(row(harness, "Beta").pushed).toBe("All 3");
    expect(harness.cache.reading()?.revision).toBe("0123456789abcdef0123456789abcdef01234567");
    expect(harness.store.events("fleet").map((event) => event.message)).toContain("Push of Alpha finished");
    expect(harness.store.jobs()[0]?.progress).toBe("pushing...");
  });

  it("keep the reading when a failed build reported nothing", async () => {
    const harness = await checked();
    const before = harness.cache.reading();
    await harness.cache.act("build", "Alpha");
    harness.agent.end(harness.agent.last_run("cache_build")!, "error: build failed\n", 1);
    await harness.cache.cycle();
    expect(harness.cache.reading()).toEqual(before);
    expect(harness.store.events("fleet")[0]?.message).toBe("Build failed: Exited with status 1");
  });
});

// ── Cache server ─────────────────────────────────────────────────────────────

describe("cache server", () => {
  const endpoints = { health_url: "https://cache.example/health", metrics_url: "https://cache.example/metrics", size_metric: "attic_storage_bytes" };
  const metrics_text = [
    "# HELP attic_storage_bytes Bytes stored.",
    "# TYPE attic_storage_bytes gauge",
    'attic_storage_bytes{backend="local"} 1024',
    'attic_storage_bytes{backend="s3"} 2048',
    "http_requests_total 17",
    "garbage line",
  ].join("\n");

  it("reads nix-cache-info beside an http cache by default, and nothing for another store", () => {
    expect(settings().info_url).toBe("https://cache.example/fleet/nix-cache-info");
    expect(settings({ cache_url: "https://cache.example/fleet/" }).info_url).toBe("https://cache.example/fleet/nix-cache-info");
    expect(settings({ cache_url: "ssh://builder" }).info_url).toBeNull();
    expect(settings({ info_url: false }).info_url).toBeNull();
  });

  it("parses Prometheus samples, skipping comments and unreadable lines", () => {
    expect(parse_metrics(metrics_text)).toEqual([
      { name: 'attic_storage_bytes{backend="local"}', value: 1024 },
      { name: 'attic_storage_bytes{backend="s3"}', value: 2048 },
      { name: "http_requests_total", value: 17 },
    ]);
  });

  it("is online with its info, health and size", async () => {
    const harness = make_cache(endpoints);
    harness.answers.set("https://cache.example/health", [200, "OK"]);
    harness.answers.set("https://cache.example/metrics", [200, metrics_text]);

    await harness.cache.cycle();

    const server = harness.cache.server_reading()!;
    expect(server).toMatchObject({ status: "online", healthy: true, size_bytes: 3072, info: { StoreDir: "/nix/store", Priority: "41" } });
    expect(server.metrics.map((sample) => sample.name)).toEqual(['attic_storage_bytes{backend="local"}', 'attic_storage_bytes{backend="s3"}']);
  });

  it("raises server_status when unhealthy or unreachable, and notes the change", async () => {
    const harness = make_cache({ ...endpoints, server_status: "failed" });
    harness.answers.set("https://cache.example/health", [200, "OK"]);
    harness.answers.set("https://cache.example/metrics", [200, metrics_text]);
    await harness.cache.cycle();
    harness.answers.set("https://cache.example/health", [503, "database down"]);

    await harness.cache.cycle();

    expect(harness.cache.server_reading()).toMatchObject({ status: "failed", healthy: false });
    expect(harness.store.events("fleet")[0]?.message).toBe("Cache server now failed: Not healthy: https://cache.example/health answered 503: database down");
  });

  it("is unavailable when nix-cache-info cannot be read, and is left alone with no endpoints", async () => {
    const unreachable = await probe_cache_server(settings({ cache_url: "https://elsewhere.example" }), fake_fetch(new Map()), clock.now);
    expect(unreachable?.messages[0]?.text).toContain("Could not reach https://elsewhere.example/nix-cache-info");
    expect(unreachable?.status).toBe("warning");
    expect(await probe_cache_server(settings({ info_url: false }), fake_fetch(new Map()), clock.now)).toBeNull();
  });
});

// ── Storage and Collect now ──────────────────────────────────────────────────

describe("the cache server's storage", () => {
  const storage = { gc_unit: "attic-gc.service", storage_path: "/srv/attic", retention: "30 days" };
  const last_run = { active_state: "inactive", result: "success", started_epoch: 1000, finished_epoch: 1300, exit_status: 0 };

  // Answers the storage read with these facts.
  function answer(harness: Harness, facts: Partial<CacheStorageFacts>, exit_code = 0): void {
    harness.agent.answers.length = 0;
    const stdout = JSON.stringify({ unit: last_run, used_bytes: 28e9, size_bytes: 44e9, error: null, ...facts });
    harness.agent.answers.push(["cache_storage", { exit_code, stdout: exit_code === 0 ? stdout : "", stderr: exit_code === 0 ? "" : "No agent named 'host' is connected" }]);
  }

  it("reads gc_unit, storage_path and retention, checking the unit and the path", () => {
    expect(settings(storage)).toMatchObject({ ...storage, require_sudo: true });
    expect(settings()).toMatchObject({ gc_unit: null, storage_path: null, retention: null });
    expect(() => settings({ gc_unit: "attic gc" })).toThrow("must name a systemd service");
    expect(() => settings({ gc_unit: "attic-gc.timer" })).toThrow("must name a systemd service");
    expect(() => settings({ storage_path: "srv/attic" })).toThrow("must be an absolute path");
  });

  it("keeps the unit's last run and the disk's usage, which becomes the cache's size, beside the endpoints", async () => {
    const harness = make_cache(storage);
    answer(harness, {});
    await harness.cache.cycle();
    const server = harness.cache.server_reading()!;
    expect(server.status).toBe("online");
    expect(server.size_bytes).toBe(28e9);
    expect(server.info).toMatchObject({ StoreDir: "/nix/store" });
    expect(server.storage).toEqual({
      retention: "30 days", used_bytes: 28e9, size_bytes: 44e9, error: null,
      gc: { unit: "attic-gc.service", running: false, result: "success", started_epoch: 1000, finished_epoch: 1300, exit_status: 0 },
    });
    expect(harness.agent.operations).toContainEqual({ kind: "cache_storage", unit: "attic-gc.service", path: "/srv/attic" });
    expect(harness.store.samples({ owner_id: "fleet", metrics: ["cache_size_bytes"], since_epoch: 0 }).map((sample) => sample.value)).toEqual([28e9]);
  });

  it("shows a running collection, with no end from its earlier run", async () => {
    const harness = make_cache({ ...storage, info_url: false });
    answer(harness, { unit: { ...last_run, active_state: "activating", started_epoch: 2000, finished_epoch: 1300 } });
    await harness.cache.cycle();
    expect(harness.cache.server_reading()?.storage?.gc).toMatchObject({ running: true, started_epoch: 2000, finished_epoch: null });
  });

  it("warns when the last collection failed", async () => {
    const harness = make_cache({ ...storage, info_url: false });
    answer(harness, {});
    await harness.cache.cycle();
    answer(harness, { unit: { ...last_run, result: "exit-code", exit_status: 1 } });
    await harness.cache.cycle();
    const server = harness.cache.server_reading()!;
    expect(server.status).toBe("warning");
    expect(server.messages).toContainEqual({ level: "warning", text: "Garbage collection last failed: exit-code" });
    expect(harness.store.events("fleet")[0]?.message).toBe("Cache server now warning: Garbage collection last failed: exit-code");
  });

  it("keeps what the last read found when one fails, noting it once and once more when it works again", async () => {
    const harness = make_cache({ ...storage, info_url: false });
    answer(harness, {});
    await harness.cache.cycle();
    answer(harness, {}, -1);
    await harness.cache.cycle();
    await harness.cache.cycle();
    const failed = harness.store.events("fleet").filter((event) => event.message.startsWith("Could not read the cache server's storage"));
    expect(failed.map((event) => event.message)).toEqual(["Could not read the cache server's storage: No agent named 'host' is connected"]);
    expect(harness.cache.server_reading()?.storage).toMatchObject({ used_bytes: 28e9, error: "No agent named 'host' is connected", retention: "30 days" });
    answer(harness, {});
    await harness.cache.cycle();
    expect(harness.store.events("fleet")[0]?.message).toBe("Reading the cache server's storage works again");
    expect(harness.cache.server_reading()?.storage?.error).toBeNull();
  });

  it("shows retention alone without asking the host, and reads nothing when none is set", async () => {
    const harness = make_cache({ retention: "30 days", info_url: false });
    await harness.cache.cycle();
    expect(harness.cache.server_reading()?.storage).toEqual({ retention: "30 days", used_bytes: null, size_bytes: null, gc: null, error: null });
    expect(harness.agent.operations.some((operation) => operation.kind === "cache_storage")).toBe(false);
    const bare = make_cache({ info_url: false });
    await bare.cache.cycle();
    expect(bare.cache.server_reading()).toBeNull();
  });

  it("parses only a JSON object, giving defaults for fields of the wrong type", () => {
    expect(parse_storage("not json")).toBeNull();
    expect(parse_storage("3")).toBeNull();
    expect(parse_storage(JSON.stringify({ unit: { result: "success", started_epoch: "x" }, used_bytes: "1" }))).toEqual({
      unit: { active_state: "", result: "success", started_epoch: null, finished_epoch: null, exit_status: null }, used_bytes: null, size_bytes: null, error: null,
    });
  });

  it("starts gc_unit as a collect job on the cache's first host, and reads the storage again once it ends", async () => {
    const harness = make_cache({ ...storage, info_url: false, require_sudo: false });
    answer(harness, {});
    expect(harness.cache.collect_refusal()).toBeNull();
    const outcome = await harness.cache.collect("alice");
    expect(outcome).toMatchObject({ ok: true, message: "Garbage collection started" });
    const job = harness.cache.running_job()!;
    expect([job.kind, job.trigger, job.agent]).toEqual(["collect", "alice", null]);
    const run = harness.agent.last_run("attic-gc.service")!;
    const operation = run.operation as ProgramsOperation;
    expect(operation.steps.map((step) => step.argv)).toEqual([["systemctl", "start", "attic-gc.service"]]);
    expect(operation.host_unit).toEqual({ unit: "attic-gc.service", sudo: false });
    expect(harness.cache.collect_refusal()).toBe("A job is already running for this cache");
    expect((await harness.cache.collect()).ok).toBe(false);

    // Superseding leaves a collection running.
    await harness.cache.cycle();
    expect(harness.cache.running_job()?.id).toBe(job.id);

    const reads = () => harness.agent.operations.filter((candidate) => candidate.kind === "cache_storage").length;
    const before = reads();
    harness.agent.end(run, "Finished\n", 0);
    await harness.cache.cycle();
    expect(harness.store.job(job.id)?.state).toBe("succeeded");
    expect(reads()).toBeGreaterThanOrEqual(before + 2);
    expect(harness.store.events("fleet").some((event) => event.message === "Garbage collection finished")).toBe(true);
  });

  it("starts gc_unit under sudo by default, and notes a collection that failed", async () => {
    const harness = make_cache({ ...storage, info_url: false });
    answer(harness, {});
    await harness.cache.collect();
    const run = harness.agent.last_run("attic-gc.service")!;
    expect((run.operation as ProgramsOperation).steps[0]?.argv).toEqual(["sudo", "-n", "systemctl", "start", "attic-gc.service"]);
    harness.agent.end(run, "", 1);
    await harness.cache.cycle();
    expect(harness.store.events("fleet").some((event) => event.message.startsWith("Garbage collection failed"))).toBe(true);
  });

  it("refuses Collect now without gc_unit, and says why one could not start", async () => {
    const harness = make_cache({ info_url: false });
    expect(await harness.cache.collect()).toEqual({ ok: false, message: "No gc_unit is set, so X-Nix cannot collect this cache's garbage", job_id: null });
    const broken = make_cache({ ...storage, info_url: false });
    broken.agent.start_error = new AgentError("refused");
    const outcome = await broken.cache.collect();
    expect(outcome).toMatchObject({ ok: false, message: "Could not start the garbage collection: refused" });
  });
});

// ── Config ───────────────────────────────────────────────────────────────────

describe("config", () => {
  it("needs a cache_url and something to track", () => {
    expect(() => cache_settings({ id: "c", configurations: ["A"] })).toThrow(ConfigError);
    expect(() => cache_settings({ id: "c", cache_url: "https://c" })).toThrow(ConfigError);
  });

  it("takes one host or a list of them, most preferred first", () => {
    expect(settings().hosts).toEqual([]);
    expect(settings({ host: "orbit" }).hosts).toEqual(["orbit"]);
    expect(settings({ host: ["orbit", "hearth"] }).hosts).toEqual(["orbit", "hearth"]);
    expect(() => settings({ host: ["orbit", 3] })).toThrow("must be a host name or a list of host names");
  });

  it("shares one id space with deployments", () => {
    expect(() => parse_config({ deployments: [{ id: "fleet" }], caches: [base] })).toThrow("Two flakes, deployments or caches");
  });
});

// ── Push retry ───────────────────────────────────────────────────────────────

describe("pushing what the cache lacks", () => {
  const partly_pushed = built("Alpha", alpha, 12) + built("Beta", beta, 3, ["/nix/store/dddd-dep"]) + built("kernel", kernel, 1);

  it("follows a check that finds a target built here but not fully pushed, pushing it where it was built", async () => {
    const harness = make_cache({ push_command: "attic push fleet" });
    await check(harness, partly_pushed);
    const job = harness.cache.running_job()!;
    expect([job.kind, job.trigger, job.agent]).toEqual(["push", "revision", row(harness, "Beta").host]);
    expect(job.parent_job_id).toBe(harness.store.jobs({ kind: "check" })[0]!.id);
    expect(job.command).toContain(beta);
    expect(harness.store.cache_entry("fleet", beta)).toMatchObject({ state: "pushing", job_id: job.id });
    expect(harness.store.cache_entry("fleet", alpha)?.state).toBe("present");
    expect(harness.store.system_build(beta, "host")).toMatchObject({ state: "succeeded" });
    expect(harness.store.events(harness.cache.id).some((event) => event.message.startsWith("Push of Beta started: the cache lacks"))).toBe(true);
  });

  it("keeps a push that succeeded as present, and backs off after one that failed", async () => {
    const harness = make_cache({ push_command: "attic push fleet" });
    await check(harness, partly_pushed);
    harness.agent.end(harness.agent.last_run("cache_push")!, "", 1);
    await harness.cache.cycle();
    expect(harness.store.cache_entry("fleet", beta)).toMatchObject({ state: "failed", attempts: 1 });
    // The cycle after the failure neither pushes again at once nor checks before its interval; a refresh checks.
    await harness.cache.cycle();
    expect(harness.cache.running_job()).toBeNull();
    await harness.cache.cycle({ force_eval: true });
    expect(harness.cache.running_job()?.kind).toBe("check");
    harness.agent.end(harness.agent.last_run("cache_check")!, partly_pushed, 0);
    await harness.cache.cycle();
    expect(harness.cache.running_job()).toBeNull();

    clock.now += 900;
    await harness.cache.cycle();
    const push = harness.cache.running_job()!;
    expect(push.kind).toBe("push");
    harness.agent.end(harness.agent.last_run("cache_push")!, built("Beta", beta, 3), 0);
    await harness.cache.cycle();
    expect(harness.store.cache_entry("fleet", beta)).toMatchObject({ state: "present", attempts: 0, job_id: push.id });
  });

  it("backs off after a failed push even when its report says what the cache lacks", async () => {
    const harness = make_cache({ push_command: "attic push fleet" });
    await check(harness, partly_pushed);
    harness.agent.end(harness.agent.last_run("cache_push")!, built("Beta", beta, 3, ["/nix/store/dddd-dep"]), 1);
    await harness.cache.cycle();
    expect(harness.store.cache_entry("fleet", beta)).toMatchObject({ state: "failed", attempts: 1 });
    expect(harness.cache.running_job()).toBeNull();
    expect(harness.store.jobs({ kind: "push" })).toHaveLength(1);
  });

  it("forgets the build of a path a push finds gone from its host's store, so it does not push it again", async () => {
    const harness = make_cache({ push_command: "attic push fleet" });
    await check(harness, partly_pushed);
    const gone = line("Beta", "target", beta) + line("Beta", "built", 0) + line("Beta", "own", 1) + line("Beta", "missing", beta);
    harness.agent.end(harness.agent.last_run("cache_push")!, gone, 1);
    await harness.cache.cycle();
    expect(harness.store.system_build(beta, "host")).toBeNull();
    expect(harness.store.cache_entry("fleet", beta)).toMatchObject({ state: "failed", attempts: 1 });
    clock.now += 900;
    await harness.cache.cycle();
    expect(harness.cache.running_job()?.kind).not.toBe("push");
    expect(harness.store.jobs({ kind: "push" })).toHaveLength(1);
  });

  it("leaves alone a fully pushed cache, an unbuilt target, and a cache without push_command or with retry_push off", async () => {
    for (const [values, output] of [
      [{ push_command: "attic push fleet" }, built("Alpha", alpha, 12) + built("Beta", beta, 3) + built("kernel", kernel, 1)],
      [{ push_command: "attic push fleet" }, line("Alpha", "target", alpha) + line("Alpha", "built", 0) + line("Alpha", "own", 1) + line("Alpha", "missing", alpha)],
      [{}, partly_pushed],
      [{ push_command: "attic push fleet", retry_push: false }, partly_pushed],
    ] as const) {
      const harness = make_cache(values);
      await check(harness, output);
      expect(harness.cache.running_job()).toBeNull();
    }
  });

  it("marks every entry unknown after a garbage collection, and checks again at once", async () => {
    const harness = make_cache({ gc_unit: "atticd-gc.service" });
    await check(harness, built("Alpha", alpha, 12));
    expect(harness.store.cache_entry("fleet", alpha)?.state).toBe("present");
    await harness.cache.collect();
    harness.agent.end(harness.agent.last_run("systemctl")!, "", 0);
    await harness.cache.cycle();
    expect(harness.store.cache_entry("fleet", alpha)?.state).toBe("unknown");
    expect(harness.cache.running_job()).toMatchObject({ kind: "check", parent_job_id: harness.store.jobs({ kind: "collect" })[0]!.id });
  });
});

// ── Building the cache's own targets ─────────────────────────────────────────

describe("building the cache's own targets", () => {
  const unbuilt = (name: string, path: string) => line(name, "target", path) + line(name, "built", 0) + line(name, "own", 1) + line(name, "missing", path);
  const alpha_unbuilt = metadata + unbuilt("Alpha", alpha) + built("Beta", beta, 3) + built("kernel", kernel, 1);

  it("builds a target built nowhere, as its own job named revision, after the check", async () => {
    const harness = make_cache({ build_pending: true });
    await check(harness, alpha_unbuilt);
    const checked = harness.store.jobs({ kind: "check" })[0]!;
    const job = harness.cache.running_job()!;
    expect(job).toMatchObject({ kind: "build-target", trigger: "revision", parent_job_id: checked.id });
    expect(job.command).toContain("nixosConfigurations.\\\"Alpha\\\"");
    expect(harness.store.system_build(alpha, "host")).toMatchObject({ state: "running", job_id: job.id });
    expect(harness.store.cache_entry("fleet", alpha)?.state).toBe("absent");
    expect(harness.store.events(harness.cache.id).map((event) => event.message)).toContain(`Build of Alpha started: ${alpha} is built nowhere the cache pushes from`);
  });

  it("leaves alone failed evaluations, targets only not fully pushed, a frozen fleet, and build_pending off", async () => {
    const eval_failed = metadata + line("Alpha", "error", "error: boom") + built("Beta", beta, 3) + built("kernel", kernel, 1);
    const push_pending = metadata + built("Alpha", alpha, 12) + built("Beta", beta, 3, ["/nix/store/dddd-dep"]) + built("kernel", kernel, 1);
    for (const [values, output, frozen] of [
      [{ build_pending: true }, eval_failed, false],
      [{ build_pending: true }, push_pending, false],
      [{ build_pending: true }, alpha_unbuilt, true],
      [{}, alpha_unbuilt, false],
    ] as const) {
      const harness = make_cache(values);
      if (frozen) harness.store.set_fleet_freeze({ reason: "audit", by: "ada", since_epoch: 1_799_000_000 });
      await check(harness, output);
      expect(harness.cache.running_job()).toBeNull();
    }
  });

  it("pushes before it builds, one job at a time", async () => {
    const harness = make_cache({ build_pending: true, push_command: "attic push fleet" });
    await check(harness, metadata + unbuilt("Alpha", alpha) + built("Beta", beta, 3, ["/nix/store/dddd-dep"]) + built("kernel", kernel, 1));
    expect(harness.cache.running_job()).toMatchObject({ kind: "build-target", trigger: "revision" });
    expect(harness.cache.build_all_refusal()).not.toBeNull();
  });

  it("retries a failed build after a back-off, and stops after a few attempts", async () => {
    const harness = make_cache({ build_pending: true });
    await check(harness, alpha_unbuilt);
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      harness.agent.end(harness.agent.last_run("cache_build")!, "", 1);
      await harness.cache.cycle();
      expect(harness.store.system_build(alpha, "host")).toMatchObject({ state: "failed", attempts: attempt });
      // The next cycle checks, as the back-off has not passed.
      await harness.cache.cycle();
      harness.agent.end(harness.agent.last_run("cache_check")!, alpha_unbuilt, 0);
      await harness.cache.cycle();
      expect(harness.cache.running_job()).toBeNull();
      clock.now += 900 * 2 ** (attempt - 1);
      await harness.cache.cycle();
    }
    expect(harness.cache.running_job()?.kind).toBe("check");
  });

  it("does not build a store path another job builds", async () => {
    const harness = make_cache({ build_pending: true });
    const other = harness.store.create_job({ deployment_id: "elsewhere", kind: "build", command: "{}", agent: "builder", run_id: "r", trigger: "t", started_epoch: clock.now });
    harness.store.start_system_build(alpha, "builder", null, other, clock.now);
    await check(harness, alpha_unbuilt);
    expect(harness.cache.running_job()).toBeNull();
  });

  it("names the job that asked for a check as the check's parent, once", async () => {
    const harness = make_cache({ build_pending: true });
    harness.cache.request_check(41);
    harness.cache.request_check(null);
    await check(harness, alpha_unbuilt);
    const [checked] = harness.store.jobs({ kind: "check" });
    expect(checked?.parent_job_id).toBe(41);
    expect(harness.cache.running_job()?.parent_job_id).toBe(checked?.id);

    harness.agent.end(harness.agent.last_run("cache_build")!, built("Alpha", alpha, 1), 0);
    await harness.cache.cycle();
    expect(harness.store.system_build(alpha, "host")?.state).toBe("succeeded");
    await check(harness, alpha_unbuilt.replace(unbuilt("Alpha", alpha), built("Alpha", alpha, 1)));
    expect(harness.store.jobs({ kind: "check" })[0]?.parent_job_id).toBeNull();
  });
});

// ── Daily Build all ──────────────────────────────────────────────────────────

describe("the daily Build all", () => {
  it("never starts as soon as it is set, then runs in place of the check once its slot has passed", async () => {
    const harness = make_cache({ build_at: "04:00" });
    await harness.cache.cycle();
    expect(harness.cache.running_job()?.kind).toBe("check");
    harness.agent.end(harness.agent.last_run('"kind":"cache_check"')!, "", 0);
    await harness.cache.cycle();

    const handled = harness.store.evaluation<{ scheduled_build: number }>(harness.cache.id)!.scheduled_build;
    harness.store.save_evaluation(harness.cache.id, { scheduled_build: handled - 86400 });
    await harness.cache.cycle();

    expect(harness.cache.running_job()).toMatchObject({ kind: "build-all", trigger: "schedule" });
    expect(harness.cache.build_due()).toBeNull();
  });

  it("is skipped while the fleet is frozen, checking instead", async () => {
    const harness = make_cache({ build_at: "04:00" });
    await harness.cache.cycle();
    harness.agent.end(harness.agent.last_run('"kind":"cache_check"')!, "", 0);
    await harness.cache.cycle();
    const handled = harness.store.evaluation<{ scheduled_build: number }>(harness.cache.id)!.scheduled_build;
    harness.store.save_evaluation(harness.cache.id, { scheduled_build: handled - 86400 });
    harness.store.set_fleet_freeze({ reason: "audit", by: "ada", since_epoch: 1_799_000_000 });

    await harness.cache.cycle();

    expect(harness.cache.running_job()?.kind).not.toBe("build-all");
    expect(harness.cache.build_due()).toBeNull();
    expect(harness.store.events(harness.cache.id).map((event) => event.message)).toContain("Scheduled Build all skipped: the fleet is frozen by ada: audit");
  });
});
