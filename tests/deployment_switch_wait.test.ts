// A switch that builds elsewhere first and waits for the cache before its own run (src/server/deployment/switch_wait.ts),
// and Builds held while their host builds another system.

import { describe, expect, it } from "vitest";

import { AgentError, AgentPool } from "../src/server/agents/agent.ts";
import { Cache } from "../src/server/cache.ts";
import { cache_settings, deployment_settings, host_settings } from "../src/server/config.ts";
import { Deployment } from "../src/server/deployment.ts";
import { report_mark } from "../src/server/nixos/attic.ts";
import { output_cut_line, Store } from "../src/server/store.ts";
import {
  announcement, clock, collect, cycle, eval_output, FakeAgent, from_flake, generations_result, make_deployment, metadata, result, evaluated, newer_closure, rewind_drift, rewind_evaluation, shown_command, target_closure,
} from "./fake_agent.ts";
import { command_marker_token, innermost, marker_token_of, unfetchable_exit_code, type SwitchOperation } from "../src/shared/operations.ts";

// ── Building elsewhere ───────────────────────────────────────────────────────

describe("building elsewhere", () => {
  // A deployment whose cache builds on another host, as Orbit builds for the fleet.
  function with_builder(values: Record<string, unknown> = {}, store = new Store(":memory:")) {
    const agent = new FakeAgent();
    const cache = new Cache(cache_settings({ id: "fleet", name: "Fleet", host: "builder", flake: "/etc/nixos", configurations: ["host"], cache_url: "https://cache.example/fleet/", info_url: false }), {
      store, agents: new AgentPool("host", agent), now: () => clock.now,
    });
    const harness = make_deployment({ configuration: "host", cache: "fleet", ...values }, { store, agent, caches: [cache] });
    const builder = new FakeAgent();
    harness.agents.add("builder", builder);
    evaluated(store, harness.deployment.id);
    return { ...harness, cache, builder };
  }

  // Starts an action that builds on the builder first, and ends that build with the system it made.
  async function built(harness: ReturnType<typeof with_builder>, action: "switch" | "boot" | "test" = "switch") {
    const outcome = await harness.deployment.act(action);
    harness.builder.end(harness.builder.last_run('"kind":"cache_build"')!, `${target_closure}\n`, 0);
    await harness.deployment.cycle();
    return outcome;
  }

  it("reads the cache's build of the system into the build job's counts and tree", async () => {
    const harness = with_builder();
    const outcome = await harness.deployment.act("build");
    const run = harness.builder.last_run('"kind":"cache_build"')!;
    expect(run.command).toContain("internal-json");
    const hello = "/nix/store/dddddddddddddddddddddddddddddddd-hello-2.12.drv";
    const message = (msg: string) => `@nix ${JSON.stringify({ action: "msg", level: 3, msg })}\n`;
    harness.builder.write(run, message("this derivation will be built:") + message(`  ${hello}`)
      + `@nix ${JSON.stringify({ action: "start", id: 5, type: 105, fields: [hello] })}\n`);

    await harness.deployment.cycle();

    const job = harness.store.job(outcome.job_id!)!;
    expect(job.progress).toBe("Built 0, building 1; downloaded 0");
    expect(JSON.parse(job.live!).planned[hello]).toMatchObject({ kind: "build", state: "building" });
  });

  it("builds a switch on the cache's first host, which pushes it, then fetches and activates it under the same job", async () => {
    const harness = with_builder();

    const outcome = await harness.deployment.act("switch");

    expect(outcome).toMatchObject({ ok: true, message: "Building on builder first; the switch starts once it is built" });
    expect(harness.store.job(outcome.job_id!)).toMatchObject({ kind: "switch", state: "running", progress: "Building on builder" });
    const build = harness.builder.last_run('"kind":"cache_build"')!;
    expect(harness.agent.last_run('"kind":"evaluate"')).toBeUndefined();
    expect(harness.cache.running_job()).toBeNull();

    harness.builder.end(build, `${target_closure}\n`, 0);
    await harness.deployment.cycle();

    const switching = harness.agent.last_run("switch-to-configuration")!;
    expect(switching.run_id).toBe(harness.store.job(outcome.job_id!)!.run_id);
    expect(shown_command(switching.command)).toContain(`build --no-link --log-format internal-json -v ${target_closure}`);
    expect(shown_command(switching.command)).toContain(`sudo -n nix-env -p /nix/var/nix/profiles/system --set ${target_closure}`);
    expect(shown_command(switching.command)).not.toContain("nixos-rebuild");
    expect(harness.store.job(outcome.job_id!)!.output).toContain("The cache holds the system; switching");
    expect(harness.deployment.evaluation().switch_wait).toBeUndefined();
  });

  it("keeps showing a build's output in its waiting switch after the build's stored output was cut", async () => {
    // A store that cuts output past 16,000 characters, as a real one does past 16 MiB.
    const harness = with_builder({}, new Store(":memory:", { max_length: 16_000, head_length: 2_000, tail_length: 8_000 }));
    const outcome = await harness.deployment.act("switch");
    const build = harness.builder.last_run('"kind":"cache_build"')!;
    const lines = (thousands: number) => `${"x".repeat(99)}\n`.repeat(thousands * 10);
    harness.builder.write(build, lines(12));
    await harness.deployment.cycle();
    expect(harness.deployment.evaluation().switch_wait?.copied).toBe(12_000);

    harness.builder.write(build, `${lines(6)}after the cut\n`);
    await harness.deployment.cycle();

    const build_job = harness.store.job(harness.deployment.evaluation().switch_wait!.step_job_id!)!;
    expect(build_job.output).toContain(output_cut_line);
    expect(harness.store.job(outcome.job_id!)!.output.endsWith("after the cut\n")).toBe(true);
  });

  it("waits to build while another system builds on the same host, then builds", async () => {
    const harness = with_builder();
    const other = harness.store.create_job({ deployment_id: "other", kind: "build", command: "{}", agent: "builder", run_id: "other-build", trigger: "automatic", started_epoch: 0 });

    const outcome = await harness.deployment.act("switch");

    expect(outcome.ok).toBe(true);
    expect(harness.builder.last_run('"kind":"cache_build"')).toBeUndefined();
    expect(harness.store.job(outcome.job_id!)).toMatchObject({ state: "running", progress: `Waiting to build on builder: job #${other} of other is building there` });

    harness.store.finish_job(other, "succeeded", 0, null, clock.now);
    await harness.deployment.cycle();

    expect(harness.builder.last_run('"kind":"cache_build"')).toBeDefined();
    expect(harness.store.job(outcome.job_id!)!.progress).toBe("Building on builder");
  });

  it("lets a switch waiting to build be stopped before it starts, and never builds or switches", async () => {
    const harness = with_builder();
    const other = harness.store.create_job({ deployment_id: "other", kind: "build", command: "{}", agent: "builder", run_id: "other-build", trigger: "automatic", started_epoch: 0 });
    const outcome = await harness.deployment.act("switch");

    expect(await harness.deployment.stop_before_start(outcome.job_id!, "admin")).toEqual({ ok: true, message: `Stopped job #${outcome.job_id}`, job_id: outcome.job_id });
    expect(await harness.deployment.stop_before_start(outcome.job_id!, "admin")).toBeNull();
    harness.store.finish_job(other, "succeeded", 0, null, clock.now);
    await harness.deployment.cycle();

    expect(harness.store.job(outcome.job_id!)).toMatchObject({ state: "stopped", error: "admin stopped it before it started" });
    expect(harness.deployment.evaluation().switch_wait).toBeUndefined();
    expect(harness.builder.last_run('"kind":"cache_build"')).toBeUndefined();
    expect(harness.agent.last_run("switch-to-configuration")).toBeUndefined();
  });

  it("stops a switch still building first together with its build", async () => {
    const harness = with_builder();
    const outcome = await harness.deployment.act("switch");
    const build_job = harness.deployment.evaluation().switch_wait!.step_job_id!;
    const build = harness.builder.last_run('"kind":"cache_build"')!;

    expect(await harness.deployment.stop_before_start(outcome.job_id!, "admin")).toEqual({
      ok: true, message: `Stopped job #${outcome.job_id}, and its build #${build_job}`, job_id: outcome.job_id,
    });
    await harness.deployment.cycle();

    expect(build.stopped).toBe(true);
    expect(harness.store.job(outcome.job_id!)).toMatchObject({ state: "stopped", error: "admin stopped it before it started" });
    expect(harness.store.job(build_job)).toMatchObject({ state: "stopped", error: "Stopped by admin" });
    expect(harness.agent.last_run("switch-to-configuration")).toBeUndefined();
  });

  it("holds a Build while another system builds on the same host, then starts it under the same job", async () => {
    const harness = with_builder();
    const other = harness.store.create_job({ deployment_id: "other", kind: "build", command: "{}", agent: "builder", run_id: "other-build", trigger: "automatic", started_epoch: 0 });

    const outcome = await harness.deployment.act("build");

    expect(outcome).toMatchObject({ ok: true, message: `Build waits: job #${other} of other is building there; it starts once that ends` });
    expect(harness.builder.last_run('"kind":"cache_build"')).toBeUndefined();
    expect(harness.store.job(outcome.job_id!)).toMatchObject({ kind: "build", state: "running", run_id: null, progress: `Waiting to build on builder: job #${other} of other is building there` });
    expect(await harness.deployment.act("build")).toMatchObject({ ok: false, message: "A job is already running for this deployment" });

    await harness.deployment.cycle();
    expect(harness.builder.last_run('"kind":"cache_build"')).toBeUndefined();
    harness.store.finish_job(other, "succeeded", 0, null, clock.now);
    await harness.deployment.cycle();

    const run = harness.builder.last_run('"kind":"cache_build"')!;
    expect(harness.store.job(outcome.job_id!)).toMatchObject({ state: "running", run_id: run.run_id, progress: "Building on builder" });
    expect(harness.deployment.evaluation().held_build).toBeUndefined();
    harness.builder.end(run, `${target_closure}\n`, 0);
    await harness.deployment.cycle();
    expect(harness.store.job(outcome.job_id!)!.state).toBe("succeeded");
  });

  it("force starts a held Build, freezing the build in its way until the forced one ends", async () => {
    const harness = with_builder();
    const other = harness.store.create_job({ deployment_id: "other", kind: "build", command: "{}", agent: "builder", run_id: "other-build", trigger: "automatic", started_epoch: 0 });
    const outcome = await harness.deployment.act("build");

    const forced = await harness.deployment.force_start(outcome.job_id!, "admin");

    expect(forced).toMatchObject({ ok: true, job_id: outcome.job_id });
    expect(forced!.message).toContain(`froze #${other} (build of other)`);
    expect(harness.builder.operations.find((operation) => operation.kind === "freeze_runs")).toMatchObject({ action: "freeze", run_ids: ["other-build"] });
    expect(harness.store.job(other)).toMatchObject({ frozen_by: outcome.job_id, progress: `Frozen while job #${outcome.job_id} runs` });
    const run = harness.builder.last_run('"kind":"cache_build"')!;
    expect(harness.store.job(outcome.job_id!)).toMatchObject({ state: "running", run_id: run.run_id });

    harness.builder.end(run, `${target_closure}\n`, 0);
    await harness.deployment.cycle();
    await harness.deployment.cycle();

    expect(harness.builder.operations.filter((operation) => operation.kind === "freeze_runs").at(-1)).toMatchObject({ action: "thaw", run_ids: ["other-build"] });
    expect(harness.store.job(other)!.frozen_by).toBeNull();
    expect(harness.store.job(other)!.output).toContain(`Thawed: job #${outcome.job_id} has ended`);
  });

  it("force starts a switch waiting to build, which builds at once", async () => {
    const harness = with_builder();
    const other = harness.store.create_job({ deployment_id: "other", kind: "build-all", command: "{}", agent: "builder", run_id: "fleet-build-all", trigger: "automatic", started_epoch: 0 });
    const blocker = harness.store.create_job({ deployment_id: "other", kind: "build", command: "{}", agent: "builder", run_id: "other-build", trigger: "automatic", started_epoch: 0 });
    const outcome = await harness.deployment.act("switch");

    expect((await harness.deployment.force_start(outcome.job_id!, "admin"))!.ok).toBe(true);

    expect(harness.builder.operations.find((operation) => operation.kind === "freeze_runs")).toMatchObject({ run_ids: ["fleet-build-all", "other-build"] });
    expect(harness.builder.last_run('"kind":"cache_build"')).toBeDefined();
    expect(harness.store.job(outcome.job_id!)!.progress).toBe("Building on builder");
    expect([harness.store.job(other)!.frozen_by, harness.store.job(blocker)!.frozen_by]).toEqual([outcome.job_id, outcome.job_id]);
  });

  it("forces only a job waiting for its host, and leaves the host as it was when the freeze fails", async () => {
    const harness = with_builder();
    const running = await harness.deployment.act("build");
    expect(await harness.deployment.force_start(running.job_id!, "admin")).toBeNull();
    harness.store.finish_job(running.job_id!, "succeeded", 0, null, clock.now);

    const other = harness.store.create_job({ deployment_id: "other", kind: "build", command: "{}", agent: "builder", run_id: "other-build", trigger: "automatic", started_epoch: 0 });
    const held = await harness.deployment.act("build");
    harness.builder.answers.push(['"action":"freeze"', result(1, "", "sudo: a password is required")]);

    expect(await harness.deployment.force_start(held.job_id!, "admin")).toMatchObject({ ok: false, message: "Could not freeze the runs on builder: sudo: a password is required" });
    expect(harness.builder.operations.filter((operation) => operation.kind === "freeze_runs").map((operation) => (operation as { action: string }).action)).toEqual(["freeze", "thaw"]);
    expect(harness.store.job(other)!.frozen_by).toBeNull();
    expect(harness.store.job(held.job_id!)).toMatchObject({ state: "running", run_id: null });
  });

  it("lets a held Build be stopped before it starts, and never starts it", async () => {
    const harness = with_builder();
    const other = harness.store.create_job({ deployment_id: "other", kind: "build", command: "{}", agent: "builder", run_id: "other-build", trigger: "automatic", started_epoch: 0 });
    const outcome = await harness.deployment.act("build");

    expect(await harness.deployment.stop_before_start(outcome.job_id!, "admin")).toEqual({ ok: true, message: `Stopped job #${outcome.job_id}`, job_id: outcome.job_id });
    expect(await harness.deployment.stop_before_start(outcome.job_id!, "admin")).toBeNull();
    harness.store.finish_job(other, "succeeded", 0, null, clock.now);
    await harness.deployment.cycle();

    expect(harness.store.job(outcome.job_id!)).toMatchObject({ state: "stopped", error: "admin stopped it before it started" });
    expect(harness.builder.last_run('"kind":"cache_build"')).toBeUndefined();
  });

  it("builds at once beside a Build that is only held, which builds nothing yet", async () => {
    const harness = with_builder();
    harness.store.create_job({ deployment_id: "other", kind: "build", command: "{}", agent: "builder", run_id: null, trigger: "manual", started_epoch: 0 });

    await harness.deployment.act("switch");

    expect(harness.builder.last_run('"kind":"cache_build"')).toBeDefined();
  });

  it("fails a held Build whose host cannot start it, with why", async () => {
    const harness = with_builder();
    const other = harness.store.create_job({ deployment_id: "other", kind: "build", command: "{}", agent: "builder", run_id: "other-build", trigger: "automatic", started_epoch: 0 });
    const outcome = await harness.deployment.act("build");
    harness.store.finish_job(other, "succeeded", 0, null, clock.now);
    harness.builder.start_error = new AgentError("The builder hung up");

    await harness.deployment.cycle();

    expect(harness.store.job(outcome.job_id!)).toMatchObject({ state: "failed", error: "The job could not be started" });
    expect(harness.deployment.evaluation().held_build).toBeUndefined();
  });

  it("keeps a switch whose own run could not start after its build as the deployment's failed switch", async () => {
    const harness = with_builder();
    const outcome = await harness.deployment.act("switch");
    harness.agent.start_error = new AgentError("Could not start sh.");
    harness.builder.end(harness.builder.last_run('"kind":"cache_build"')!, `${target_closure}\n`, 0);

    await harness.deployment.cycle();

    expect(harness.store.job(outcome.job_id!)).toMatchObject({ state: "failed", error: "The job could not be started" });
    expect(harness.deployment.evaluation().switch_failure?.reason).toContain("Could not start sh.");
  });

  it("activates boot and test from what the build pushed too", async () => {
    const harness = with_builder();

    await built(harness, "boot");
    const boot = harness.deployment.running_job()!;
    harness.agent.end(harness.agent.last_run("switch-to-configuration")!, "", 0);
    await cycle(harness);
    await built(harness, "test");

    expect(shown_command(boot.command)).toContain(`--set ${target_closure}\nsudo -n ${target_closure}/bin/switch-to-configuration boot`);
    expect(shown_command(harness.deployment.running_job()!.command)).toContain(`${target_closure}/bin/switch-to-configuration test`);
    expect(shown_command(harness.deployment.running_job()!.command)).not.toContain("nixos-rebuild");
  });

  it("guards a fetched switch on the host's own agent, which confirms it, and runs post_switch as root", async () => {
    const harness = with_builder({ pre_switch_checks: ["true"], magic_rollback: true, post_switch: "systemctl restart greetd" });

    await built(harness);
    const run = harness.agent.last_run('"pre_switch_checks":["true"]')!;
    harness.agent.write(run, "@@x-nix-switch activated\n@@x-nix-switch awaiting-confirmation\n");
    await cycle(harness);

    const operation = innermost(run.operation) as SwitchOperation;
    expect(operation.watch?.magic_rollback).toBe(true);
    expect(operation.activation_name).toBe("The switch from the cache");
    expect(run.command).toContain(`sudo -n ${target_closure}/bin/switch-to-configuration switch`);
    expect(run.command).toContain("sudo -n /bin/sh -c 'systemctl restart greetd'");
    expect(harness.agent.operations.some((sent) => sent.kind === "confirm_switch" && sent.token === operation.watch?.token)).toBe(true);
  });

  it("keeps the host awake through the whole fetched switch with inhibit_sleep", async () => {
    const harness = with_builder({ inhibit_sleep: true });

    await built(harness);

    const command = shown_command(harness.deployment.running_job()!.command);
    expect(command).toContain("sudo -n systemd-inhibit --what=sleep --mode=block --who=X-Nix --why=switching cat");
    expect(command.indexOf("systemd-inhibit")).toBeLessThan(command.indexOf("build --no-link"));
  });

  it("shows the output of the build it waits on as the build prints it, and fails without starting when the build fails", async () => {
    const harness = with_builder();
    const outcome = await harness.deployment.act("switch");
    const build = harness.builder.last_run('"kind":"cache_build"')!;

    harness.builder.write(build, "building hello\nhalf");
    await harness.deployment.cycle();
    expect(harness.store.job(outcome.job_id!)!.output).toMatch(/first, job #\d+\nbuilding hello\n$/);

    harness.builder.end(build, " done\nerror: build failed", 1);
    await harness.deployment.cycle();
    await harness.deployment.cycle();

    const output = harness.store.job(outcome.job_id!)!.output;
    expect(output.match(/building hello/g)).toHaveLength(1);
    expect(output).toContain("building hello\nhalf done\nerror: build failed\nThe build on builder failed");
    expect(harness.store.job(outcome.job_id!)).toMatchObject({ state: "failed", error: "The build on builder failed: Exited with status 1" });
    expect(harness.agent.last_run("switch-to-configuration")).toBeUndefined();
    expect(harness.deployment.running_job()).toBeNull();
  });

  it("waits for a system built on another build agent to reach the cache, and gives up in time", async () => {
    const agents = new AgentPool("host", new FakeAgent());
    const builder = new FakeAgent();
    agents.add("builder", builder);
    const own = agents.get(null) as FakeAgent;
    const store = new Store(":memory:");
    const deployment = new Deployment(deployment_settings({ id: "host-deploy", cache_url: "https://cache.example/fleet", build_agent: "builder" }), { store, agents, now: () => clock.now });
    evaluated(store, deployment.id);
    const lacking: [string, ReturnType<typeof result>] = ['"kind":"cache_holds"', result(1)];
    own.answers.push(lacking);
    builder.answers.push(lacking);

    const outcome = await deployment.act("switch");
    builder.end(builder.last_run('"kind":"build"')!, `${target_closure}\n`, 0);
    await deployment.cycle();

    expect(store.job(outcome.job_id!)!.progress).toBe(`Waiting for ${target_closure} to reach the cache`);
    expect(own.last_run("switch-to-configuration")).toBeUndefined();

    own.answers.splice(0);
    builder.answers.splice(0);
    await deployment.cycle();
    expect(own.last_run("switch-to-configuration")?.run_id).toBe(store.job(outcome.job_id!)!.run_id);

    own.answers.push(lacking);
    builder.answers.push(lacking);
    store.finish_job(outcome.job_id!, "succeeded", 0, null, clock.now);
    const late = await deployment.act("test");
    builder.end(builder.last_run('"kind":"build"')!, `${target_closure}\n`, 0);
    await deployment.cycle();
    const waiting = deployment.evaluation();
    waiting.switch_wait!.since_epoch -= 901;
    store.save_evaluation(deployment.id, waiting);
    await deployment.cycle();
    expect(store.job(late.job_id!)!.error).toContain("was built but never reached the cache");
  });

  it("says when the cache holds the system but the host cannot fetch all of it", async () => {
    const agents = new AgentPool("host", new FakeAgent());
    const builder = new FakeAgent();
    agents.add("builder", builder);
    const own = agents.get(null) as FakeAgent;
    const store = new Store(":memory:");
    const deployment = new Deployment(deployment_settings({ id: "host-deploy", cache_url: "https://cache.example/fleet", build_agent: "builder" }), { store, agents, now: () => clock.now });
    evaluated(store, deployment.id);
    own.answers.push(['"kind":"cache_holds"', result(unfetchable_exit_code)]);

    const outcome = await deployment.act("switch");
    builder.end(builder.last_run('"kind":"build"')!, `${target_closure}\n`, 0);
    await deployment.cycle();
    expect(store.job(outcome.job_id!)!.progress).toBe(`${target_closure} is in the cache, but host cannot fetch all of it yet; it may still hold a miss from before the push`);

    const waiting = deployment.evaluation();
    waiting.switch_wait!.since_epoch -= 901;
    store.save_evaluation(deployment.id, waiting);
    await deployment.cycle();
    expect(store.job(outcome.job_id!)!.error).toContain("reached the cache, but host could not fetch all of it");
  });

  it("runs Build on the cache's first host, as the cache's build that pushes it, at the pin when there is one", async () => {
    const harness = with_builder();

    expect((await harness.deployment.act("build")).ok).toBe(true);

    expect(harness.deployment.running_job()).toMatchObject({ kind: "build", agent: "builder" });
    expect(innermost(harness.builder.last_run('"kind":"cache_build"')!.operation)).toMatchObject({ cache: { flake: "/etc/nixos" } });
    expect(harness.cache.running_job()).toBeNull();

    const pinned = with_builder({ flake: "github:example/nixos-config", pin: "v1" });
    expect((await pinned.deployment.act("build")).ok).toBe(true);
    const build = innermost(pinned.builder.last_run('"kind":"cache_build"')!.operation);
    expect(build).toMatchObject({ cache: { flake: "github:example/nixos-config?ref=v1", push_command: null } });
  });

  it("builds on the host itself or on the server, as direct_on says", async () => {
    const on_host = with_builder({ direct_on: "host" });
    on_host.agent.answers.push(['"kind":"cache_holds"', result(1)]);
    expect((await on_host.deployment.act("switch")).message).toBe("Switch started");
    expect(on_host.agent.last_run("nixos-rebuild switch")).toBeDefined();
    expect(on_host.builder.long_runs).toHaveLength(0);

    const on_server = with_builder({ direct_on: "server" });
    expect((await on_server.deployment.act("build")).ok).toBe(true);
    expect(on_server.deployment.running_job()?.agent).toBeNull();
    expect(on_server.builder.long_runs).toHaveLength(0);

    expect(() => with_builder({ direct_on: "elsewhere" })).toThrow("`direct_on` of deployment 'host-deploy' must be one of host, server, ranked");
  });

  it("runs nixos-rebuild at once when it builds on the switching host, as with no build agent elsewhere", async () => {
    const harness = make_deployment({ cache_url: "https://cache.example/fleet" });

    const outcome = await harness.deployment.act("switch");

    expect(outcome).toMatchObject({ ok: true, message: "Switch started" });
    expect(shown_command(harness.deployment.running_job()!.command)).toContain("nixos-rebuild switch");
    expect(harness.deployment.evaluation().switch_wait).toBeUndefined();
  });

  it("refuses a switch built on another host when no cache_url brings the system back", () => {
    const harness = make_deployment({ build_agent: "builder" });
    harness.agents.add("builder", new FakeAgent());

    expect(harness.deployment.action_refusal("switch")).toBe("direct_on builds on builder, which needs a cache_url to bring the system to host");
    expect(harness.deployment.action_refusal("build")).toBeNull();
  });

  it("ends a switch still building first when another switch starts, which takes over its build", async () => {
    const harness = with_builder();
    const waiting = await harness.deployment.act("switch");
    const first_build = harness.deployment.evaluation().switch_wait!.step_job_id!;
    expect(harness.deployment.action_refusal("test")).toBeNull();
    expect(harness.deployment.action_refusal("reboot")).toBe("A job is already running for this deployment");

    const outcome = await harness.deployment.act("test");

    expect(outcome).toMatchObject({ ok: true, message: "Building on builder first; the test switch starts once it is built" });
    expect(harness.store.job(waiting.job_id!)).toMatchObject({ state: "superseded", error: `A test switch took its place before it started, taking over its build #${first_build}` });
    expect(harness.deployment.evaluation().switch_wait).toMatchObject({ job_id: outcome.job_id, step_job_id: first_build });
    expect(harness.builder.long_runs.filter((run) => run.command.includes('"kind":"cache_build"'))).toHaveLength(1);
    expect(await harness.deployment.act("build")).toMatchObject({ ok: true, message: `Build already running, job #${first_build}`, job_id: first_build });

    harness.builder.end(harness.builder.last_run('"kind":"cache_build"')!, `${target_closure}\n`, 0);
    await harness.deployment.cycle();
    expect(harness.agent.last_run("switch-to-configuration")?.run_id).toBe(harness.store.job(outcome.job_id!)!.run_id);
  });

  it("builds elsewhere first for an automatic switch too, once per target", async () => {
    const harness = with_builder({ cache: undefined, cache_url: "https://cache.example/fleet/", auto_switch: true, auto_switch_after: "30m" });
    rewind_evaluation(harness, 7200);
    await collect(harness, { metadata: metadata({ last_modified_epoch: clock.now - 3600 }) });
    rewind_drift(harness, 1801);
    await collect(harness);

    await cycle(harness);

    const job = harness.store.jobs({ kind: "switch" })[0];
    expect(job).toMatchObject({ trigger: "automatic", state: "running", progress: "Building on builder" });
    expect(harness.store.host_deployments(harness.deployment.id)[0]).toMatchObject({ trigger: "automatic", state: "switching", job_id: job?.id, out_path: target_closure });
    expect(harness.agent.last_run("switch-to-configuration")).toBeUndefined();

    harness.builder.end(harness.builder.last_run('"kind":"cache_build"')!, `${target_closure}\n`, 0);
    await harness.deployment.cycle();
    expect(harness.agent.last_run("switch-to-configuration")?.run_id).toBe(job?.run_id);
  });

  it("ends a switch an older X-Nix left waiting on the cache's queue", async () => {
    const harness = with_builder();
    const outcome = await harness.deployment.act("switch");
    const evaluation = harness.deployment.evaluation();
    // Its step's job ran in the cache, so the switch's own job is the deployment's running one.
    harness.store.finish_job(evaluation.switch_wait!.step_job_id!, "succeeded", 0, null, clock.now);
    evaluation.switch_wait = { ...evaluation.switch_wait!, step: "cache-build" as never, step_job_id: null };
    harness.store.save_evaluation(harness.deployment.id, evaluation);

    await harness.deployment.cycle();

    expect(harness.store.job(outcome.job_id!)).toMatchObject({ state: "failed", error: "X-Nix no longer waits on the cache this way (cache-build); switch again" });
  });

  it("activates nothing when the build made another system than the evaluation named, and evaluates again", async () => {
    const harness = with_builder();
    const other_host_system = "/nix/store/ffffffffffffffffffffffffffffffff-nixos-system-other-26.11";
    for (const printed of [`${newer_closure}\n`, `${report_mark}\thost\ttarget\t${other_host_system}\n`]) {
      const outcome = await harness.deployment.act("switch");
      harness.builder.end(harness.builder.last_run('"kind":"cache_build"')!, printed, 0);
      await harness.deployment.cycle();

      const built = printed.includes(report_mark) ? other_host_system : newer_closure;
      const job = harness.store.job(outcome.job_id!)!;
      expect(job.state).toBe("failed");
      expect(job.error).toBe(`The build made ${built}, but the flake evaluates to ${target_closure}; only the evaluated system is activated; nothing was activated, so evaluate and switch again`);
      expect(harness.deployment.evaluation().switch_wait).toBeUndefined();
      expect(harness.store.events(harness.deployment.id).some((event) => event.message.startsWith(`Switch failed: The build made ${built}`))).toBe(true);
    }
    expect(harness.agent.long_runs.some((run) => run.command.includes("switch-to-configuration"))).toBe(false);
    expect(harness.agent.operations.some((operation) => innermost(operation).kind === "switch")).toBe(false);
    expect(harness.agent.operations.some((operation) => operation.kind === "cache_holds")).toBe(false);
  });

  it("evaluates again after a build that made another system, and refuses a switch built elsewhere before any evaluation", async () => {
    const agents = new AgentPool("host", new FakeAgent());
    const builder = new FakeAgent();
    agents.add("builder", builder);
    const store = new Store(":memory:");
    const deployment = new Deployment(deployment_settings({ id: "host-deploy", cache_url: "https://cache.example/fleet", build_agent: "builder" }), { store, agents, now: () => clock.now });
    expect((await deployment.act("switch")).message).toBe("The flake has not been evaluated yet, and a system built on builder is only activated once it matches the evaluation");
    expect(builder.long_runs).toHaveLength(0);

    evaluated(store, deployment.id);
    expect(deployment.due_for_evaluation()).toBe(false);
    const outcome = await deployment.act("switch");
    builder.end(builder.last_run('"kind":"build"')!, `${newer_closure}\n`, 0);
    await deployment.cycle();

    expect(store.job(outcome.job_id!)!.state).toBe("failed");
    expect(deployment.due_for_evaluation()).toBe(true);
    expect((agents.get(null) as FakeAgent).long_runs).toHaveLength(0);
  });

  it("fails cleanly on a build that names something other than a store path, activating nothing", async () => {
    const harness = with_builder();
    const outcome = await harness.deployment.act("switch");
    harness.builder.end(harness.builder.last_run('"kind":"cache_build"')!, `${report_mark}\thost\ttarget\t/etc/../tmp/system\n`, 0);
    await harness.deployment.cycle();
    expect(harness.store.job(outcome.job_id!)).toMatchObject({ state: "failed", error: "The build on builder finished without naming the system it built" });

    const waiting = await harness.deployment.act("switch");
    const evaluation = harness.deployment.evaluation();
    harness.store.finish_job(evaluation.switch_wait!.step_job_id!, "succeeded", 0, null, clock.now);
    evaluation.switch_wait = { ...evaluation.switch_wait!, step: "push", step_job_id: null, target: "/tmp/system" };
    harness.store.save_evaluation(harness.deployment.id, evaluation);
    await harness.deployment.cycle();

    expect(harness.store.job(waiting.job_id!)).toMatchObject({ state: "failed" });
    expect(harness.store.job(waiting.job_id!)!.error).toContain('The build named "/tmp/system" as the system it built, which is not a store path');
    expect(harness.deployment.evaluation().switch_wait).toBeUndefined();
    expect(harness.deployment.running_job()).toBeNull();
    expect(harness.agent.long_runs.some((run) => run.command.includes("switch-to-configuration"))).toBe(false);
  });

  it("builds the commit it evaluated, for a switch, a Build and a cache's build, even once the branch has moved", async () => {
    const revision = "a".repeat(40);
    const agents = new AgentPool("host", new FakeAgent());
    const builder = new FakeAgent();
    agents.add("builder", builder);
    const store = new Store(":memory:");
    const deployment = new Deployment(deployment_settings({
      id: "host-deploy", flake: "github:owner/config/main", configuration: "host", cache_url: "https://cache.example/fleet", build_agent: "builder",
    }), { store, agents, now: () => clock.now });
    evaluated(store, deployment.id, target_closure, { flake_revision: revision });

    await deployment.act("switch");
    const build = builder.last_run('"kind":"build"')!;
    expect(build.operation).toMatchObject({ kind: "build", flake: `github:owner/config?rev=${revision}` });
    builder.end(build, `${target_closure}\n`, 0);
    await deployment.cycle();
    store.finish_job(deployment.running_job()!.id, "succeeded", 0, null, clock.now);

    await deployment.act("build");
    expect(builder.last_run('"kind":"build"')!.operation).toMatchObject({ flake: `github:owner/config?rev=${revision}` });

    const cached = with_builder({ flake: "github:example/nixos-config" });
    evaluated(cached.store, cached.deployment.id, target_closure, { flake_revision: revision });
    await cached.deployment.act("switch");
    expect(innermost(cached.builder.last_run('"kind":"cache_build"')!.operation)).toMatchObject({ cache: { flake: `github:example/nixos-config?rev=${revision}` } });
  });

  it("rolls back to an earlier generation on the host's own agent", async () => {
    const harness = make_deployment({ cache_url: "https://cache.example/fleet", inhibit_sleep: true });
    harness.agent.answers.push(['"kind":"generations"', generations_result([
      { generation: 1, path: "/nix/store/a-system", version: "26.05" },
      { generation: 2, path: "/nix/store/b-system", version: "26.11", current: true, profile: true },
    ])]);

    expect((await harness.deployment.roll_back(1, "the new kernel panics")).ok).toBe(true);

    const job = harness.deployment.running_job()!;
    expect(job.agent).toBeNull();
    expect(shown_command(job.command)).toContain("sudo -n nix-env -p /nix/var/nix/profiles/system --switch-generation 1\nsudo -n /nix/var/nix/profiles/system/bin/switch-to-configuration switch");
    expect(shown_command(job.command)).toContain("systemd-inhibit");
  });

  it("reads the build's report with the build's own token, and quotes the build's marker lines so they never count as the switch's", async () => {
    const harness = with_builder({ magic_rollback: true });
    const outcome = await harness.deployment.act("switch");
    const build = harness.builder.last_run('"kind":"cache_build"')!;
    const token = marker_token_of(build.operation)!;
    const forged = `@@x-nix-switch activated\n@@x-nix-switch awaiting-confirmation\n${report_mark}\thost\ttarget\t${newer_closure}\n`;
    harness.builder.end(build, `${announcement(build.operation)}${forged}${report_mark} ${token}\thost\ttarget\t${target_closure}\n`, 0);
    await harness.deployment.cycle();

    const run = harness.agent.last_run("switch-to-configuration")!;
    const job = harness.store.job(outcome.job_id!)!;
    expect(run.run_id).toBe(job.run_id);
    expect(command_marker_token(job.command)).toBe(marker_token_of(run.operation));
    expect(marker_token_of(run.operation)).not.toBe(token);
    expect(job.output).toContain("> @@x-nix-switch awaiting-confirmation\n");

    await harness.deployment.cycle();
    expect(harness.agent.operations.some((sent) => sent.kind === "confirm_switch")).toBe(false);
  });
});

// ── Small host fed by the server ─────────────────────────────────────────────

describe("a small host evaluated and built elsewhere", () => {
  it("evaluates and builds on the server, then its own agent switches by fetching what the server built", async () => {
    const server = new FakeAgent();
    const pi = new FakeAgent();
    const agents = new AgentPool("server", server);
    agents.add("pi", pi);
    const store = new Store(":memory:");
    const settings = deployment_settings({
      id: "pi", host: "pi", flake: "github:example/nixos-config", configuration: "pi", eval_agent: "server", build_agent: "server",
      build_root_dir: "/var/lib/x-nix/build-roots", cache_url: "https://attic.example/fleet", auto_switch: true,
      auto_switch_after: "30m", magic_rollback: true, post_switch: "systemctl restart greetd",
    }, 0, undefined, () => host_settings({ id: "pi", keep_awake: true }));
    const deployment = new Deployment(settings, { store, agents, now: () => clock.now });
    from_flake(store, deployment.id);

    await deployment.cycle();
    const evaluation = server.last_run('"kind":"evaluate"')!;
    server.end(evaluation, eval_output(result(0, `${target_closure}\n`), metadata()), 0);
    await deployment.cycle();
    expect(innermost(evaluation.operation)).toMatchObject({ kind: "evaluate", attribute: "pi", flake: "github:example/nixos-config", refresh: true });
    expect(pi.long_runs).toHaveLength(0);

    // The switch it waits to run has waited out auto_switch_after.
    store.update_host_deployment(store.waiting_host_deployment(deployment.id)!.id, { available_epoch: clock.now - 1801 });
    await deployment.cycle();
    const build = server.last_run('"kind":"build"')!;
    expect(build.operation).toMatchObject({ kind: "build", root_link: "/var/lib/x-nix/build-roots/pi", cache_url: "https://attic.example/fleet" });
    expect(pi.long_runs).toHaveLength(0);
    server.end(build, `${target_closure}\n`, 0);
    await deployment.cycle();

    const switching = pi.last_run("switch-to-configuration")!;
    expect(deployment.running_job()).toMatchObject({ kind: "switch", agent: "pi", trigger: "automatic" });
    expect(shown_command(switching.command)).toContain(`build --no-link --log-format internal-json -v ${target_closure}`);
    expect(shown_command(switching.command)).toContain(`sudo -n nix-env -p /nix/var/nix/profiles/system --set ${target_closure}`);
    expect(switching.command).toContain('"magic_rollback":true');
    expect(shown_command(switching.command)).toContain("systemd-inhibit");
    expect(shown_command(switching.command)).toContain("sudo -n /bin/sh -c ");
    expect(shown_command(switching.command)).not.toContain("nixos-rebuild");
    expect(server.long_runs.some((run) => run.command.includes("switch-to-configuration"))).toBe(false);
  });
});
