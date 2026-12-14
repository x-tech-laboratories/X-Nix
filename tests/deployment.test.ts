import { describe, expect, it } from "vitest";

import { deployment_view } from "../src/server/app.ts";
import { AgentError, AgentPool } from "../src/server/agents/agent.ts";
import { Cache } from "../src/server/cache.ts";
import { cache_settings, deployment_settings, flake_settings } from "../src/server/config.ts";
import { Deployment, latest_slot } from "../src/server/deployment.ts";
import { wall_clock } from "../src/server/windows.ts";
import { Store } from "../src/server/store.ts";
import {
  announcement, clock, collect, current_closure, cycle, eval_output, FakeAgent, from_flake, generations_result, kernel, make_deployment, messages_of, metadata, new_kernel, probe, result,
  evaluated, mark_line, matching, newer_closure, rewind_drift, rewind_evaluation, rewind_schedule, shown_command, status_of, target_closure, target_drv,
} from "./fake_agent.ts";
import { command_marker_token, innermost, marker_token_of } from "../src/shared/operations.ts";
import { defined } from "./helpers/defined.ts";

// ── Drift ────────────────────────────────────────────────────────────────────

describe("drift", () => {
  it("is online when the running closure is the flake's", async () => {
    const harness = make_deployment();

    await collect(harness, { evaluation: matching });

    expect(status_of(harness)).toBe("online");
    expect(harness.deployment.reading()?.up_to_date).toBe(true);
  });

  it("warns when the running closure differs, naming both", async () => {
    const harness = make_deployment();

    await collect(harness);

    expect(status_of(harness)).toBe("warning");
    expect(harness.deployment.reading()?.up_to_date).toBe(false);
    const message = messages_of(harness).find((text) => text.includes("out of date"))!;
    expect(message).toContain(target_closure);
    expect(message).toContain(current_closure);
  });

  it("takes its status from drift_status, falling back to warning on an unknown one", async () => {
    const failing = make_deployment({ drift_status: "failed" });
    await collect(failing);
    expect(status_of(failing)).toBe("failed");

    expect(make_deployment({ drift_status: "catastrophe" }).deployment.settings.drift_status).toBe("warning");
    expect(make_deployment({ drift_status: "constructor" }).deployment.settings.drift_status).toBe("warning");
  });

  it("evaluates a newly running closure again before calling it drift", async () => {
    const harness = make_deployment();
    await collect(harness, { evaluation: matching });

    await collect(harness, { probe: probe({ current: newer_closure }) });

    expect(harness.deployment.reading()?.up_to_date).toBeNull();
    expect(status_of(harness)).toBe("online");
    expect(harness.deployment.due_for_evaluation()).toBe(true);
  });

  it("calls a new closure drift once a fresh evaluation still differs", async () => {
    const harness = make_deployment();
    await collect(harness, { evaluation: matching });
    await collect(harness, { probe: probe({ current: newer_closure }) });

    await collect(harness, { probe: probe({ current: newer_closure }) });

    expect(status_of(harness)).toBe("warning");
    expect(harness.deployment.reading()?.up_to_date).toBe(false);
  });

  it("fails when the evaluation fails", async () => {
    const harness = make_deployment();

    await collect(harness, { evaluation: result(1, "", "error: attribute 'nope' missing") });

    expect(status_of(harness)).toBe("failed");
    expect(harness.deployment.reading()?.up_to_date).toBeNull();
  });

  it("is unavailable on a host that is not NixOS or does not answer", async () => {
    const not_nixos = make_deployment();
    await collect(not_nixos, { probe: result(0, "current=\nbooted=\n") });
    expect(status_of(not_nixos)).toBe("unavailable");

    const unreachable = make_deployment();
    await collect(unreachable, { probe: result(-1, "", "No agent named 'host' is connected") });
    expect(status_of(unreachable)).toBe("unavailable");
  });

  it("is unavailable when the evaluating host has no agent, and starts no job", async () => {
    const harness = make_deployment({ eval_agent: "builder", configuration: "host" });

    await cycle(harness);

    expect(status_of(harness)).toBe("unavailable");
    expect(harness.deployment.reading()?.up_to_date).toBeNull();
    expect(harness.deployment.running_evaluation()).toBeNull();
  });

  it("fails when the evaluation could not start", async () => {
    const harness = make_deployment();
    harness.agent.start_error = new AgentError("Could not start sh.");

    await cycle(harness);

    expect(status_of(harness)).toBe("failed");
    expect(harness.deployment.evaluation().eval_error).toContain("Could not start sh.");
  });

  it("waits for the first probe's hostname before evaluating on another host", async () => {
    const harness = make_deployment({ eval_agent: "builder" });

    expect(await cycle(harness)).toBeUndefined();
    expect(harness.deployment.attribute()).toBe("host");
  });
});

// ── Reboot needed ────────────────────────────────────────────────────────────

describe("reboot needed", () => {
  it("is not needed while the booted kernel is the current one", async () => {
    const harness = make_deployment();

    await collect(harness, { evaluation: matching });

    expect(harness.deployment.reading()?.reboot_required).toBe(false);
    expect(status_of(harness)).toBe("online");
  });

  it("is needed once the kernel changed, with its status from reboot_status", async () => {
    const warning = make_deployment();
    await collect(warning, { probe: probe({ kernels: [kernel, new_kernel] }), evaluation: matching });
    expect(warning.deployment.reading()?.reboot_required).toBe(true);
    expect(status_of(warning)).toBe("warning");

    const failing = make_deployment({ reboot_status: "failed" });
    await collect(failing, { probe: probe({ kernels: [kernel, new_kernel] }), evaluation: matching });
    expect(status_of(failing)).toBe("failed");
  });
});

// ── Flake metadata ───────────────────────────────────────────────────────────

describe("flake metadata", () => {
  it("records the revision, when the flake changed and its oldest input", async () => {
    const harness = make_deployment();
    const modified = clock.now - 7200;
    const oldest = clock.now - 86400;

    await collect(harness, { metadata: metadata({ revision: "a".repeat(40), last_modified_epoch: modified, inputs: { nixpkgs: oldest, "flake-utils": oldest + 60 } }) });

    const evaluation = harness.deployment.evaluation();
    expect(evaluation.flake_last_modified_epoch).toBe(modified);
    expect(evaluation.inputs_last_modified_epoch).toBe(oldest);
    expect(evaluation.flake_revision).toBe("a".repeat(40));
    expect(evaluation.oldest_input).toBe("nixpkgs");
    expect(harness.deployment.reading()?.flake_reachable).toBe(true);
  });

  it("reads the revision of a checkout with uncommitted changes", async () => {
    const harness = make_deployment();

    await collect(harness, { metadata: metadata({ revision: `${"a".repeat(40)}-dirty`, dirty: true }) });

    expect(harness.deployment.evaluation().flake_revision).toBe(`${"a".repeat(40)}-dirty`);
  });

  it("is unavailable when the metadata cannot be read, keeping the drift verdict", async () => {
    const harness = make_deployment();

    await collect(harness, { evaluation: matching, metadata: result(1, "", "error: unable to fetch") });

    expect(harness.deployment.reading()?.flake_reachable).toBe(false);
    expect(harness.deployment.reading()?.up_to_date).toBe(true);
    expect(status_of(harness)).toBe("unavailable");
  });
});

// ── Evaluation timing ────────────────────────────────────────────────────────

describe("a shared evaluation pass", () => {
  // Two deployments of one remote flake, evaluated on the same host.
  function pair(values: Record<string, unknown> = {}) {
    const all: Deployment[] = [];
    const web = make_deployment({ id: "web", flake: "github:owner/config/main", configuration: "web", ...values }, { siblings: () => all });
    const db = make_deployment({ id: "db", flake: "github:owner/config/main", configuration: "db", ...values }, { store: web.store, agent: web.agent, siblings: () => all });
    all.push(web.deployment, db.deployment);
    return { web, db };
  }

  it("evaluates every due deployment's system in the first one's run, and the others wait for it, then evaluate on their own from nix's cache", async () => {
    const { web, db } = pair();

    const pass = await cycle(web);
    expect(innermost(pass!.operation)).toMatchObject({ kind: "evaluate", attribute: "web", also: ["db"] });
    expect(await cycle(db)).toBeUndefined();
    expect(db.deployment.busy()).toBe(true);

    web.agent.end(pass!, eval_output(result(0, `${target_closure}\n`), metadata(), marker_token_of(pass!.operation)), 0);
    await cycle(web);
    const own = await cycle(db);

    expect(innermost(own!.operation)).toMatchObject({ kind: "evaluate", attribute: "db" });
    expect(innermost(own!.operation)).not.toHaveProperty("also");
    // What web evaluated for itself reads the same without the pass's extra systems, so its unchanged-revision skip still holds.
    expect((JSON.parse(web.deployment.evaluation().evaluated_operation!) as { operation: object }).operation).not.toHaveProperty("also");
  });

  it("shares no pass between deployments evaluating on different hosts or at different pins", async () => {
    const all: Deployment[] = [];
    const web = make_deployment({ id: "web", flake: "github:owner/config/main", configuration: "web" }, { siblings: () => all });
    const pinned = make_deployment({ id: "pinned", flake: "github:owner/config/main", configuration: "db", pin: "v1.0" }, { store: web.store, agent: web.agent, siblings: () => all });
    const elsewhere = make_deployment({ id: "elsewhere", flake: "github:owner/config/main", configuration: "app", eval_agent: "builder" }, { store: web.store, agent: web.agent, siblings: () => all });
    all.push(web.deployment, pinned.deployment, elsewhere.deployment);

    const pass = await cycle(web);

    expect(innermost(pass!.operation)).not.toHaveProperty("also");
    expect(await cycle(pinned)).toBeDefined();
  });

  it("stops waiting on a pass whose leader no longer follows it", async () => {
    const { web, db } = pair();
    await cycle(web);
    expect(await cycle(db)).toBeUndefined();

    clock.now += 7200;

    expect(await cycle(db)).toBeDefined();
  });
});

describe("evaluation timing", () => {
  it("evaluates on the first cycle and not again while fresh", async () => {
    const harness = make_deployment();
    expect(harness.deployment.due_for_evaluation()).toBe(true);

    await collect(harness);

    expect(harness.deployment.due_for_evaluation()).toBe(false);
  });

  it("keeps the derivation the evaluation names with its target, and none from an agent that names none", async () => {
    const harness = make_deployment();
    await collect(harness, { drv: target_drv });
    expect(harness.deployment.evaluation()).toMatchObject({ target: target_closure, target_drv });

    rewind_evaluation(harness, 7200);
    await collect(harness);

    expect(harness.deployment.evaluation()).toMatchObject({ target: target_closure, target_drv: null });
  });

  it("names the job that asked for an evaluation as its parent, once, whatever asks after it", async () => {
    const harness = make_deployment();
    harness.deployment.request_evaluation(31);
    harness.deployment.request_evaluation();
    await collect(harness);
    expect(harness.store.jobs({ kind: "eval" })[0]?.parent_job_id).toBe(31);

    harness.deployment.request_evaluation();
    await collect(harness);
    expect(harness.store.jobs({ kind: "eval" }).map((job) => job.parent_job_id)).toEqual([null, 31]);
  });

  it("evaluates again once eval_interval has passed", async () => {
    const harness = make_deployment();
    await collect(harness);

    rewind_evaluation(harness, 7200);

    expect(harness.deployment.due_for_evaluation()).toBe(true);
  });

  it("retries a failed evaluation or metadata read after retry_interval only", async () => {
    const failed = make_deployment();
    await collect(failed, { evaluation: result(1, "", "error: attribute missing") });
    expect(failed.deployment.due_for_evaluation()).toBe(false);
    rewind_evaluation(failed, 20 * 60);
    expect(failed.deployment.due_for_evaluation()).toBe(true);

    const unfetched = make_deployment();
    await collect(unfetched, { metadata: result(1, "", "error: unable to download") });
    rewind_evaluation(unfetched, 20 * 60);
    expect(unfetched.deployment.due_for_evaluation()).toBe(true);

    const healthy = make_deployment();
    await collect(healthy);
    rewind_evaluation(healthy, 20 * 60);
    expect(healthy.deployment.due_for_evaluation()).toBe(false);
  });

  it("skips a timed evaluation while the flake's own later reading finds the revision it evaluated", async () => {
    const flakes = new Map([["config", flake_settings({ id: "config", url: "github:owner/config" })]]);
    const harness = make_deployment({ flake: "config", configuration: "host" }, { flakes });
    await collect(harness);
    const evaluated = harness.deployment.evaluation();
    expect(evaluated.flake_revision).not.toBeNull();
    const reading = { checked_epoch: clock.now, metadata_error: null, revision: evaluated.flake_revision, last_modified_epoch: evaluated.flake_last_modified_epoch };
    harness.store.save_reading("config", reading);

    rewind_evaluation(harness, 7200);
    expect(harness.deployment.due_for_evaluation()).toBe(false);

    // A new revision, a reading older than the evaluation, a failed read or a change of what is evaluated each evaluate again.
    for (const changed of [{ revision: "c".repeat(40) }, { checked_epoch: clock.now - 9000 }, { metadata_error: "unreachable" }]) {
      harness.store.save_reading("config", { ...reading, ...changed });
      expect(harness.deployment.due_for_evaluation()).toBe(true);
    }
    harness.store.save_reading("config", reading);
    harness.store.save_evaluation(harness.deployment.id, { ...harness.deployment.evaluation(), evaluated_operation: "{}" });
    expect(harness.deployment.due_for_evaluation()).toBe(true);
    harness.store.save_evaluation(harness.deployment.id, { ...harness.deployment.evaluation(), evaluated_operation: evaluated.evaluated_operation });
    expect(harness.deployment.due_for_evaluation()).toBe(false);
    // No longer evaluated again once a day: a new revision is what asks for an evaluation.
    rewind_evaluation(harness, 86_400);
    expect(harness.deployment.due_for_evaluation()).toBe(false);
  });

  it("never waits longer to retry than to evaluate", () => {
    expect(make_deployment({ eval_interval: "10m", retry_interval: "15m" }).deployment.settings.retry_interval).toBe(600);
  });

  it("evaluates when a person asks for a refresh", async () => {
    const harness = make_deployment();
    await collect(harness);

    expect(await cycle(harness, { force_eval: true })).toBeDefined();
  });

  it("still judges drift on a cycle that only probes", async () => {
    const harness = make_deployment();
    await collect(harness);

    await collect(harness, { probe: probe({ current: target_closure }) });

    expect(harness.deployment.reading()?.up_to_date).toBe(true);
    expect(status_of(harness)).toBe("online");
  });

  it("keeps an evaluation going across a restart of the server", async () => {
    const harness = make_deployment();
    const launched = (await cycle(harness))!;

    const restarted = make_deployment({}, { store: harness.store, agent: harness.agent });
    harness.agent.end(launched, eval_output(matching, metadata()), 0);
    await cycle(restarted);

    expect(restarted.deployment.reading()?.up_to_date).toBe(true);
    expect(harness.agent.long_runs).toHaveLength(1);
  });

  it("names a timed-out evaluation", async () => {
    const harness = make_deployment();
    const launched = (await cycle(harness))!;

    harness.agent.end(launched, "", 124);
    await cycle(harness);

    const job = harness.store.jobs({ include_evaluations: true })[0];
    expect(job?.error).toBe("Timed out after 10 minutes");
    expect(status_of(harness)).toBe("failed");
  });

  it("stays running when the evaluating host stops answering", async () => {
    const harness = make_deployment();
    await cycle(harness);

    harness.agent.poll_error = new AgentError("No agent named 'host' is connected", true);
    await cycle(harness);

    expect(status_of(harness)).toBe("unavailable");
    expect(harness.deployment.running_evaluation()).not.toBeNull();
  });

  it("leaves evaluations out of the job history", async () => {
    const harness = make_deployment();

    await collect(harness);

    expect(harness.store.jobs()).toHaveLength(0);
    expect(harness.store.jobs({ include_evaluations: true })).toHaveLength(1);
  });
});

// ── Actions ──────────────────────────────────────────────────────────────────

describe("actions", () => {
  it("starts a switch as a job with its command", async () => {
    const harness = make_deployment();

    const outcome = await harness.deployment.act("switch");

    expect(outcome.ok).toBe(true);
    const job = harness.deployment.running_job()!;
    expect(job.kind).toBe("switch");
    expect(shown_command(job.command)).toContain("nixos-rebuild switch --flake /etc/nixos");
  });

  it("switches a remote flake", async () => {
    const harness = make_deployment({ flake: "github:owner/config" });

    expect((await harness.deployment.act("switch")).ok).toBe(true);
  });

  it("builds and switches a remote flake at the commit it evaluated, so a branch that moves meanwhile changes neither", async () => {
    const harness = make_deployment({ flake: "github:owner/config/main", configuration: "laptop", magic_rollback: true });
    const revision = "a".repeat(40);
    await collect(harness, { metadata: metadata({ revision }) });

    await harness.deployment.act("switch");

    const command = shown_command(harness.deployment.running_job()!.command);
    expect(command).toContain(`build --no-link`);
    expect(command).toContain(`'github:owner/config?rev=${revision}#nixosConfigurations."laptop".config.system.build.toplevel'`);
    expect(command).toContain(`nixos-rebuild switch --flake 'github:owner/config?rev=${revision}#laptop'`);
    expect(command).not.toContain("github:owner/config/main");
  });

  it("switches a remote flake as it is when nothing has been evaluated yet", async () => {
    const harness = make_deployment({ flake: "github:owner/config" });

    await harness.deployment.act("switch");

    expect(shown_command(harness.deployment.running_job()!.command)).toContain("nixos-rebuild switch --flake github:owner/config ");
  });

  it("activates the evaluated system without evaluating again when the host already holds it", async () => {
    const harness = make_deployment({ flake: "github:owner/config/main", configuration: "laptop" });
    await collect(harness, { metadata: metadata({ revision: "a".repeat(40) }) });
    harness.agent.held_result = result(0);

    expect((await harness.deployment.act("switch")).ok).toBe(true);

    const job = harness.deployment.running_job()!;
    const command = shown_command(job.command);
    expect(command).toContain(`${target_closure}/bin/switch-to-configuration switch`);
    expect(command).not.toContain("nixos-rebuild");
    expect(command).not.toContain("#nixosConfigurations");
    expect(harness.store.job(job.id)!.output).toContain(`${target_closure} is already built`);
  });

  it("builds the derivation the evaluation named and activates it, without nixos-rebuild, when the host holds that derivation", async () => {
    const harness = make_deployment({ flake: "github:owner/config/main", configuration: "laptop" });
    await collect(harness, { metadata: metadata({ revision: "a".repeat(40) }), drv: target_drv });
    harness.agent.answers.push([`"${target_drv}"`, result(0)]);

    expect((await harness.deployment.act("switch")).ok).toBe(true);

    const job = harness.deployment.running_job()!;
    const command = shown_command(job.command);
    expect(command).toContain(`${target_drv}^*`);
    expect(command).toContain(`${target_closure}/bin/switch-to-configuration switch`);
    expect(command).not.toContain("nixos-rebuild");
    expect(command).not.toContain("#nixosConfigurations");
    expect(harness.store.job(job.id)!.output).toContain(`Building ${target_drv}, the derivation the evaluation named`);
  });

  it("hands a Build of a remote flake the evaluated system and its derivation, and a local checkout's none", async () => {
    const remote = make_deployment({ flake: "github:owner/config/main", configuration: "laptop" });
    await collect(remote, { metadata: metadata({ revision: "a".repeat(40) }), drv: target_drv });
    await remote.deployment.act("build");
    expect(innermost(JSON.parse(remote.deployment.running_job()!.command))).toMatchObject({ kind: "build", target: target_closure, drv: target_drv });

    const local = make_deployment();
    await collect(local, { metadata: metadata({ revision: "a".repeat(40) }), drv: target_drv });
    await local.deployment.act("build");
    expect(innermost(JSON.parse(local.deployment.running_job()!.command))).not.toHaveProperty("drv");
  });

  it("activates the evaluated system from the cache when the host can fetch all of it", async () => {
    const harness = make_deployment({ flake: "github:owner/config/main", configuration: "laptop", cache_url: "https://cache.example/fleet" });
    await collect(harness, { metadata: metadata({ revision: "a".repeat(40) }) });

    await harness.deployment.act("switch");

    expect(shown_command(harness.deployment.running_job()!.command)).toContain(`${target_closure}/bin/switch-to-configuration switch`);
  });

  it("evaluates and builds again when neither the host nor the cache holds the evaluated system", async () => {
    const harness = make_deployment({ flake: "github:owner/config/main", configuration: "laptop", cache_url: "https://cache.example/fleet" });
    await collect(harness, { metadata: metadata({ revision: "a".repeat(40) }) });
    harness.agent.answers.push(['"kind":"cache_holds"', result(1)]);

    await harness.deployment.act("switch");

    expect(shown_command(harness.deployment.running_job()!.command)).toContain("nixos-rebuild switch");
  });

  it("switches a local checkout as it is on disk, uncommitted changes included", async () => {
    const harness = make_deployment();
    await collect(harness, { metadata: metadata({ revision: "a".repeat(40) }) });

    await harness.deployment.act("switch");

    const command = shown_command(harness.deployment.running_job()!.command);
    expect(command).toContain("nixos-rebuild switch --flake /etc/nixos ");
    expect(command).not.toContain("rev=");
  });

  it("refuses a second job while one runs, reboot included", async () => {
    const harness = make_deployment();
    await harness.deployment.act("switch");

    const refused = await harness.deployment.act("reboot");

    expect(refused.ok).toBe(false);
    expect(refused.message).toContain("already running");
  });

  it("keeps a job that could not start in the history with why", async () => {
    const harness = make_deployment();
    harness.agent.start_error = new AgentError("Could not start sh.");

    const outcome = await harness.deployment.act("switch");

    expect(outcome.ok).toBe(false);
    expect(harness.deployment.running_job()).toBeNull();
    const job = defined(harness.store.job(defined(harness.store.jobs()[0]).id));
    expect([job.kind, job.state, job.error]).toEqual(["switch", "failed", "The job could not be started"]);
    expect(job.output).toBe("Could not start sh.\n");
    expect(harness.deployment.evaluation().switch_failure?.reason).toContain("Could not start sh.");
  });

  it("reboots the host itself as root and keeps it in the history", async () => {
    const harness = make_deployment({ switch_agent: "builder" });

    const outcome = await harness.deployment.act("reboot");

    expect(outcome.ok).toBe(true);
    expect(harness.agent.ran("sudo -n systemctl reboot")).toBe(true);
    expect(harness.deployment.running_job()).toBeNull();
    const job = defined(harness.store.jobs()[0]);
    expect([job.kind, job.state, shown_command(job.command).split("\n")[1]]).toEqual(["reboot", "succeeded", "sudo -n systemctl reboot"]);
  });

  it("reboots without sudo when require_sudo is off", async () => {
    const harness = make_deployment({ require_sudo: false });

    await harness.deployment.act("reboot");

    expect(harness.agent.ran("systemctl reboot")).toBe(true);
  });

  it("keeps a failed reboot's output", async () => {
    const harness = make_deployment();
    harness.agent.command_result = result(1, "", "sudo: a password is required");

    const outcome = await harness.deployment.act("reboot");

    expect(outcome.ok).toBe(false);
    expect(outcome.message).toContain("password is required");
    const job = defined(harness.store.job(defined(harness.store.jobs()[0]).id));
    expect([job.state, job.output]).toEqual(["failed", "sudo: a password is required"]);
  });

  it("runs the build on the build agent, else the switch agent", () => {
    expect(make_deployment({ switch_agent: "builder" }).deployment.agent_for("build")).toBe("builder");
    expect(make_deployment({ build_agent: "builder" }).deployment.agent_for("build")).toBe("builder");
    expect(make_deployment({ build_agent: "builder" }).deployment.agent_for("switch")).toBeNull();
  });

  it("runs the build on the most preferred build agent that is connected, else one that can be woken", () => {
    const agents = new AgentPool("server", new FakeAgent());
    const settings = deployment_settings({ id: "pi", host: "pi", build_agent: ["orbit", "tide", "server"] });
    const deployment = new Deployment(settings, { store: new Store(":memory:"), agents, now: () => clock.now });
    expect(deployment.agent_for("build")).toBe("server");

    agents.add("orbit", new FakeAgent());
    expect(deployment.agent_for("build")).toBe("orbit");

    agents.set_wake(new Map([["tide", { mac: "aa:bb:cc:dd:ee:ff", broadcast: "127.0.0.1", port: 9, timeout: 60, via: null, screen_off: null }]]));
    agents.remove("orbit");
    expect(agents.pick(["orbit", "tide"])).toBe("tide");
    expect(agents.pick(["orbit", "tide"], false)).toBe("orbit");
  });
});

// ── Job polling ──────────────────────────────────────────────────────────────

describe("job polling", () => {
  it("copies output into the job and shows its last line while it runs", async () => {
    const harness = make_deployment();
    await harness.deployment.act("switch");
    harness.agent.write(harness.agent.last_run("switch")!, "building\nactivating\n");

    await cycle(harness);

    const job = harness.store.job(harness.deployment.running_job()!.id)!;
    expect(job.output).toBe("building\nactivating\n");
    expect(job.progress).toBe("activating");
  });

  it("reads nothing else from the host while a job runs", async () => {
    const harness = make_deployment();
    await harness.deployment.act("switch");

    await cycle(harness);

    expect(harness.agent.commands).toHaveLength(0);
  });

  it("finishes a job that succeeded and evaluates afresh after it", async () => {
    const harness = make_deployment();
    await collect(harness);
    await harness.deployment.act("switch");
    harness.agent.end(harness.agent.last_run("switch")!, "done\n", 0);

    await cycle(harness);

    expect(harness.store.jobs()[0]?.state).toBe("succeeded");
    expect(harness.deployment.due_for_evaluation()).toBe(true);
  });

  it("fails a job that exited badly or ended without an exit code", async () => {
    const failed = make_deployment();
    await failed.deployment.act("switch");
    failed.agent.end(failed.agent.last_run("switch")!, "error: build failed\n", 1);
    await cycle(failed);
    expect(failed.store.jobs()[0]).toMatchObject({ state: "failed", exit_code: 1, error: "Exited with status 1" });

    const lost = make_deployment();
    await lost.deployment.act("switch");
    lost.agent.end(lost.agent.last_run("switch")!, "", null);
    await cycle(lost);
    expect(lost.store.jobs()[0]).toMatchObject({ state: "failed", error: "The run ended without writing an exit code" });
  });

  it("keeps a job running when its host does not answer a poll", async () => {
    const harness = make_deployment();
    await harness.deployment.act("switch");
    harness.agent.poll_error = new AgentError("No agent named 'host' is connected", true);

    await cycle(harness);

    expect(harness.deployment.running_job()).not.toBeNull();
  });
});

// ── Automatic switch ─────────────────────────────────────────────────────────

describe("automatic switch", () => {
  const automatic = { auto_switch: true, auto_switch_after: "30m" };

  // A flake changed after the running generation, so switching moves the host forward.
  const newer_flake = () => metadata({ last_modified_epoch: clock.now - 3600 });

  async function drift_long_enough(values: Record<string, unknown> = automatic) {
    const harness = make_deployment(values);
    await collect(harness, { metadata: newer_flake() });
    rewind_drift(harness, 1801);
    await collect(harness);
    return harness;
  }

  it("is off by default", async () => {
    const harness = await drift_long_enough({});

    await cycle(harness);

    expect(harness.deployment.running_job()).toBeNull();
  });

  it("waits out auto_switch_after", async () => {
    const harness = make_deployment(automatic);

    await collect(harness, { metadata: newer_flake() });

    expect(messages_of(harness).some((text) => text.includes("once the drift has lasted"))).toBe(true);
    expect(harness.deployment.busy()).toBe(false);
  });

  it("switches once the drift has lasted long enough", async () => {
    const harness = await drift_long_enough();

    await cycle(harness);

    const job = harness.deployment.running_job()!;
    expect([job.kind, job.trigger]).toEqual(["switch", "automatic"]);
    expect(shown_command(job.command)).toContain("nixos-rebuild switch --flake /etc/nixos");
  });

  it("names the evaluation that first found its target as its parent, which a later evaluation of the same target leaves", async () => {
    const harness = make_deployment(automatic);
    await collect(harness, { metadata: newer_flake() });
    const [found] = harness.store.jobs({ kind: "eval" });
    harness.deployment.request_evaluation();
    await collect(harness, { metadata: newer_flake() });
    expect(harness.store.jobs({ kind: "eval" })).toHaveLength(2);
    rewind_drift(harness, 1801);
    await collect(harness);

    await cycle(harness);

    expect(harness.deployment.evaluation().target_found_by).toBe(found?.id);
    expect(harness.deployment.running_job()).toMatchObject({ kind: "switch", trigger: "automatic", parent_job_id: found?.id });
  });

  it("never retries the same target", async () => {
    const harness = await drift_long_enough();
    await cycle(harness);
    harness.agent.end(harness.agent.last_run("switch")!, "error: build failed\n", 1);
    await cycle(harness);

    await collect(harness);

    expect(harness.deployment.busy()).toBe(false);
  });

  it("starts the wait over for a new target", async () => {
    const harness = await drift_long_enough();
    await cycle(harness);
    harness.agent.end(harness.agent.last_run("switch")!, "", 1);
    await cycle(harness);

    await collect(harness, { evaluation: result(0, `${newer_closure}\n`), metadata: newer_flake() });
    expect(harness.deployment.busy()).toBe(false);

    rewind_drift(harness, 1801);
    await collect(harness);
    await cycle(harness);
    expect(harness.deployment.running_job()?.trigger).toBe("automatic");
  });

  it("warns when it switches automatically with nothing to roll a bad switch back", async () => {
    const exposed = "Switches automatically with nothing to roll a bad switch back: turn on magic_rollback or add health checks";
    const reading = async (values: Record<string, unknown>) => {
      const harness = make_deployment(values);
      await collect(harness, { probe: probe({ current: target_closure }) });
      return harness.deployment.reading()!;
    };

    expect((await reading(automatic)).status).toBe("online");
    const bare = await reading({ ...automatic, magic_rollback: false });
    expect(bare.messages).toContainEqual({ level: "warning", text: exposed });
    expect(bare.status).toBe("warning");
    expect((await reading({ ...automatic, target_host: "root@host" })).messages).toContainEqual({ level: "warning", text: exposed });
    for (const values of [automatic, { ...automatic, magic_rollback: false, health_commands: ["true"] }, { ...automatic, magic_rollback: false, health_urls: ["https://host.example/health"] }, { magic_rollback: false }]) {
      expect((await reading(values)).messages.map((message) => message.text)).not.toContain(exposed);
    }
  });

  it("switches onto inputs of any age unless auto_switch_max_input_age is set", async () => {
    const harness = await drift_long_enough({ ...automatic, auto_switch_max_input_age: "2d" });

    await cycle(harness);

    expect(harness.deployment.settings.auto_switch_max_input_age).toBe(172800);
    expect(make_deployment(automatic).deployment.settings.auto_switch_max_input_age).toBeNull();
    expect(harness.deployment.running_job()?.trigger).toBe("automatic");
  });

  it("holds while the oldest locked input is older than auto_switch_max_input_age", async () => {
    const harness = await drift_long_enough({ ...automatic, auto_switch_max_input_age: "12h" });

    await cycle(harness);

    expect(harness.deployment.running_job()).toBeNull();
    expect(messages_of(harness)).toContain("Not switching automatically: the oldest locked input nixpkgs changed 1 day ago, longer ago than the 12 hours auto_switch_max_input_age allows");
  });

  // A window on every day, starting some minutes from the test clock's time of day in UTC and an hour long.
  const window_from_now = (minutes: number) => {
    const clock_at = (minute: number) => `${String(Math.floor(minute / 60) % 24).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}`;
    const now = wall_clock(clock.now, "UTC").minute + 1440;
    return [{ from: clock_at(now + minutes), to: clock_at(now + minutes + 60) }];
  };

  async function windowed(minutes: number) {
    const harness = make_deployment({ ...automatic, auto_switch_windows: window_from_now(minutes) });
    harness.deployment.settings = { ...harness.deployment.settings, time_zone: "UTC" };
    await collect(harness, { metadata: newer_flake() });
    rewind_drift(harness, 1801);
    await collect(harness);
    return harness;
  }

  it("waits for its maintenance window, saying when it opens, and switches inside it", async () => {
    const outside = await windowed(120);
    await cycle(outside);

    expect(outside.deployment.running_job()).toBeNull();
    expect(messages_of(outside).find((text) => text.startsWith("Waiting to switch automatically"))).toMatch(
      /^Waiting to switch automatically: outside its maintenance windows \(every day \d\d:\d\d–\d\d:\d\d, UTC\); the next opens \w{3} \d\d:\d\d$/,
    );

    const inside = await windowed(-30);
    await cycle(inside);

    expect(inside.deployment.running_job()?.trigger).toBe("automatic");
  });

  it("holds while the fleet is frozen, starting no switch found due before the freeze, and goes on once thawed", async () => {
    const harness = await drift_long_enough();
    harness.store.set_fleet_freeze({ reason: "release week", by: "ada", since_epoch: 1_799_000_000 });

    await cycle(harness);
    expect(harness.deployment.running_job()).toBeNull();
    await collect(harness);
    expect(messages_of(harness)).toContain("Not switching automatically: the fleet is frozen by ada: release week");
    expect(status_of(harness)).toBe("warning");

    harness.store.set_fleet_freeze(null);
    await collect(harness);
    await cycle(harness);
    expect(harness.deployment.running_job()?.trigger).toBe("automatic");
  });

  it("starts no switch found due once its window has closed", async () => {
    const harness = await windowed(-30);
    harness.deployment.settings = { ...harness.deployment.settings, time_zone: "Etc/GMT-12" };

    await cycle(harness);

    expect(harness.deployment.running_job()).toBeNull();
  });

  it("switches a system the flake built even when its generation is newer than the flake's last change", async () => {
    // Switched after the commit was made but before it merged, the generation's time is later than the flake's.
    const harness = make_deployment(automatic);
    await collect(harness, { probe: probe({ created_epoch: clock.now - 60 }) });
    rewind_drift(harness, 7200);

    await collect(harness, { probe: probe({ created_epoch: clock.now - 60 }) });
    await cycle(harness);

    expect(harness.deployment.running_job()?.trigger).toBe("automatic");
  });

  it("leaves alone a system the flake was never seen to build, saying why", async () => {
    const harness = make_deployment(automatic, { from_flake: false });
    await collect(harness, { metadata: newer_flake() });
    rewind_drift(harness, 7200);

    await collect(harness);
    await cycle(harness);

    expect(harness.deployment.busy()).toBe(false);
    expect(messages_of(harness).some((text) => text.startsWith("Not switching automatically: the running system was not built from this flake as far as X-Nix knows"))).toBe(true);
  });

  it("leaves alone a system switched out of band after the flake's last one", async () => {
    const harness = make_deployment(automatic);
    from_flake(harness.store, harness.deployment.id, newer_closure);
    await collect(harness, { metadata: newer_flake() });
    rewind_drift(harness, 7200);

    await collect(harness);
    await cycle(harness);

    expect(harness.deployment.busy()).toBe(false);
  });

  it("knows the system a succeeded switch runs even when the flake moved on during it", async () => {
    const harness = make_deployment({ auto_switch: true, auto_switch_after: "30m" }, { from_flake: false });
    await collect(harness, { metadata: metadata({ revision: "a".repeat(40) }) });
    await harness.deployment.act("switch");
    harness.agent.end(harness.agent.last_run("switch")!, "", 0);
    await cycle(harness);
    expect(harness.deployment.evaluation().flake_system).toEqual({ system: null, revision: "a".repeat(40) });

    // The branch moved while the switch ran, so the system it switched to never matches a fresh evaluation.
    await collect(harness, { probe: probe({ current: target_closure }), evaluation: result(0, `${newer_closure}\n`), metadata: metadata({ revision: "b".repeat(40) }) });
    expect(harness.deployment.evaluation().flake_system).toEqual({ system: target_closure, revision: "a".repeat(40) });
    rewind_drift(harness, 7200);
    await collect(harness, { probe: probe({ current: target_closure }) });
    await cycle(harness);

    expect(harness.deployment.running_job()?.trigger).toBe("automatic");
  });

  it("never switches on a failed evaluation", async () => {
    const harness = make_deployment(automatic);
    await collect(harness, { metadata: newer_flake() });
    rewind_evaluation(harness, 7200);
    await collect(harness, { evaluation: result(1, "", "error: undefined variable"), metadata: newer_flake() });
    rewind_drift(harness, 7200);

    await collect(harness);

    expect(harness.deployment.busy()).toBe(false);
  });

  it("clears the drift once the closure matches", async () => {
    const harness = make_deployment(automatic);
    await collect(harness);

    await collect(harness, { probe: probe({ current: target_closure }) });

    expect(harness.deployment.evaluation().drift_since_epoch).toBeNull();
  });

  it("tries again when the host did not answer, but not after a failed start", async () => {
    const unreachable = await drift_long_enough();
    unreachable.agent.start_error = new AgentError("No agent named 'host' is connected", true);
    await cycle(unreachable);
    expect(unreachable.deployment.running_job()).toBeNull();
    unreachable.agent.start_error = null;
    await collect(unreachable);
    await cycle(unreachable);
    expect(unreachable.deployment.running_job()?.trigger).toBe("automatic");

    const broken = await drift_long_enough();
    broken.agent.start_error = new AgentError("Could not start sh.");
    await cycle(broken);
    expect(broken.store.jobs()[0]).toMatchObject({ state: "failed", trigger: "automatic" });
    broken.agent.start_error = null;
    await collect(broken);
    expect(broken.deployment.busy()).toBe(false);
  });

  // A deployment whose cache builds on another host, drifted long enough to switch by itself, with the builder away.
  async function drift_built_elsewhere() {
    const store = new Store(":memory:");
    const agent = new FakeAgent();
    const cache = new Cache(cache_settings({ id: "fleet", name: "Fleet", host: "builder", flake: "/etc/nixos", configurations: ["host"], cache_url: "https://cache.example/fleet/", info_url: false }), {
      store, agents: new AgentPool("host", agent), now: () => clock.now,
    });
    const harness = make_deployment({ configuration: "host", cache: "fleet", ...automatic }, { store, agent, caches: [cache] });
    evaluated(store, harness.deployment.id, target_closure, { flake_last_modified_epoch: clock.now - 3600 });
    await collect(harness);
    rewind_drift(harness, 1801);
    await collect(harness);
    return { ...harness, builder: new FakeAgent() };
  }

  const switch_jobs = (harness: { store: Store }) => harness.store.jobs().filter((job) => job.kind !== "eval");

  it("waits for an absent build agent without a failed job, then switches once it is back", async () => {
    const harness = await drift_built_elsewhere();

    await cycle(harness);

    expect(messages_of(harness)).toContain("Waiting to switch automatically: agent 'builder' is not connected");
    expect(switch_jobs(harness)).toEqual([]);
    expect(harness.deployment.busy()).toBe(false);

    harness.agents.add("builder", harness.builder);
    await collect(harness);
    await cycle(harness);

    expect(harness.store.jobs().find((job) => job.kind === "switch")).toMatchObject({ state: "running", trigger: "automatic" });
    expect(harness.builder.last_run('"kind":"cache_build"')).toBeDefined();
  });

  it("starts nothing when the build agent leaves between finding the switch due and starting it", async () => {
    const harness = await drift_built_elsewhere();
    harness.agents.add("builder", harness.builder);
    await collect(harness);
    harness.agents.remove("builder");

    await cycle(harness);

    expect(switch_jobs(harness)).toEqual([]);
    harness.agents.add("builder", harness.builder);
    await collect(harness);
    await cycle(harness);
    expect(harness.store.jobs().find((job) => job.kind === "switch")).toMatchObject({ state: "running", trigger: "automatic" });
  });

  it("never retries a target whose build failed", async () => {
    const harness = await drift_built_elsewhere();
    harness.agents.add("builder", harness.builder);
    await collect(harness);
    await cycle(harness);
    harness.builder.end(harness.builder.last_run('"kind":"cache_build"')!, "error: build failed\n", 1);
    await cycle(harness);
    expect(switch_jobs(harness).every((job) => job.state === "failed")).toBe(true);

    await collect(harness);
    await cycle(harness);

    expect(harness.deployment.busy()).toBe(false);
    expect(harness.builder.long_runs.filter((run) => run.command.includes('"kind":"cache_build"'))).toHaveLength(1);
  });
});

// ── Daily jobs ───────────────────────────────────────────────────────────────

describe("daily jobs", () => {
  it("never start as soon as they are set", async () => {
    const harness = make_deployment({ build_at: "02:30" });

    await collect(harness);

    expect(harness.deployment.scheduled_due()).toBeNull();
  });

  it("start a build once its slot has passed", async () => {
    const harness = make_deployment({ build_at: "02:30" });
    await collect(harness);
    rewind_schedule(harness, "build");

    await cycle(harness);

    const job = harness.deployment.running_job()!;
    expect([job.kind, job.trigger]).toEqual(["build", "schedule"]);
    expect(JSON.parse(job.command)).toMatchObject({ kind: "build", root_link: null });
  });

  it("skip a slot while the fleet is frozen, noting it in the history", async () => {
    const harness = make_deployment({ build_at: "02:30" });
    await collect(harness);
    rewind_schedule(harness, "build");
    harness.store.set_fleet_freeze({ reason: "release week", by: "ada", since_epoch: 1_799_000_000 });

    await cycle(harness);

    expect(harness.deployment.running_job()).toBeNull();
    expect(harness.deployment.scheduled_due()).toBeNull();
    expect(harness.store.events(harness.deployment.id).map((event) => event.message)).toContain("Scheduled build skipped: the fleet is frozen by ada: release week");
  });

  it("run several missed slots once, and not again after a restart", async () => {
    const harness = make_deployment({ build_at: "02:30" });
    await collect(harness);
    rewind_schedule(harness, "build", 3);
    await cycle(harness);
    harness.agent.end(harness.agent.last_run('"kind":"build"')!, "done\n", 0);
    await cycle(harness);

    expect(harness.deployment.scheduled_due()).toBeNull();
    expect(make_deployment({ build_at: "02:30" }, { store: harness.store }).deployment.scheduled_due()).toBeNull();
  });

  it("hold a build while another system builds on the host, and count its slot as handled", async () => {
    const harness = make_deployment({ build_at: "02:30" });
    await collect(harness);
    const other = harness.store.create_job({ deployment_id: "other", kind: "build", command: "{}", agent: "host", run_id: "other-build", trigger: "automatic", started_epoch: 0 });
    rewind_schedule(harness, "build");

    await cycle(harness);

    const job = harness.deployment.running_job()!;
    expect([job.kind, job.trigger, job.run_id]).toEqual(["build", "schedule", null]);
    expect(harness.deployment.scheduled_due()).toBeNull();
    expect(harness.agent.last_run('"kind":"build"')).toBeUndefined();
    harness.store.finish_job(other, "succeeded", 0, null, clock.now);
    await cycle(harness);
    expect(harness.agent.last_run('"kind":"build"')).toBeDefined();
  });

  it("wait for a running job", async () => {
    const harness = make_deployment({ build_at: "02:30" });
    await collect(harness);
    await harness.deployment.act("switch");
    rewind_schedule(harness, "build");

    await cycle(harness);
    expect(harness.deployment.running_job()?.kind).toBe("switch");
    harness.agent.end(harness.agent.last_run("switch")!, "done\n", 0);
    await cycle(harness);
    await cycle(harness);

    expect(harness.deployment.running_job()?.kind).toBe("build");
  });

  it("try again when the host did not answer, but not after a failed start", async () => {
    const unreachable = make_deployment({ build_at: "02:30" });
    await collect(unreachable);
    rewind_schedule(unreachable, "build");
    unreachable.agent.start_error = new AgentError("No agent named 'host' is connected", true);
    await cycle(unreachable);
    expect(unreachable.deployment.scheduled_due()).not.toBeNull();

    const broken = make_deployment({ build_at: "02:30" });
    await collect(broken);
    rewind_schedule(broken, "build");
    broken.agent.start_error = new AgentError("Could not start sh.");
    await cycle(broken);
    expect(broken.deployment.scheduled_due()).toBeNull();
    expect(broken.store.jobs()[0]?.state).toBe("failed");
  });

  it("reject a time that is not a time of day", () => {
    expect(() => make_deployment({ build_at: "half past two" })).toThrow(/build_at/);
  });

  it("take the latest slot, never one in the future", () => {
    const one_am = new Date(2026, 9, 10, 1, 0).getTime() / 1000;

    expect(latest_slot({ hour: 2, minute: 30 }, one_am)).toBe(new Date(2026, 9, 9, 2, 30).getTime() / 1000);
    expect(latest_slot({ hour: 0, minute: 30 }, one_am)).toBe(new Date(2026, 9, 10, 0, 30).getTime() / 1000);
  });
});

// ── Safer switches ───────────────────────────────────────────────────────────

describe("safer switches", () => {
  const guarded = { magic_rollback: true, health_urls: ["https://host.example/health"], health_timeout: "2m" };

  // Starts a guarded switch and has it print that it awaits confirmation.
  async function awaiting(values: Record<string, unknown> = guarded, http_check: (url: string) => Promise<string | null> = async () => null) {
    const harness = make_deployment(values, { http_check });
    await harness.deployment.act("switch");
    const run = harness.agent.last_run('"watch":{')!;
    harness.agent.write(run, "@@x-nix-switch activated\n@@x-nix-switch awaiting-confirmation\n");
    return { harness, run };
  }

  it("runs each mode as its own job, and dry activation unguarded", async () => {
    const harness = make_deployment(guarded);

    await harness.deployment.act("dry-activate");

    const job = harness.deployment.running_job()!;
    expect(job.kind).toBe("dry-activate");
    expect(JSON.parse(job.command)).toMatchObject({ kind: "switch", mode: "dry-activate", watch: null, pre_switch_checks: [] });
    expect(shown_command(job.command).split("\n").slice(1)).toEqual(["sudo -n nixos-rebuild dry-activate --flake /etc/nixos --log-format internal-json"]);
  });

  it("confirms a switch once its HTTP checks pass, and only once", async () => {
    const { harness } = await awaiting();

    await cycle(harness);
    await cycle(harness);

    expect(harness.agent.commands.filter((command) => command.includes('"kind":"confirm_switch"'))).toHaveLength(1);
    expect(harness.store.job(harness.deployment.running_job()!.id)!.output).toContain("confirmed the switch");
  });

  it("polls a guarded switch every health_period", async () => {
    const { harness } = await awaiting({ ...guarded, health_period: "3s" });

    expect(harness.deployment.poll_interval()).toBe(3);
  });

  it("waits for a failing HTTP check, then tells the watchdog to roll back with why", async () => {
    const { harness } = await awaiting(guarded, async () => "answered 502 Bad Gateway");

    await cycle(harness);
    expect(harness.agent.commands.some((command) => command.includes('"kind":"signal_rollback"'))).toBe(false);
    clock.now += 121;
    await cycle(harness);
    clock.now -= 121;

    const signal = harness.agent.commands.find((command) => command.includes('"kind":"signal_rollback"'))!;
    expect(signal).toContain("HTTP health check failed: https://host.example/health: answered 502 Bad Gateway");
    expect(harness.agent.commands.some((command) => command.includes('"kind":"confirm_switch"'))).toBe(false);
  });

  it("records why a switch was rolled back", async () => {
    const { harness, run } = await awaiting();
    harness.agent.end(run, "@@x-nix-switch outcome rolled-back Health check 1 (curl) failed with status 7\n", 1);

    await cycle(harness);

    const job = harness.store.jobs()[0];
    expect(job?.error).toBe("Rolled back to the previous system: Health check 1 (curl) failed with status 7");
    expect(harness.store.events(harness.deployment.id)[0]?.message).toContain("Switch rolled back to the previous system: Health check 1");
  });

  it("fails a switch whose checks failed with nothing to roll back, even when its run ended well", async () => {
    for (const exit_code of [0, 1]) {
      const { harness, run } = await awaiting();
      harness.agent.end(run, "@@x-nix-switch outcome unchanged Health check 1 (curl) failed with status 7\n", exit_code);

      await cycle(harness);

      const job = harness.store.jobs()[0];
      expect(job?.state).toBe("failed");
      expect(job?.error).toBe("The checks failed, but the system had not changed, so nothing was rolled back: Health check 1 (curl) failed with status 7");
      expect(harness.store.events(harness.deployment.id)[0]).toMatchObject({ level: "error", message: expect.stringContaining("Switch failed: The checks failed") });
      expect(harness.deployment.evaluation().switch_failure?.reason).toContain("nothing was rolled back");
    }
  });

  it("names what failed for an unchanged switch that never activated", async () => {
    const harness = make_deployment({ magic_rollback: false });
    await harness.deployment.act("switch");
    harness.agent.end(harness.agent.last_run("switch")!, "@@x-nix-switch outcome unchanged Building or fetching the system failed with status 1\n", 1);

    await cycle(harness);

    expect(harness.store.jobs()[0]).toMatchObject({ state: "failed", error: "Nothing changed: Building or fetching the system failed with status 1" });
  });

  it("notes a switch set for the next boot until the host runs another system", async () => {
    const harness = make_deployment();
    await collect(harness);
    await harness.deployment.act("switch");
    harness.agent.end(harness.agent.last_run('"kind":"switch"')!, "@@x-nix-switch outcome deferred The new system changes kernel, so it starts at the next boot\n", 0);

    await cycle(harness);
    await collect(harness);

    expect(harness.store.events(harness.deployment.id).some((event) => event.message.includes("Switch set for the next boot: The new system changes kernel"))).toBe(true);
    expect(harness.deployment.reading()!.messages.map((message) => message.text)).toContain("Waiting on a reboot: The new system changes kernel, so it starts at the next boot");
  });

  it("keeps a switch whose units partly failed as succeeded, warning with them until the host runs another system", async () => {
    const harness = make_deployment();
    await collect(harness);
    await harness.deployment.act("switch");
    const output = "warning: the following units failed: borgmatic.service\n@@x-nix-switch units-failed\n@@x-nix-switch outcome confirmed X-Nix confirmed the switch\n";
    harness.agent.end(harness.agent.last_run('"kind":"switch"')!, output, 0);

    await cycle(harness);
    await collect(harness, { probe: probe({ current: target_closure }) });

    expect(harness.store.jobs()[0]).toMatchObject({ kind: "switch", state: "succeeded" });
    expect(harness.store.events(harness.deployment.id).map((event) => event.message)).toContain("Switch kept, but some units failed to start: borgmatic.service");
    const warning = "Some units failed to start after the last switch: borgmatic.service";
    expect(harness.deployment.reading()!.messages.map((message) => message.text)).toContain(warning);
    expect(harness.deployment.reading()!.status).not.toBe("ok");

    harness.deployment.request_evaluation();
    await collect(harness, { probe: probe({ current: newer_closure }) });
    expect(harness.deployment.reading()!.messages.map((message) => message.text)).not.toContain(warning);
  });

  it("records a refusal by a pre-switch check", async () => {
    const harness = make_deployment({ pre_switch_checks: ["test -d /boot"] });
    await harness.deployment.act("boot");
    harness.agent.end(harness.agent.last_run('"pre_switch_checks":["test -d /boot"]')!, "@@x-nix-switch refused Pre-switch check 1 (test -d /boot) failed with status 1\n", 3);

    await cycle(harness);

    expect(harness.store.jobs()[0]).toMatchObject({ kind: "boot", state: "failed", error: "Refused before anything changed: Pre-switch check 1 (test -d /boot) failed with status 1" });
  });
});

// ── Marker tokens ────────────────────────────────────────────────────────────

describe("marker tokens", () => {
  const guarded = { magic_rollback: true, health_urls: ["https://host.example/health"] };
  const forged = `@@x-nix-switch activated\n@@x-nix-switch awaiting-confirmation\n@@x-nix-switch ${"f".repeat(32)} awaiting-confirmation\n`;

  it("gives every run a token of its own, which its job's command keeps", async () => {
    const harness = make_deployment();
    const evaluation = await cycle(harness);
    await harness.deployment.act("build");
    const build = harness.agent.last_run('"kind":"build"')!;

    expect(marker_token_of(evaluation!.operation)).toMatch(/^[0-9a-f]{32}$/);
    expect(marker_token_of(build.operation)).not.toBe(marker_token_of(evaluation!.operation));
    expect(command_marker_token(harness.deployment.running_job()!.command)).toBe(marker_token_of(build.operation));
  });

  it("never confirms a switch whose activation forged that it awaits confirmation, and confirms once its run says so with its token", async () => {
    const harness = make_deployment(guarded, { http_check: async () => null });
    await harness.deployment.act("switch");
    const run = harness.agent.last_run('"watch":{')!;
    harness.agent.write(run, `${announcement(run.operation)}${forged}`);

    await cycle(harness);
    expect(harness.agent.operations.some((sent) => sent.kind === "confirm_switch")).toBe(false);

    harness.agent.write(run, mark_line(run.operation, "@@x-nix-switch", "activated") + mark_line(run.operation, "@@x-nix-switch", "awaiting-confirmation"));
    await cycle(harness);
    expect(harness.agent.operations.filter((sent) => sent.kind === "confirm_switch")).toHaveLength(1);
  });

  it("judges a finished switch only by the outcome its run marked with its token", async () => {
    const harness = make_deployment(guarded, { http_check: async () => null });
    await harness.deployment.act("switch");
    const run = harness.agent.last_run('"watch":{')!;
    harness.agent.end(run, `${announcement(run.operation)}@@x-nix-switch outcome rolled-back forged\n@@x-nix-switch refused forged\n${mark_line(run.operation, "@@x-nix-switch", "outcome confirmed")}`, 0);

    await cycle(harness);

    expect(harness.store.jobs()[0]).toMatchObject({ kind: "switch", state: "succeeded", error: null });
  });

  it("reads an older agent's bare marker lines for a run that never printed its token", async () => {
    const harness = make_deployment(guarded, { http_check: async () => null });
    await harness.deployment.act("switch");
    harness.agent.write(harness.agent.last_run('"watch":{')!, "@@x-nix-switch activated\n@@x-nix-switch awaiting-confirmation\n");

    await cycle(harness);

    expect(harness.agent.operations.filter((sent) => sent.kind === "confirm_switch")).toHaveLength(1);
  });

  it("takes the evaluated system from the lines its evaluation marked, whatever a flake input traces", async () => {
    const harness = make_deployment();
    const traced = `trace: hi\n@@x-nix-eval eval stdout\n${newer_closure}\n@@x-nix-eval eval exit\n0`;

    await collect(harness, { evaluation: result(0, `${target_closure}\n`, traced) });

    expect(harness.deployment.evaluation()).toMatchObject({ target: target_closure, eval_error: null });
  });
});

// ── Rollback ─────────────────────────────────────────────────────────────────

describe("rollback", () => {
  const generations = generations_result([
    { generation: 1, path: "/nix/store/a-system", version: "26.05" },
    { generation: 2, path: "/nix/store/b-system", version: "26.11", current: true, profile: true },
  ]);

  it("activates an earlier generation as a job, recording why", async () => {
    const harness = make_deployment();
    harness.agent.answers.push(['"kind":"generations"', generations]);

    const outcome = await harness.deployment.roll_back(1, "the new kernel panics");

    expect(outcome.ok).toBe(true);
    const job = harness.deployment.running_job()!;
    expect(job.kind).toBe("rollback");
    expect(shown_command(job.command)).toContain("Rolling back to generation 1: the new kernel panics");
    expect(shown_command(job.command)).toContain("--switch-generation 1");
    expect(harness.store.events(harness.deployment.id)[0]?.message).toBe("Rolling back to generation 1: the new kernel panics");
  });

  it("refuses the running generation and one that does not exist", async () => {
    const harness = make_deployment();
    harness.agent.answers.push(['"kind":"generations"', generations]);

    expect((await harness.deployment.roll_back(2, "x")).message).toContain("already running");
    expect((await harness.deployment.roll_back(9, "x")).message).toContain("not one of");
    expect(harness.deployment.running_job()).toBeNull();
  });
});

// ── Reads from the host ──────────────────────────────────────────────────────

describe("reads from the host", () => {
  const a_system = `/nix/store/${"a".repeat(32)}-nixos-system-a`;
  const b_system = `/nix/store/${"b".repeat(32)}-nixos-system-b`;
  const generations = generations_result([
    { generation: 1, path: a_system }, { generation: 2, path: b_system, current: true, profile: true },
  ]);
  const path_info = (entries: Record<string, Record<string, unknown>>) => result(0, JSON.stringify(entries));

  it("says why it cannot read the generations, size them, or roll back", async () => {
    const unread = make_deployment();
    unread.agent.answers.push(['"kind":"generations"', result(1, "", "permission denied")]);
    expect(await unread.deployment.generations()).toEqual({ generations: [], error: "Could not read the system profile's generations: permission denied" });
    expect((await unread.deployment.generation_sizes()).error).toContain("permission denied");
    expect(await unread.deployment.roll_back(1, "x")).toMatchObject({ ok: false, message: expect.stringContaining("permission denied") });
    expect((await unread.deployment.closure({ generation: 1 })).error).toContain("permission denied");

    const unsized = make_deployment();
    unsized.agent.answers.push(['"kind":"generations"', generations], ["--closure-size --json", result(1, "", "error: path not valid")]);
    expect(await unsized.deployment.generation_sizes()).toEqual({ sizes: [], error: "Could not size the system generations: error: path not valid" });
  });

  it("sizes each generation nix could size, newest first as listed", async () => {
    const harness = make_deployment();
    harness.agent.answers.push(['"kind":"generations"', generations], ["--closure-size --json", path_info({ [b_system]: { closureSize: 2048 } })]);
    expect(await harness.deployment.generation_sizes()).toEqual({ sizes: [{ generation: 2, closure_size_bytes: 2048 }], error: null });
  });

  it("keeps a rollback that could not start in the history", async () => {
    const harness = make_deployment();
    harness.agent.answers.push(['"kind":"generations"', generations]);
    harness.agent.start_error = new AgentError("agent busy");
    const outcome = await harness.deployment.roll_back(1, "x");
    expect(outcome).toMatchObject({ ok: false, message: "Could not start the rollback: agent busy" });
    expect(harness.store.job(outcome.job_id!)).toMatchObject({ kind: "rollback", state: "failed" });
  });

  it("reads a closure's graph of the running, the flake's or a generation's system, saying why it cannot", async () => {
    const harness = make_deployment();
    expect((await harness.deployment.closure({})).error).toBe("The running system has not been read yet");
    expect((await harness.deployment.closure({ which: "target" })).error).toBe("The flake has not been evaluated yet");
    harness.agent.answers.push(['"kind":"generations"', generations]);
    expect((await harness.deployment.closure({ generation: 9 })).error).toBe("Generation 9 is not one of the host's system generations");
    await collect(harness);

    harness.agent.answers.unshift(["--recursive", result(1, "", "error: not in store")]);
    expect((await harness.deployment.closure({ which: "target" })).error).toBe(`Could not read the closure of ${target_closure}: error: not in store; the flake's closure may not be built on the host yet`);
    harness.agent.answers.shift();
    harness.agent.answers.unshift(["--recursive", result(0, "{}")]);
    expect((await harness.deployment.closure({})).error).toBe(`nix path-info printed nothing readable for ${current_closure}`);
    harness.agent.answers.shift();
    harness.agent.answers.unshift(["--recursive", path_info({ [a_system]: { narSize: 10, closureSize: 10, references: [] } })]);
    expect(await harness.deployment.closure({ generation: 1 })).toMatchObject({ tree: { root: a_system }, error: null });
  });

  it("compares nothing it cannot, and keeps a diff that failed as a failed job", async () => {
    const harness = make_deployment();
    await collect(harness, { evaluation: result(0, `${current_closure}\n`) });
    expect((await harness.deployment.diff(false)).message).toBe("The running system is already the flake's");

    const unevaluated = make_deployment();
    unevaluated.agent.probe_result = probe();
    await unevaluated.deployment.cycle();
    unevaluated.store.save_evaluation(unevaluated.deployment.id, { ...unevaluated.deployment.evaluation(), target: null });
    expect((await unevaluated.deployment.diff(false)).message).toBe("The flake has not been evaluated yet");

    const odd = make_deployment();
    await collect(odd, { evaluation: result(0, "not-a-store-path\n") });
    expect((await odd.deployment.diff(false)).message).toBe("The running or the flake's closure is not a store path");

    const timed_out = make_deployment();
    await collect(timed_out);
    timed_out.agent.answers.push(['"kind":"closure_diff"', result(-1, "", "Timed out")]);
    expect(await timed_out.deployment.diff(true)).toEqual({ diff: null, message: "Could not compare the closures: Timed out" });

    const failed = make_deployment();
    await collect(failed);
    failed.agent.answers.push(['"kind":"closure_diff"', result(1, "", "error: boom")]);
    await failed.deployment.diff(true);
    expect(failed.store.jobs({ kind: "diff" })[0]).toMatchObject({ state: "failed", exit_code: 1 });
  });
});

// ── Package diff ─────────────────────────────────────────────────────────────

describe("package diff", () => {
  const diff_output = result(0, "@@x-nix-diff closures\nhello: 2.11 → 2.12, +4.0 KiB\n@@x-nix-diff sizes\n{}\n@@x-nix-diff derivations\n");

  it("compares the running closure with the flake's as a job, and reuses it for the same two", async () => {
    const harness = make_deployment();
    await collect(harness);
    harness.agent.answers.push(['"kind":"closure_diff"', diff_output]);

    const first = await harness.deployment.diff(false);
    await harness.deployment.diff(false);

    expect(first.diff?.changed.map((change) => change.name)).toEqual(["hello"]);
    expect(harness.store.jobs({ kind: "diff" })).toHaveLength(1);
    expect(harness.deployment.evaluation().last_diff?.job_id).toBe(first.diff?.job_id);
  });

  it("says the flake's closure is not built yet", async () => {
    const harness = make_deployment();
    await collect(harness);
    harness.agent.answers.push(['"kind":"closure_diff"', result(0, "@@x-nix-diff missing\n")]);

    const outcome = await harness.deployment.diff(false);

    expect(outcome.diff?.built).toBe(false);
    expect(outcome.message).toContain("not in the host's store yet");
  });

  it("has nothing to compare before an evaluation", async () => {
    expect((await make_deployment().deployment.diff(false)).message).toContain("not been read");
  });
});

// ── Live build progress ──────────────────────────────────────────────────────

describe("live build progress", () => {
  it("keeps a build's counts with its job and shows them as its progress", async () => {
    const harness = make_deployment();
    await harness.deployment.act("build");
    const run = harness.agent.last_run("internal-json")!;
    harness.agent.write(run, `@nix ${JSON.stringify({ action: "start", id: 5, type: 105, fields: ["/nix/store/dddddddddddddddddddddddddddddddd-hello-2.12.drv"] })}\n`
      + `@nix ${JSON.stringify({ action: "result", id: 5, type: 101, fields: ["make"] })}\n`);

    await cycle(harness);

    const job = harness.store.job(harness.deployment.running_job()!.id)!;
    expect(job.output).toBe("hello-2.12> make\n");
    expect(job.progress).toBe("Built 0, building 1; downloaded 0");
    expect(JSON.parse(job.live!).activities["5"].name).toBe("hello-2.12");
  });

  it("reads from the build's host which planned paths each planned derivation needs", async () => {
    const harness = make_deployment();
    const [hello, app] = ["/nix/store/dddddddddddddddddddddddddddddddd-hello-2.12.drv", "/nix/store/ffffffffffffffffffffffffffffffff-app-1.0.drv"];
    await harness.deployment.act("build");
    const run = harness.agent.last_run("internal-json")!;
    harness.agent.answers.push(['"kind":"derivations"', result(0, JSON.stringify({ [app]: [hello] }))]);
    const message = (msg: string) => `@nix ${JSON.stringify({ action: "msg", level: 3, msg })}\n`;
    harness.agent.write(run, message("these 2 derivations will be built:") + message(`  ${hello}`) + message(`  ${app}`));

    await cycle(harness);

    const asked = harness.agent.operations.find((operation) => operation.kind === "derivations");
    expect(asked).toEqual({ kind: "derivations", derivations: [hello, app], planned: [hello, app] });
    const planned = JSON.parse(harness.store.job(harness.deployment.running_job()!.id)!.live!).planned;
    expect(planned[app].needs).toEqual([hello]);
    expect(planned[hello].needs).toEqual([]);
  });

  it("reads a switch that builds on its own host, naming the build as its progress only while it builds", async () => {
    const harness = make_deployment({ configuration: "host" });
    const outcome = await harness.deployment.act("switch");
    const run = harness.agent.last_run("internal-json")!;
    const line = (entry: Record<string, unknown>) => `@nix ${JSON.stringify(entry)}\n`;
    harness.agent.write(run, line({ action: "start", id: 5, type: 105, fields: ["/nix/store/dddddddddddddddddddddddddddddddd-hello-2.12.drv"] }));

    await cycle(harness);

    expect(harness.store.job(outcome.job_id!)).toMatchObject({ kind: "switch", progress: "Built 0, building 1; downloaded 0" });
    harness.agent.write(run, line({ action: "stop", id: 5 }) + "activating the configuration...\n");
    await cycle(harness);
    const job = harness.store.job(outcome.job_id!)!;
    expect(job.progress).toBe("activating the configuration...");
    expect(JSON.parse(job.live!).builds_done).toBe(1);
  });
});

// ── Sleeping host ────────────────────────────────────────────────────────────

describe("a sleeping host that can be woken", () => {
  const wake = (timeout: number) => new Map([["pi", { mac: "aa:bb:cc:dd:ee:ff", broadcast: "127.0.0.1", port: 9, timeout, via: null, screen_off: null }]]);

  it("gets its job at once as waking, and the run starts once its agent dials in", async () => {
    const pi = new FakeAgent();
    let wakes = 0;
    const agents = new AgentPool("server", new FakeAgent(), async () => void wakes++);
    agents.set_wake(wake(60));
    const store = new Store(":memory:");
    const deployment = new Deployment(deployment_settings({ id: "pi", host: "pi" }), { store, agents, now: () => clock.now });

    const outcome = await deployment.act("switch");
    await deployment.cycle();
    expect(outcome.ok).toBe(true);
    expect(wakes).toBe(1);
    expect(store.job(outcome.job_id!)).toMatchObject({ state: "running", progress: "Waking pi" });

    agents.add("pi", pi);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(pi.long_runs).toHaveLength(1);
    expect(store.job(outcome.job_id!)?.run_id).toBe(pi.long_runs[0]?.run_id);
  });

  it("fails the job with why once the host does not wake in time", async () => {
    const agents = new AgentPool("server", new FakeAgent(), async () => {});
    agents.set_wake(wake(0.02));
    const store = new Store(":memory:");
    const deployment = new Deployment(deployment_settings({ id: "pi", host: "pi" }), { store, agents, now: () => clock.now });

    const outcome = await deployment.act("switch");
    await new Promise((resolve) => setTimeout(resolve, 60));

    expect(store.job(outcome.job_id!)).toMatchObject({ state: "failed", error: "The job could not be started" });
    expect(store.job(outcome.job_id!)?.output).toMatch(/did not connect within/);
    expect(deployment.running_job()).toBeNull();
  });
});

// ── Evaluated by its cache ───────────────────────────────────────────────────

describe("a deployment its cache builds", () => {
  const flake_epoch = clock.now - 7200;

  function fed(values: Record<string, unknown> = {}) {
    const store = new Store(":memory:");
    const agent = new FakeAgent();
    const cache = new Cache(cache_settings({ id: "fleet", name: "Fleet", flake: "/etc/nixos", configurations: ["host"], cache_url: "https://cache.example/fleet", info_url: false }), {
      store, agents: new AgentPool("host", agent), now: () => clock.now,
    });
    const checked: string[] = [];
    const harness = make_deployment({ cache: "fleet", configuration: "host", ...values }, { store, agent, caches: [cache], check_cache: (asked) => checked.push(asked.id) });
    const save_check = (row: Record<string, unknown>, evaluated_epoch = clock.now - 60) => store.save_cache_reading("fleet", {
      status: "online", checked_epoch: evaluated_epoch, messages: [], revision: "a".repeat(40), evaluated_epoch,
      flake: { last_modified_epoch: flake_epoch, oldest_input: "nixpkgs", inputs_last_modified_epoch: flake_epoch },
      rows: [{ name: "host", target: target_closure, eval_error: null, ...row }],
    });
    return { ...harness, cache, checked, save_check };
  }

  it("takes its target and revision from the cache's check rather than evaluating on its own", async () => {
    const harness = fed();
    harness.save_check({});

    await collect(harness);

    expect(harness.agent.long_runs.some((run) => run.command.includes("@@x-nix-eval"))).toBe(false);
    expect(harness.deployment.evaluation()).toMatchObject({ target: target_closure, flake_revision: "a".repeat(40), flake_last_modified_epoch: flake_epoch, evaluated_epoch: clock.now - 60 });
    expect(harness.deployment.reading()?.up_to_date).toBe(false);
  });

  it("remembers which of the cache's hosts evaluated it, so the flake's reading on another host can be compared", async () => {
    const harness = fed();
    harness.save_check({ host: "builder" });

    await collect(harness);

    expect(harness.deployment.evaluation().evaluated_on).toBe("builder");
  });

  it("keeps its last target when the cache's evaluation of it fails, saying so", async () => {
    const harness = fed();
    harness.save_check({});
    await collect(harness);
    harness.save_check({ target: null, eval_error: "error: attribute 'host' missing" }, clock.now - 30);

    await collect(harness);

    expect(harness.deployment.evaluation()).toMatchObject({ target: target_closure, eval_error: "Fleet cache: error: attribute 'host' missing" });
  });

  it("takes a check that ends while a job runs, without arming an automatic switch", async () => {
    const harness = fed({ auto_switch: true, auto_switch_after: "0" });
    harness.save_check({ target: null, eval_error: "error: attribute 'tag' missing" }, clock.now - 600);
    await collect(harness);
    expect(status_of(harness)).toBe("failed");
    const outcome = await harness.deployment.act("build");
    harness.save_check({}, clock.now - 30);

    await harness.deployment.cycle();

    expect(harness.deployment.running_job()?.id).toBe(outcome.job_id);
    expect(harness.deployment.evaluation()).toMatchObject({ target: target_closure, eval_error: null, evaluated_epoch: clock.now - 30 });
    const texts = harness.deployment.reading()!.messages.map((message) => message.text);
    expect(texts.some((text) => text.startsWith("Flake evaluation failed"))).toBe(false);
    expect(texts.some((text) => text.includes("switching automatically"))).toBe(false);
  });

  it("takes the target of a row saved before rows carried an evaluation error", async () => {
    const harness = fed();
    harness.save_check({ eval_error: undefined });

    await collect(harness);

    expect(harness.deployment.evaluation()).toMatchObject({ target: target_closure, eval_error: null });
  });

  it("switches automatically as a child of the cache job that found its target", async () => {
    const harness = fed({ auto_switch: true, auto_switch_after: "0" });
    harness.save_check({ target: target_closure, checked_by: undefined });
    harness.store.save_cache_reading("fleet", { ...harness.cache.reading()!, checked_by: 77 });

    await collect(harness);
    await cycle(harness);

    expect(harness.deployment.evaluation().target_found_by).toBe(77);
    expect(harness.deployment.running_job()).toMatchObject({ kind: "switch", trigger: "automatic", parent_job_id: 77 });
  });

  it("passes the job that asked it to evaluate on to its cache's next check", async () => {
    const harness = fed();
    harness.deployment.request_evaluation(12);
    await harness.cache.cycle();
    expect(harness.store.jobs({ kind: "check" })[0]?.parent_job_id).toBe(12);
  });

  it("asks the cache to check when asked to evaluate, and evaluates on its own once pinned", async () => {
    const harness = fed();
    harness.deployment.request_evaluation();
    expect(harness.checked).toEqual(["fleet"]);
    expect(harness.deployment.due_for_evaluation()).toBe(false);

    const pinned = fed({ pin: "v1" });
    expect(await cycle(pinned)).toBeDefined();
  });
});

// ── The evaluated revision ───────────────────────────────────────────────────

describe("the evaluated revision", () => {
  const evaluated_revision = "a".repeat(40);
  const read_revision = "b".repeat(40);
  const flake_epoch = clock.now - 7200;

  // A deployment of a flake that the host named reader reads, built on another host, evaluated on its own host at a revision.
  function followed(values: Record<string, unknown> = {}, reading: Record<string, unknown> | null = { revision: evaluated_revision, host: "reader" }) {
    const asked: string[] = [];
    const flakes = new Map([["config", flake_settings({ id: "config", url: "github:owner/config", host: "reader" })]]);
    const harness = make_deployment({ flake: "config", configuration: "host", build_agent: "builder", cache_url: "https://cache.example/fleet", ...values }, {
      flakes, read_flake: (flake_id) => asked.push(flake_id),
    });
    const builder = new FakeAgent();
    harness.agents.add("builder", builder);
    if (reading !== null) harness.store.save_reading("config", { last_modified_epoch: flake_epoch, metadata_error: null, ...reading });
    evaluated(harness.store, harness.deployment.id, target_closure, { flake_revision: evaluated_revision, flake_last_modified_epoch: flake_epoch, evaluated_on: null });
    return { ...harness, builder, asked };
  }

  it("switches when the flake's own reading on another host agrees with the evaluation", async () => {
    const harness = followed();

    expect((await harness.deployment.act("switch")).ok).toBe(true);
    expect(harness.builder.last_run('"kind":"build"')).toBeDefined();
    expect(harness.asked).toEqual([]);
  });

  it("refuses a switch when the evaluating host names another revision than the flake's own reading, reading and evaluating again", async () => {
    const harness = followed({}, { revision: read_revision, host: "reader" });

    const outcome = await harness.deployment.act("switch");

    expect(outcome).toEqual({
      ok: false, job_id: null, message: "host evaluated revision aaaaaaaaaaaa, but reader reads the flake at bbbbbbbbbbbb; evaluating again before switching",
    });
    expect(harness.asked).toEqual(["config"]);
    expect(harness.deployment.due_for_evaluation()).toBe(true);
    expect(harness.builder.long_runs).toHaveLength(0);
    expect(harness.agent.long_runs).toHaveLength(0);
    expect(harness.store.events(harness.deployment.id)[0]?.message).toBe("Not switching: host evaluated revision aaaaaaaaaaaa, but reader reads the flake at bbbbbbbbbbbb; evaluating again");
    expect(harness.deployment.action_refusal("switch")).toContain("reader reads the flake at");
    expect(harness.deployment.action_refusal("build")).toBeNull();

    await harness.deployment.act("switch");
    expect(harness.asked).toEqual(["config"]);
  });

  it("refuses a switch when the evaluation's date of the revision differs from the flake's own reading", async () => {
    const harness = followed({}, { revision: evaluated_revision, host: "reader", last_modified_epoch: flake_epoch - 60 });

    expect((await harness.deployment.act("switch")).message).toContain(`reports revision aaaaaaaaaaaa last changed at ${flake_epoch}, but reader reads ${flake_epoch - 60}`);
  });

  it("trusts the evaluation as before when no other host read the flake", async () => {
    for (const reading of [null, { revision: read_revision }, { revision: read_revision, host: "host" }]) {
      const harness = followed({}, reading);
      expect((await harness.deployment.act("switch")).ok).toBe(true);
    }
    const unknown = followed({}, { revision: read_revision, host: "reader" });
    evaluated(unknown.store, unknown.deployment.id, target_closure, { evaluated_on: undefined });
    expect((await unknown.deployment.act("switch")).ok).toBe(true);
  });

  it("refuses a switch whose evaluation names another commit than the commit it is pinned at", async () => {
    const harness = followed({ pin: "c".repeat(40) }, null);

    expect((await harness.deployment.act("switch")).message).toBe("The evaluation reports revision aaaaaaaaaaaa, but the deployment is pinned at cccccccccccc; evaluating again before switching");
    expect(followed({ pin: evaluated_revision }, null).deployment.action_refusal("switch")).toBeNull();
    expect(followed({ pin: "v1" }, null).deployment.action_refusal("switch")).toBeNull();
  });

  it("holds an automatic switch while the flake's own reading disagrees, and switches once it agrees", async () => {
    const asked: string[] = [];
    const flakes = new Map([["config", flake_settings({ id: "config", url: "github:owner/config", host: "reader" })]]);
    const harness = make_deployment({ flake: "config", auto_switch: true, auto_switch_after: "30m" }, { flakes, read_flake: (flake_id) => asked.push(flake_id) });
    harness.store.save_reading("config", { revision: read_revision, host: "reader", last_modified_epoch: clock.now - 3600, metadata_error: null });
    await collect(harness, { metadata: metadata({ revision: evaluated_revision, last_modified_epoch: clock.now - 3600 }) });
    rewind_drift(harness, 1801);
    rewind_evaluation(harness, 60);

    await harness.deployment.cycle();
    await cycle(harness);

    expect(harness.deployment.running_job()).toBeNull();
    expect(messages_of(harness)).toContain("Not switching automatically: host evaluated revision aaaaaaaaaaaa, but reader reads the flake at bbbbbbbbbbbb; evaluating again");
    expect(asked).toEqual(["config"]);

    harness.store.save_reading("config", { revision: evaluated_revision, host: "reader", last_modified_epoch: clock.now - 3600, metadata_error: null });
    await collect(harness, { metadata: metadata({ revision: evaluated_revision, last_modified_epoch: clock.now - 3600 }) });
    await cycle(harness);
    expect(harness.deployment.running_job()?.trigger).toBe("automatic");
  });

  it("never activates what an automatic switch's build made when it is not the evaluated system", async () => {
    const harness = make_deployment({ build_agent: "builder", cache_url: "https://cache.example/fleet", auto_switch: true, auto_switch_after: "30m" });
    const builder = new FakeAgent();
    harness.agents.add("builder", builder);
    await collect(harness, { metadata: metadata({ last_modified_epoch: clock.now - 3600 }) });
    rewind_drift(harness, 1801);
    await collect(harness);
    await cycle(harness);
    const job = harness.store.jobs({ kind: "switch" })[0];
    expect(job).toMatchObject({ trigger: "automatic", state: "running", parent_job_id: harness.store.jobs({ kind: "eval" })[0]?.id });
    // The build it starts on the builder first is its own child.
    expect(harness.store.jobs({ kind: "build" })[0]?.parent_job_id).toBe(job?.id);

    builder.end(builder.last_run('"kind":"build"')!, `${newer_closure}\n`, 0);
    await harness.deployment.cycle();

    expect(harness.store.job(defined(job).id)?.state).toBe("failed");
    expect(harness.agent.long_runs.some((run) => run.command.includes("switch-to-configuration"))).toBe(false);
    expect(harness.agent.operations.some((operation) => innermost(operation).kind === "switch")).toBe(false);
  });
});

// ── Its view ─────────────────────────────────────────────────────────────────

describe("the deployment's view", () => {
  it("reads its evaluation and reading once, however many checks look at them", () => {
    const harness = make_deployment({ gc: {} });
    const reads = { evaluation: 0, reading: 0 };
    const { evaluation, reading } = harness.store;
    harness.store.evaluation = ((id: string) => (id === harness.deployment.id && reads.evaluation++, evaluation.call(harness.store, id))) as Store["evaluation"];
    harness.store.reading = ((id: string) => (id === harness.deployment.id && reads.reading++, reading.call(harness.store, id))) as Store["reading"];

    const view = deployment_view(harness.deployment);

    expect(reads).toEqual({ evaluation: 1, reading: 1 });
    // Outside the view, each read is fresh again.
    expect(view.evaluation).toEqual(harness.deployment.evaluation());
    expect(reads.evaluation).toBe(2);
  });
});
