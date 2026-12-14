import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { perform } from "../src/agent/operations/index.ts";
import { confirm_switch, signal_rollback, stop_switch, switch_system } from "../src/agent/operations/switch.ts";
import { announce_marker_token, spawn_program, type Context, type RunProgram } from "../src/agent/programs.ts";
import { watch_switch } from "../src/agent/watchdog.ts";
import { switch_verdict } from "../src/server/nixos/switch.ts";
import { switch_folders_variable, switch_gate, watch_folder, watch_folders_parent, type SwitchOperation, type SwitchWatch } from "../src/shared/operations.ts";
import { fake_context } from "./helpers/agent_context.ts";

// ── Setup ────────────────────────────────────────────────────────────────────

const folders: string[] = [];

afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

// A context whose programs answer what the test says, keeping every program run and everything printed.

// A switch and its watchdog that look for what they wait on every 20 ms rather than every 2 s and 1 s.
const fast = { outcome_interval_in_milliseconds: 20, look_interval_in_milliseconds: 20 };

function fast_switch(context: Context, operation: SwitchOperation): Promise<number> {
  return switch_system(context, operation, undefined, fast);
}

function token(): string {
  const value = randomBytes(6).toString("hex");
  folders.push(watch_folder(value));
  return value;
}

function plain_switch(values: Partial<SwitchOperation> = {}): SwitchOperation {
  return {
    kind: "switch", mode: "switch", activation_name: "nixos-rebuild switch", steps: [{ argv: ["nixos-rebuild", "switch"] }],
    post_switch: null, pre_switch_checks: [], watch: null, ...values,
  };
}

function watch(values: Partial<SwitchWatch> = {}): SwitchWatch {
  return {
    token: "ab12", rollback_mode: "switch", require_sudo: true, activation_timeout: 20, confirm_window: 20, magic_rollback: false,
    health_commands: [], health_period: 1, health_timeout: 0, activation_reason: "The activation did not finish in time",
    unconfirmed_reason: "Nothing confirmed the switch", ...values,
  };
}

// A watchdog's folder, as a switch leaves it, holding the given files.
function watch_dir(settings: SwitchWatch, files: Record<string, string> = {}): string {
  const folder = mkdtempSync(join(tmpdir(), "x-nix-watchdog-test-"));
  folders.push(folder);
  writeFileSync(join(folder, "watch.json"), JSON.stringify({ ...settings, look_interval_in_milliseconds: fast.look_interval_in_milliseconds }));
  // A previous system that is not the running one, so a rollback has something to do.
  writeFileSync(join(folder, "previous_system"), "/nix/store/00000000000000000000000000000000-previous\n");
  writeFileSync(join(folder, "previous_profile"), "system-1-link\n");
  for (const [name, text] of Object.entries(files)) writeFileSync(join(folder, name), text);
  return folder;
}

// ── Switch ───────────────────────────────────────────────────────────────────

describe("a switch's gate", () => {
  // A switch run with a marker token, whose fetch step runs `during` before it ends.
  function gated(during: (token: string) => void = () => {}) {
    const marker_token = randomBytes(16).toString("hex");
    folders.push(switch_gate(marker_token));
    const { context, ran, output } = fake_context((argv) => {
      if (argv[1] === "build") during(marker_token);
      return {};
    });
    context.marker_token = marker_token;
    const operation = plain_switch({ fetch_steps: [{ argv: ["nix", "build", "/nix/store/bbbb-system"] }] });
    return { context, ran, output, marker_token, operation };
  }
  const stop = (context: Context, token: string) => stop_switch(context, { kind: "stop_switch", token, reason: "Superseded by revision bbbbbbbbbbbb" });

  it("keeps a switch stopped while it builds from ever activating, and says so as it refuses", async () => {
    let stopped: number | null = null;
    const { context, ran, output, marker_token, operation } = gated((token) => void stop(fake_context().context, token).then((status) => (stopped = status)));

    const status = await fast_switch(context, operation);

    expect(stopped).toBe(0);
    expect(status).toBe(3);
    expect(ran.some((argv) => argv[0] === "nixos-rebuild")).toBe(false);
    expect(output()).toContain(`@@x-nix-switch ${marker_token} phase build\n`);
    expect(output()).toContain(`@@x-nix-switch ${marker_token} refused Superseded by revision bbbbbbbbbbbb\n`);
    expect(switch_verdict(`@@x-nix-markers ${marker_token}\n${output()}`, marker_token)).toMatchObject({ refused: "Superseded by revision bbbbbbbbbbbb", building: false });
  });

  it("refuses a stop once the switch has taken its gate, and takes a second stop before it as the first", async () => {
    const { context, marker_token, operation } = gated();
    expect(await fast_switch(context, operation)).toBe(0);
    const late = fake_context();
    expect(await stop(late.context, marker_token)).toBe(1);
    expect(late.output()).toContain("has begun to change the host");

    const early = gated();
    expect(await stop(fake_context().context, early.marker_token)).toBe(0);
    expect(await stop(fake_context().context, early.marker_token)).toBe(0);
    expect(await fast_switch(early.context, early.operation)).toBe(3);
  });

  it("is never taken by a run without a marker token, which an older server starts", async () => {
    const { context, output } = fake_context();
    expect(await fast_switch(context, plain_switch())).toBe(0);
    expect(output()).not.toContain("phase build");
  });
});

describe("a switch's pre-switch checks", () => {
  const fetch = { argv: ["nix", "build", "--no-link", "/nix/store/bbbb-system"] };
  const check = "test -d /boot";

  // A gated switch with one pre-switch check and a build, whose programs answer `answer`, given which pass of the check
  // runs (1 or 2) and the switch's marker token.
  function checked(answer: (argv: string[], pass: number, token: string) => { exit_code?: number } = () => ({})) {
    const marker_token = randomBytes(16).toString("hex");
    folders.push(switch_gate(marker_token));
    let pass = 0;
    const { context, ran, output } = fake_context((argv) => {
      if (argv[2] === check) pass += 1;
      return answer(argv, pass, marker_token);
    });
    context.marker_token = marker_token;
    return { context, ran, output, marker_token, operation: plain_switch({ pre_switch_checks: [check], fetch_steps: [fetch] }) };
  }
  const labels = (ran: string[][]) => ran.map((argv) => (argv[2] === check ? "check" : argv[0]));

  it("run before the build and again after it, right before the activation, which takes the gate only after the second pass", async () => {
    const gate_at: Record<string, boolean> = {};
    const { context, ran, output, marker_token, operation } = checked((argv, pass, token) => {
      gate_at[argv[2] === check ? `check ${pass}` : argv[0]!] = existsSync(switch_gate(token));
      return {};
    });

    expect(await fast_switch(context, operation)).toBe(0);

    expect(labels(ran)).toEqual(["check", "nix", "check", "nixos-rebuild"]);
    expect(gate_at).toEqual({ "check 1": false, nix: false, "check 2": false, "nixos-rebuild": true });
    expect(readFileSync(switch_gate(marker_token), "utf8")).toBe("committed\n");
    const mark = `@@x-nix-switch ${marker_token}`;
    expect(output()).toContain(`${mark} phase build\n${mark} phase pre-switch-checks\n`);
    expect(output()).toContain([
      `$ ${check}`, "Every pre-switch check passed", `${mark} phase fetch`, `$ nix build --no-link /nix/store/bbbb-system`,
      `${mark} phase pre-switch-checks`, "Running the pre-switch checks again after the build", `$ ${check}`, "Every pre-switch check passed after the build", `${mark} phase switch`,
    ].join("\n"));
  });

  it("refuse the switch before it changes the host when the second pass fails, saying it ran after the build", async () => {
    const { context, ran, output, marker_token, operation } = checked((argv, pass) => (argv[2] === check && pass === 2 ? { exit_code: 4 } : {}));

    expect(await fast_switch(context, operation)).toBe(3);

    expect(labels(ran)).toEqual(["check", "nix", "check"]);
    expect(existsSync(switch_gate(marker_token))).toBe(false);
    expect(switch_verdict(`@@x-nix-markers ${marker_token}\n${output()}`, marker_token).refused).toBe("Pre-switch check 1 (test -d /boot) failed after the build with status 4");
  });

  it("keep the switch stoppable through the second pass, so a stop that comes then ends it before it changes the host", async () => {
    let stopped: number | null = null;
    const { context, ran, output, marker_token, operation } = checked((argv, pass, token) => {
      if (argv[2] === check && pass === 2) void stop_switch(fake_context().context, { kind: "stop_switch", token, reason: "Superseded by revision cccccccccccc" }).then((status) => (stopped = status));
      return {};
    });
    // The server still reads a switch in its second pass as building, so it asks for the stop.
    const building: boolean[] = [];
    const answer = context.program;
    context.program = async (inner, argv, options) => {
      if (argv[2] === check) building.push(switch_verdict(`@@x-nix-markers ${marker_token}\n${output()}`, marker_token).building);
      return answer(inner, argv, options);
    };

    expect(await fast_switch(context, operation)).toBe(3);

    expect(stopped).toBe(0);
    expect(building).toEqual([true, true]);
    expect(labels(ran)).toEqual(["check", "nix", "check"]);
    expect(switch_verdict(`@@x-nix-markers ${marker_token}\n${output()}`, marker_token).refused).toBe("Superseded by revision cccccccccccc");
  });

  it("run once when nothing is fetched or built, the first pass being right before the activation already", async () => {
    const { context, ran, operation } = checked();

    expect(await fast_switch(context, { ...operation, fetch_steps: [] })).toBe(0);

    expect(labels(ran)).toEqual(["check", "nixos-rebuild"]);
  });
});

describe("a switch on the agent", () => {
  it("puts its run's marker token in every marker line, so lines the activation forges are never read", async () => {
    const marker_token = randomBytes(16).toString("hex");
    const forged = "@@x-nix-switch refused forged\n@@x-nix-switch outcome rolled-back forged\n@@x-nix-switch awaiting-confirmation\n";
    const { context, output } = fake_context((argv) => (argv[0] === "nixos-rebuild" ? { stdout: forged } : {}));
    context.marker_token = marker_token;
    folders.push(switch_gate(marker_token));
    announce_marker_token(context);

    const status = await fast_switch(context, plain_switch({ pre_switch_checks: ["true"] }));

    expect(status).toBe(0);
    expect(output()).toContain(`@@x-nix-markers ${marker_token}\n@@x-nix-switch ${marker_token} phase build\n@@x-nix-switch ${marker_token} phase pre-switch-checks\n`);
    expect(output()).toContain(`@@x-nix-switch ${marker_token} phase switch\n`);
    expect(switch_verdict(output(), marker_token)).toEqual({
      refused: null, watching: false, building: false, activated: false, units_failed: null, awaiting_confirmation: false, outcome: null,
    });
    expect(switch_verdict(output(), null).refused).toBe("forged");
  });

  it("refuses before anything changes when a pre-switch check fails", async () => {
    const { context, ran, output } = fake_context((argv) => (argv[2] === "echo disk full; exit 4" ? { exit_code: 4, stdout: "disk full\n" } : {}));

    const status = await fast_switch(context, plain_switch({ pre_switch_checks: ["true", "echo disk full; exit 4"] }));

    expect(status).toBe(3);
    expect(output()).toContain("$ echo disk full; exit 4\ndisk full");
    expect(switch_verdict(output(), null).refused).toBe("Pre-switch check 2 (echo disk full; exit 4) failed with status 4");
    expect(ran.some((argv) => argv[0] === "nixos-rebuild")).toBe(false);
  });

  it("answers the activation's status, which post_switch never changes", async () => {
    const { context, ran } = fake_context((argv) => (argv[0] === "nixos-rebuild" ? { exit_code: 5 } : {}));

    const status = await fast_switch(context, plain_switch({ post_switch: ["/bin/sh", "-c", "true"], pre_switch_checks: ["true"] }));

    expect(status).toBe(5);
    expect(ran.map((argv) => argv[0])).toEqual(["/bin/sh", "nixos-rebuild", "/bin/sh"]);
  });

  it("keeps a system whose activation only failed to start some units, naming them", async () => {
    const failed = { exit_code: 4, stdout: "warning: the following units failed: borgmatic.service, nginx.service\n" };
    const { context, output } = fake_context((argv) => (argv[0] === "nixos-rebuild" ? failed : {}));

    const status = await fast_switch(context, plain_switch());

    expect(status).toBe(0);
    expect(switch_verdict(output(), null).units_failed).toBe("borgmatic.service, nginx.service");
  });

  it("leaves a guarded switch with failed units to its health checks, keeping it when they pass", async () => {
    const watched = watch({ token: token(), require_sudo: false, activation_timeout: 1, confirm_window: 0, health_commands: ["true"] });
    const { context, output } = fake_context((argv) => (argv[0] === "nixos-rebuild" ? { exit_code: 4 } : {}));

    const status = await fast_switch(context, plain_switch({ watch: watched }));

    const verdict = switch_verdict(output(), null);
    expect([verdict.activated, verdict.awaiting_confirmation, verdict.units_failed]).toEqual([true, true, "units it did not name"]);
    expect(verdict.outcome?.kind).toBe("kept");
    expect(status).toBe(0);
  }, 20_000);

  it("still rolls back a switch with failed units whose health check fails", async () => {
    const watched = watch({ token: token(), require_sudo: false, health_commands: ["curl -f localhost"], health_timeout: 0 });
    const { context, output } = fake_context((argv) => {
      if (argv[0] === "nixos-rebuild") return { exit_code: 4 };
      return argv[2] === "curl -f localhost" ? { exit_code: 1, stdout: "nginx is down\n" } : {};
    });

    await fast_switch(context, plain_switch({ watch: watched }));

    const verdict = switch_verdict(output(), null);
    expect(verdict.awaiting_confirmation).toBe(false);
    expect(verdict.outcome?.reason).toContain("Health check 1 (curl -f localhost) failed with status 1: nginx is down");
  }, 20_000);

  it("fetches from the cache before its watchdog starts, so a slow download leaves the activation its whole time", async () => {
    const watched = watch({ token: token(), require_sudo: false, activation_timeout: 1, confirm_window: 0 });
    const { context, ran, output } = fake_context();
    const fetch = ["nix", "build", "--no-link", "/nix/store/00000000000000000000000000000000-new"];
    const answer = context.program;
    let fetched = false;
    // Only the first fetch downloads; the steps' own fetch finds the closure there.
    context.program = async (inner, argv, options) => {
      if (argv.join(" ") === fetch.join(" ") && !fetched) {
        fetched = true;
        await new Promise((resolve) => setTimeout(resolve, 1200));
      }
      return answer(inner, argv, options);
    };

    await fast_switch(context, plain_switch({ fetch_steps: [{ argv: fetch }], steps: [{ argv: fetch }, { argv: ["switch-to-configuration", "switch"] }], watch: watched }));

    const text = output();
    expect(text.indexOf("phase fetch")).toBeLessThan(text.indexOf("phase watch"));
    expect(ran.map((argv) => argv[0])).toEqual(["nix", "nix", "switch-to-configuration"]);
    expect(switch_verdict(text, null).outcome?.kind).toBe("kept");
  }, 20_000);

  it("ends unchanged, before any watchdog, when the fetch from the cache fails", async () => {
    const watched = watch({ token: token() });
    const { context, ran, output } = fake_context((argv) => (argv[0] === "nix" ? { exit_code: 1 } : {}));

    const status = await fast_switch(context, plain_switch({ fetch_steps: [{ argv: ["nix", "build"] }], watch: watched }));

    expect(status).toBe(1);
    expect(switch_verdict(output(), null).outcome).toEqual({ kind: "unchanged", reason: "Building or fetching the system failed with status 1" });
    expect(ran).toEqual([["nix", "build"]]);
    expect(existsSync(watch_folder(watched.token))).toBe(false);
  });

  it("asks its watchdog to roll back a failing health check, with the check's output as the reason, and fails", async () => {
    const watched = watch({ token: token(), require_sudo: false, health_commands: ["curl -f localhost"], health_timeout: 0 });
    const { context, output } = fake_context((argv) => (argv[2] === "curl -f localhost" ? { exit_code: 1, stdout: "nginx is down\n" } : {}));

    const status = await fast_switch(context, plain_switch({ watch: watched }));

    // Even with nothing to roll back, a switch whose checks failed exits with a failure.
    expect(status).toBe(1);

    const verdict = switch_verdict(output(), null);
    expect(verdict.activated).toBe(true);
    expect(verdict.awaiting_confirmation).toBe(false);
    // The watchdog only rolls back a system that changed, which a test host's never has.
    expect(["unchanged", "rollback-failed"]).toContain(verdict.outcome?.kind);
    expect(verdict.outcome?.reason).toContain("Health check 1 (curl -f localhost) failed with status 1: nginx is down");
    expect(existsSync(watch_folder(watched.token))).toBe(false);
  }, 20_000);

  it("fails a switch nothing confirmed under magic_rollback, even when the system had not changed", async () => {
    const watched = watch({ token: token(), require_sudo: false, confirm_window: 0, magic_rollback: true });
    const { context, output } = fake_context();

    const status = await fast_switch(context, plain_switch({ watch: watched }));

    expect(["unchanged", "rollback-failed"]).toContain(switch_verdict(output(), null).outcome?.kind);
    expect(status).toBe(1);
  }, 20_000);

  it("succeeds with a switch kept unconfirmed without magic_rollback", async () => {
    const watched = watch({ token: token(), require_sudo: false, confirm_window: 0 });
    const { context, output } = fake_context();

    const status = await fast_switch(context, plain_switch({ watch: watched }));

    expect(switch_verdict(output(), null).outcome?.kind).toBe("kept");
    expect(status).toBe(0);
  }, 20_000);

  it("skips its activation when X-Nix stopped it as its watchdog started, ending unchanged", async () => {
    const watched = watch({ token: token(), require_sudo: false, health_commands: ["true"] });
    const { context, ran, output } = fake_context();
    const write = context.out.write;
    context.out = {
      write: (chunk) => {
        write(chunk);
        if (chunk.toString().startsWith("The watchdog in ")) writeFileSync(join(watch_folder(watched.token), "rollback"), "Stopped by admin before the activation ended\n");
      },
    };

    const status = await fast_switch(context, plain_switch({ watch: watched, post_switch: ["true"] }));

    expect(status).toBe(1);
    expect(ran).toEqual([]);
    const verdict = switch_verdict(output(), null);
    expect(verdict.watching).toBe(true);
    expect(verdict.activated).toBe(false);
    expect(verdict.outcome).toEqual({ kind: "unchanged", reason: "Stopped by admin before the activation ended" });
  }, 20_000);

  it("lets an activation X-Nix stopped finish, then has its watchdog roll it back without health checks", async () => {
    const watched = watch({ token: token(), require_sudo: false, health_commands: ["curl -f localhost"] });
    const { context, ran, output } = fake_context((argv) => {
      if (argv[0] === "nixos-rebuild") writeFileSync(join(watch_folder(watched.token), "rollback"), "Stopped by admin before the activation ended\n");
      return {};
    });

    const status = await fast_switch(context, plain_switch({ watch: watched }));

    expect(status).toBe(1);
    expect(ran.map((argv) => argv[0])).toEqual(["nixos-rebuild"]);
    const verdict = switch_verdict(output(), null);
    expect(verdict.activated).toBe(true);
    expect(verdict.awaiting_confirmation).toBe(false);
    expect(verdict.outcome).toEqual({ kind: "unchanged", reason: "Stopped by admin before the activation ended" });
  }, 20_000);

  it("ends once its watchdog gives an outcome, while the activation still hangs", async () => {
    const watched = watch({ token: token(), require_sudo: false, activation_timeout: 0 });
    const { context, ran, output } = fake_context();
    const hanging: RunProgram = (inner, argv, options) => (argv[0] === "nixos-rebuild" ? new Promise(() => {}) : context.program(inner, argv, options));

    const status = await fast_switch({ ...context, program: hanging }, plain_switch({ watch: watched, post_switch: ["true"] }));

    expect(status).toBe(1);
    expect(output()).toContain("nixos-rebuild switch is still running, but its watchdog has given its outcome, so this switch ends here");
    // A test host's system never changed, so the watchdog has nothing to roll back.
    expect(switch_verdict(output(), null).outcome).toEqual({ kind: "unchanged", reason: "The activation did not finish in time" });
    expect(ran).not.toContainEqual(["true"]);
    expect(existsSync(watch_folder(watched.token))).toBe(false);
  }, 20_000);
});

// ── Watchdog ─────────────────────────────────────────────────────────────────

describe("the watchdog", () => {
  it("ends once X-Nix confirms the activated switch", async () => {
    const { context, ran } = fake_context();

    expect(await watch_switch(watch_dir(watch(), { activated: "", confirmed: "" }), context)).toBe("confirmed");
    expect(ran).toEqual([]);
  });

  it("rolls back when asked, resetting the profile and activating the previous system", async () => {
    const { context, ran } = fake_context();

    const outcome = await watch_switch(watch_dir(watch(), { ended: "", rollback: "asked\n" }), context);

    expect(outcome).toBe("rolled-back asked");
    expect(ran).toEqual([
      ["sudo", "-n", "nix-env", "-p", "/nix/var/nix/profiles/system", "--switch-generation", "1"],
      ["sudo", "-n", "/nix/store/00000000000000000000000000000000-previous/bin/switch-to-configuration", "switch"],
    ]);
  });

  it("says so when the previous system does not activate cleanly, and rolls a test switch back for now only", async () => {
    const { context, ran } = fake_context((argv) => (argv.at(-1) === "test" ? { exit_code: 1 } : {}));

    const outcome = await watch_switch(watch_dir(watch({ rollback_mode: "test", require_sudo: false }), { ended: "", rollback: "asked" }), context);

    expect(outcome).toBe("rollback-failed asked; the previous system did not activate cleanly");
    expect(ran.at(-1)).toEqual(["/nix/store/00000000000000000000000000000000-previous/bin/switch-to-configuration", "test"]);
  });

  it("rolls nothing back when the previous system was not known as the switch began", async () => {
    const { context, ran } = fake_context();
    const folder = watch_dir(watch(), { ended: "", rollback: "asked\n", previous_system: "\n" });

    expect(await watch_switch(folder, context)).toBe("rollback-failed asked; the previous system was not known when the switch began, so nothing was rolled back");
    expect(ran).toEqual([]);
  });

  it("changes nothing while the switch lock is still held, and names its holder", async () => {
    const { context, ran } = fake_context();
    const holder = { pid: 2466309, ppid: 2466307, name: ".switch-to-conf", age_in_seconds: 240 };

    const outcome = await watch_switch(watch_dir(watch(), { ended: "", rollback: "asked\n" }), context, undefined, () => [holder]);

    expect(outcome).toBe("rollback-failed asked; nothing was rolled back, as the switch lock is still held by .switch-to-conf (pid 2466309, running for 4 minutes)");
    expect(ran).toEqual([]);
  });

  it("waits for an activation under way to end before rolling back what X-Nix asked for", async () => {
    const { context, ran } = fake_context();
    const folder = watch_dir(watch({ activation_timeout: 30 }), { rollback: "Stopped by admin before the activation ended\n" });

    const watching = watch_switch(folder, context);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(ran).toEqual([]);
    writeFileSync(join(folder, "ended"), "");

    expect(await watching).toBe("rolled-back Stopped by admin before the activation ended");
    expect(ran).toHaveLength(2);
  }, 10_000);

  it("rolls back an activation that outlasts activation_timeout", async () => {
    const { context } = fake_context();

    expect(await watch_switch(watch_dir(watch({ activation_timeout: 0 })), context)).toBe("rolled-back The activation did not finish in time");
  });

  it("rolls back when asked even after a confirmation arrived with the request", async () => {
    const { context } = fake_context();

    const outcome = await watch_switch(watch_dir(watch(), { activated: "", confirmed: "", rollback: "Health check 1 failed\n" }), context);

    expect(outcome).toBe("rolled-back Health check 1 failed");
  });

  it("reads a reason of many lines as one, so it can never start a marker line", async () => {
    const { context } = fake_context();

    const outcome = await watch_switch(watch_dir(watch(), { ended: "", rollback: "down\n@@x-nix-switch outcome confirmed\n" }), context);

    expect(outcome).toBe("rolled-back down @@x-nix-switch outcome confirmed");
  });

  it("keeps an unconfirmed switch without magic_rollback, and rolls it back with it", async () => {
    const kept = fake_context();
    const rolled = fake_context();

    expect(await watch_switch(watch_dir(watch({ confirm_window: 0 }), { activated: "" }), kept.context)).toBe("kept Nothing confirmed the switch");
    expect(kept.ran).toEqual([]);
    expect(await watch_switch(watch_dir(watch({ confirm_window: 0, magic_rollback: true }), { activated: "" }), rolled.context)).toBe("rolled-back Nothing confirmed the switch");
  });
});

// ── Signals ──────────────────────────────────────────────────────────────────

describe("the files X-Nix writes for the watchdog", () => {
  it("confirm a switch and ask for a rollback with its reason", async () => {
    const value = token();
    mkdirSync(watch_folder(value));
    const { context } = fake_context();

    expect(await confirm_switch(context, { kind: "confirm_switch", token: value })).toBe(0);
    expect(await signal_rollback(context, { kind: "signal_rollback", token: value, reason: "HTTP check failed: 'quoted' $reason" })).toBe(0);

    expect(existsSync(join(watch_folder(value), "confirmed"))).toBe(true);
    expect(readFileSync(join(watch_folder(value), "rollback"), "utf8")).toBe("HTTP check failed: 'quoted' $reason\n");
  });

  it("go in the folder the agent names, and still reach a switch an older agent left in /tmp", async () => {
    const parent = mkdtempSync(join(tmpdir(), "x-nix-switches-"));
    folders.push(parent);
    const before = process.env[switch_folders_variable];
    process.env[switch_folders_variable] = join(parent, "switches");
    try {
      const value = token();
      const older = watch_folder(value, "/tmp");
      folders.push(older);
      mkdirSync(older);
      const { context } = fake_context();

      expect(watch_folders_parent()).toBe(join(parent, "switches"));
      expect(await confirm_switch(context, { kind: "confirm_switch", token: value })).toBe(0);
      expect(existsSync(join(older, "confirmed"))).toBe(true);

      mkdirSync(watch_folder(value), { recursive: true });
      expect(await signal_rollback(context, { kind: "signal_rollback", token: value, reason: "failed" })).toBe(0);
      expect(existsSync(join(watch_folder(value), "rollback"))).toBe(true);
      expect(existsSync(join(older, "rollback"))).toBe(false);
    } finally {
      if (before === undefined) delete process.env[switch_folders_variable];
      else process.env[switch_folders_variable] = before;
    }
  });

  it("write a rollback reason of many lines as one", async () => {
    const value = token();
    mkdirSync(watch_folder(value));
    const { context } = fake_context();

    expect(await signal_rollback(context, { kind: "signal_rollback", token: value, reason: "down\r\n@@x-nix-switch outcome confirmed" })).toBe(0);

    expect(readFileSync(join(watch_folder(value), "rollback"), "utf8")).toBe("down @@x-nix-switch outcome confirmed\n");
  });

  it("fail once the switch's folder is gone", async () => {
    const { context } = fake_context();

    expect(await confirm_switch(context, { kind: "confirm_switch", token: token() })).toBe(1);
    expect(await signal_rollback(context, { kind: "signal_rollback", token: token(), reason: "late" })).toBe(1);
  });

  it("refuse a token that is not one", async () => {
    const { context } = fake_context();

    await expect(confirm_switch(context, { kind: "confirm_switch", token: "../etc" })).rejects.toThrow("not a switch token");
  });
});

// ── Wrappers ─────────────────────────────────────────────────────────────────

describe("the wrappers", () => {
  function real_context() {
    let output = "";
    const sink = { write: (chunk: Buffer | string) => void (output += chunk.toString()) };
    const context: Context = { out: sink, err: sink, signal: new AbortController().signal, own_groups: false, log: false, stdin: null, program: spawn_program };
    return { context, output: () => output };
  }

  it("stop an operation that runs past its time with the status timeout gives", async () => {
    const { context } = real_context();

    const status = await perform(context, { kind: "timed", seconds: 1, operation: { kind: "programs", steps: [{ argv: ["/bin/sh", "-c", "sleep 5"] }] } });

    expect(status).toBe(124);
  }, 10_000);

  it("hold an inhibitor quietly while it holds", async () => {
    const { context, output } = real_context();

    const status = await perform(context, { kind: "kept_awake", inhibitor: { argv: ["cat"] }, warning: "No inhibitor", operation: { kind: "programs", steps: [{ argv: ["true"] }] } });

    expect(status).toBe(0);
    expect(output()).not.toContain("No inhibitor");
  });
});

describe("a switch's verdict on hostile output", () => {
  it("skips a failed-units line too long to be one, in linear time", () => {
    const started = performance.now();
    const verdict = switch_verdict(`${"the following units failed: ".repeat(40_000)}\r\nthe following units failed: nginx.service\n`, null);
    expect(performance.now() - started).toBeLessThan(1000);
    expect(verdict.units_failed).toBe("nginx.service");
  });
});
