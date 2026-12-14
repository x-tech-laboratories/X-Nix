import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { changed_parts } from "../src/agent/operations/switch.ts";
import type { Context } from "../src/agent/programs.ts";

import { ConfigError, deployment_settings, host_settings } from "../src/server/config.ts";
import {
  confirm_operation, kept_awake, parse_generations, rollback_operation, rollback_signal_operation, switch_job_operation, switch_verdict, watch_token,
} from "../src/server/nixos/switch.ts";
import {
  accepted_prefix, command_marker_token, marker_token_of, markers_mark, one_line, quote_markers, with_marker_token, type KeptAwakeOperation, type Operation,
  type ProgramsOperation, type SwitchOperation,
} from "../src/shared/operations.ts";
import { orbit_settings, target_closure } from "./fake_agent.ts";

// ── Setup ────────────────────────────────────────────────────────────────────

const settings = orbit_settings;

// The switch inside any inhibitor.
function switch_of(operation: Operation): SwitchOperation {
  const inner = operation.kind === "kept_awake" ? operation.operation : operation;
  if (inner.kind !== "switch") throw new Error(`${inner.kind} is not a switch`);
  return inner;
}

function token_of(operation: Operation): string | null {
  return watch_token(JSON.stringify(operation));
}

// ── Settings ─────────────────────────────────────────────────────────────────

describe("switch settings", () => {
  it("roll back an unconfirmed switch by default, and leave the checks off", () => {
    const guarded = settings();

    expect([guarded.magic_rollback, guarded.pre_switch_checks, guarded.health_commands, guarded.health_urls]).toEqual([true, [], [], []]);
    expect([guarded.activation_timeout, guarded.health_period, guarded.health_timeout]).toEqual([240, 5, 120]);
    const operation = switch_of(switch_job_operation(guarded, "switch", "ab12"));
    expect(operation.watch?.magic_rollback).toBe(true);
    expect(operation.pre_switch_checks).toEqual([]);
  });

  it("keep magic_rollback off by default for a target_host, which a guarded switch cannot reach", () => {
    const remote = settings({ target_host: "root@orbit" });

    expect(remote.magic_rollback).toBe(false);
    expect(switch_of(switch_job_operation(remote, "switch", "ab12")).watch).toBeNull();
  });

  it("take an explicit magic_rollback over the default", () => {
    const plain = settings({ magic_rollback: false });

    expect(plain.magic_rollback).toBe(false);
    expect(plain.confirm_timeout).toBe(30);
    expect(switch_of(switch_job_operation(plain, "switch", "ab12")).watch).toBeNull();
    expect(settings({ magic_rollback: true }).confirm_timeout).toBe(30);
  });

  it("give the default rollback two minutes to confirm a switch of the server's own host, and thirty seconds elsewhere", () => {
    const own = (values: Record<string, unknown>) => deployment_settings({ id: "orbit-deploy", ...values }, 0, undefined, (name) => host_settings({ id: name ?? "orbit" }), undefined, "orbit");

    expect(own({}).confirm_timeout).toBe(120);
    expect(own({ host: "orbit" }).confirm_timeout).toBe(120);
    expect(own({ host: "tide" }).confirm_timeout).toBe(30);
    expect(own({ host: "tide", switch_agent: "orbit" }).confirm_timeout).toBe(120);
    expect(own({ magic_rollback: true }).confirm_timeout).toBe(30);
    expect(own({ confirm_timeout: "45s" }).confirm_timeout).toBe(45);
  });

  it("never watch a boot or a dry activation, whatever magic_rollback says", () => {
    for (const mode of ["boot", "dry-activate"] as const) expect(switch_of(switch_job_operation(settings(), mode, "ab12")).watch).toBeNull();
  });

  it("have a switch stop what holds the Nix store database open only when asked, and never for a target_host", () => {
    const asked = switch_of(switch_job_operation(settings({ close_nix_lock_holders: true }), "switch", "ab12"));
    const remote = switch_of(switch_job_operation(settings({ close_nix_lock_holders: true, target_host: "root@orbit" }), "switch", "ab12"));

    expect(switch_of(switch_job_operation(settings(), "switch", "ab12")).close_nix_lock_holders).toBeUndefined();
    expect(asked.close_nix_lock_holders).toEqual({ sudo: true });
    expect(remote.close_nix_lock_holders).toBeUndefined();
  });

  it("set a switch for the next boot only when defer_switch_on names parts and the host's own new system is known", () => {
    const cached = switch_of(switch_job_operation(settings({ defer_switch_on: ["kernel", "systemd"] }), "switch", "ab12", target_closure));
    const built = switch_of(switch_job_operation(settings({ defer_switch_on: ["kernel"], configuration: "orbit" }), "switch", "ab12"));

    expect(cached.defer).toMatchObject({ parts: ["kernel", "systemd"], system: target_closure });
    expect(cached.defer!.boot_steps.at(-1)!.argv).toEqual(["sudo", "-n", `${target_closure}/bin/switch-to-configuration`, "boot"]);
    expect(built.defer!.system).toBe('/etc/nixos#nixosConfigurations."orbit".config.system.build.toplevel');
    expect(built.fetch_steps).toHaveLength(1);
    expect(switch_of(switch_job_operation(settings(), "switch", "ab12", target_closure)).defer).toBeNull();
    expect(switch_of(switch_job_operation(settings({ defer_switch_on: ["kernel"] }), "boot", "ab12", target_closure)).defer).toBeNull();
    expect(switch_of(switch_job_operation(settings({ defer_switch_on: ["kernel"], target_host: "root@orbit" }), "switch", "ab12", target_closure)).defer).toBeNull();
    expect(() => settings({ defer_switch_on: ["firmware"] })).toThrow(ConfigError);
  });

  it("name the parts the new system changes from the running one", async () => {
    const root = mkdtempSync(join(tmpdir(), "x-nix-defer-"));
    // Two systems sharing systemd but not the kernel.
    for (const name of ["kernel-a", "kernel-b", "systemd", "running", "next"]) mkdirSync(join(root, name));
    symlinkSync(join(root, "kernel-a"), join(root, "running", "kernel"));
    symlinkSync(join(root, "kernel-b"), join(root, "next", "kernel"));
    for (const system of ["running", "next"]) symlinkSync(join(root, "systemd"), join(root, system, "systemd"));
    const context = { out: { write: () => true } } as unknown as Context;

    const defer = { parts: ["kernel", "systemd", "dbus"] as const, nix: ["nix"], boot_steps: [] };
    expect(await changed_parts(context, { ...defer, parts: [...defer.parts], system: join(root, "next") }, join(root, "running"))).toEqual(["kernel"]);
    expect(await changed_parts(context, { ...defer, parts: [...defer.parts], system: join(root, "running") }, join(root, "running"))).toEqual([]);
    rmSync(root, { recursive: true });
  });

  it("accept only http and https health URLs", () => {
    expect(settings({ health_urls: ["https://orbit.example/health"] }).health_urls).toEqual(["https://orbit.example/health"]);
    expect(() => settings({ health_urls: ["orbit:22"] })).toThrow(ConfigError);
  });

  it("refuse a target_host for a guarded switch, whose checks and watchdog run in the activated host's agent", () => {
    expect(() => settings({ target_host: "root@orbit" })).not.toThrow();
    for (const guard of [{ magic_rollback: true }, { pre_switch_checks: ["true"] }, { health_commands: ["true"] }, { health_urls: ["https://orbit.example/health"] }]) {
      expect(() => settings({ target_host: "root@orbit", ...guard })).toThrow(/target_host/);
    }
  });
});

// ── Operations ───────────────────────────────────────────────────────────────

describe("switch operations", () => {
  it("builds the system before the watchdog starts for a guarded nixos-rebuild, so the build never uses up the activation's time", () => {
    const guarded = switch_of(switch_job_operation(settings({ magic_rollback: true, configuration: "Orbit", build_progress: false }), "switch", "ab12"));

    expect(guarded.fetch_steps).toEqual([{
      argv: ["nix", "--extra-experimental-features", "nix-command flakes", "build", "--no-link", "--keep-going", "--print-build-logs",
        '/etc/nixos#nixosConfigurations."Orbit".config.system.build.toplevel'],
    }]);
    expect(switch_of(switch_job_operation(settings({ configuration: "Orbit", build_progress: false, magic_rollback: false }), "switch", "ab12")).fetch_steps).toEqual([]);
    expect(switch_of(switch_job_operation(settings({ magic_rollback: true }), "switch", "ab12")).fetch_steps).toEqual([]);
    expect(switch_of(switch_job_operation(settings({ magic_rollback: true, configuration: "Orbit", build_host: "root@tide" }), "switch", "ab12")).fetch_steps).toEqual([]);
  });

  it("builds the system first for a checked nixos-rebuild, so its pre-switch checks run again between the build and the activation", () => {
    const checked = (values: Parameters<typeof settings>[0]) => switch_of(switch_job_operation(settings({ magic_rollback: false, configuration: "Orbit", build_progress: false, ...values }), "switch", "ab12"));
    const installable = '/etc/nixos#nixosConfigurations."Orbit".config.system.build.toplevel';

    expect(checked({ pre_switch_checks: ["test -d /boot"] }).fetch_steps!.map((step) => step.argv.at(-1))).toEqual([installable]);
    expect(checked({ host_pre_switch_checks: ["boot-space"] }).fetch_steps!.map((step) => step.argv.at(-1))).toEqual([installable]);
    // Without a configuration nixos-rebuild alone knows what it builds, so its checks run once, before it.
    expect(switch_of(switch_job_operation(settings({ magic_rollback: false, pre_switch_checks: ["true"] }), "switch", "ab12")).fetch_steps).toEqual([]);
    // A dry activation runs no checks, so it builds nothing first.
    expect(switch_of(switch_job_operation(settings({ magic_rollback: false, configuration: "Orbit", pre_switch_checks: ["true"] }), "dry-activate", "ab12")).fetch_steps).toEqual([]);
  });

  it("with build_progress, builds a guarded system first printing nix's structured log, and leaves an unguarded one to nixos-rebuild", () => {
    const guarded = switch_of(switch_job_operation(settings({ magic_rollback: true, configuration: "Orbit" }), "switch", "ab12"));
    const plain = switch_of(switch_job_operation(settings({ configuration: "Orbit", magic_rollback: false }), "switch", "ab12"));

    expect(guarded.fetch_steps!.map((step) => step.argv.join(" "))).toEqual([
      'nix --extra-experimental-features nix-command flakes build --no-link --log-format internal-json -v --keep-going --print-build-logs /etc/nixos#nixosConfigurations."Orbit".config.system.build.toplevel',
    ]);
    expect(plain.fetch_steps).toEqual([]);
    expect(plain.steps[0]?.argv.join(" ")).toContain("nixos-rebuild switch --flake /etc/nixos#Orbit --log-format internal-json");
  });

  it("runs nixos-rebuild alone in each mode when nothing guards it", () => {
    const plain = switch_of(switch_job_operation(settings(), "boot", "ab12"));

    expect(plain.steps).toEqual([{ argv: ["sudo", "-n", "nixos-rebuild", "boot", "--flake", "/etc/nixos", "--log-format", "internal-json"] }]);
    expect(plain.activation_name).toBe("nixos-rebuild boot");
    const dry = switch_of(switch_job_operation(settings({ magic_rollback: true, pre_switch_checks: ["false"] }), "dry-activate", "ab12"));
    expect([dry.watch, dry.pre_switch_checks]).toEqual([null, []]);
  });

  it("watches only the modes that activate, but checks before any of them", () => {
    const guarded = settings({ magic_rollback: true });

    expect(token_of(switch_job_operation(guarded, "test", "ab12"))).toBe("ab12");
    expect(token_of(switch_job_operation(guarded, "boot", "ab12"))).toBeNull();
    expect(switch_of(switch_job_operation(settings({ pre_switch_checks: ["true"] }), "boot", "ab12")).pre_switch_checks).toEqual(["true"]);
  });

  it("gives the watchdog its timeouts and worded reasons", () => {
    const watch = switch_of(switch_job_operation(settings({ magic_rollback: true, health_commands: ["true"], confirm_timeout: "30s", health_timeout: "1m" }), "test", "ab12")).watch!;

    expect(watch).toMatchObject({ token: "ab12", rollback_mode: "test", require_sudo: true, confirm_window: 90, magic_rollback: true, health_commands: ["true"] });
    expect(watch.unconfirmed_reason).toContain("did not confirm");
    expect(watch.activation_reason).toContain("did not finish");
  });

  it("confirms and asks for a rollback through the switch agent", () => {
    expect(confirm_operation("ab12")).toEqual({ kind: "confirm_switch", token: "ab12" });
    expect(rollback_signal_operation("ab12", "asked")).toEqual({ kind: "signal_rollback", token: "ab12", reason: "asked" });
  });

  it("rolls back on target_host over SSH as nixos-rebuild does, and here under sudo", () => {
    const remote = rollback_operation(settings({ target_host: "root@orbit" }), 7, "asked") as ProgramsOperation;
    const local = rollback_operation(settings(), 7, "asked") as ProgramsOperation;

    expect(remote.note).toBe("Rolling back to generation 7: asked");
    expect(remote.steps[0]).toEqual({ argv: ["nix-env", "-p", "/nix/var/nix/profiles/system", "--switch-generation", "7"], ssh: { host: "root@orbit", sudo: true } });
    expect(local.steps.map((step) => step.argv)).toEqual([
      ["sudo", "-n", "nix-env", "-p", "/nix/var/nix/profiles/system", "--switch-generation", "7"],
      ["sudo", "-n", "/nix/var/nix/profiles/system/bin/switch-to-configuration", "switch"],
    ]);
  });

  it("activates from the cache in each mode when the switch is given a store path", () => {
    const from_cache = settings({ switch_from_cache: true, cache_url: "https://cache.example/fleet", magic_rollback: true });

    expect(switch_of(switch_job_operation(from_cache, "dry-activate", "ab12", target_closure)).steps.at(-1)!.argv)
      .toEqual(["sudo", "-n", `${target_closure}/bin/switch-to-configuration`, "dry-activate"]);
    const switching = switch_of(switch_job_operation(from_cache, "switch", "ab12", target_closure));
    expect(switching.watch?.token).toBe("ab12");
    expect(switching.activation_name).toBe("The switch from the cache");
    expect(JSON.stringify(switching)).not.toContain("nixos-rebuild");
  });

  it("holds the inhibitor only with inhibit_sleep, on target_host when there is one", () => {
    expect(switch_job_operation(settings(), "switch", "ab12").kind).toBe("switch");
    const here = switch_job_operation(settings({ inhibit_sleep: true }), "switch", "ab12") as KeptAwakeOperation;
    expect(here.kind).toBe("kept_awake");
    expect(here.inhibitor).toEqual({ argv: ["sudo", "-n", "systemd-inhibit", "--what=sleep", "--mode=block", "--who=X-Nix", "--why=switching", "cat"] });
    const there = switch_job_operation(settings({ inhibit_sleep: true, target_host: "root@orbit" }), "switch", "ab12") as KeptAwakeOperation;
    expect(there.inhibitor.ssh).toEqual({ host: "root@orbit", sudo: true });
    expect(there.inhibitor.argv[0]).toBe("systemd-inhibit");
    expect((kept_awake(settings({ inhibit_sleep: true }), rollback_operation(settings(), 3, "asked")) as KeptAwakeOperation).warning)
      .toBe("Could not keep the host awake during the switch; switching anyway");
  });

  it("refuses a generation that is not a number", () => {
    expect(() => rollback_operation(settings(), 0, "asked")).toThrow("0 is not a generation number");
  });

  it("finds no watch token in a command from before operations", () => {
    expect(watch_token("sudo -n nixos-rebuild switch --flake /etc/nixos")).toBeNull();
  });
});

// ── Generations ──────────────────────────────────────────────────────────────

describe("generations", () => {
  it("reads the generations the agent printed, and none from a read that printed nothing", () => {
    const generations = [{ generation: 2, created_epoch: 1700100000, path: "/nix/store/b-nixos-system", version: "26.11", current: true, booted: false, profile: true }];

    expect(parse_generations(JSON.stringify(generations))).toEqual(generations);
    expect(parse_generations("")).toEqual([]);
    expect(parse_generations("{}")).toEqual([]);
  });
});

// ── Marker tokens ────────────────────────────────────────────────────────────

describe("marker tokens", () => {
  const token = randomBytes(16).toString("hex");
  const other = randomBytes(16).toString("hex");
  const header = `${markers_mark} ${token}\n`;

  it("are fresh for each run, kept on the switch inside its wrappers and in the job's command", () => {
    const operation = switch_job_operation(settings({ inhibit_sleep: true }), "switch", "ab12");
    const first = with_marker_token(operation);
    const second = with_marker_token(operation);

    expect(first.kind).toBe("kept_awake");
    expect(marker_token_of(first)).toMatch(/^[0-9a-f]{32}$/);
    expect(marker_token_of(first)).not.toBe(marker_token_of(second));
    expect(command_marker_token(JSON.stringify(first))).toBe(marker_token_of(first));
    expect(marker_token_of(operation)).toBeNull();
    expect(command_marker_token("sudo -n nixos-rebuild switch")).toBeNull();
    expect(marker_token_of({ kind: "probe", marker_token: "not hex\n@@x-nix-switch" })).toBeNull();
  });

  it("are required of every marker line once the run has printed its own", () => {
    expect(accepted_prefix(`${header}@@x-nix-switch refused\n`, "@@x-nix-switch", token)).toBe(`@@x-nix-switch ${token}`);
    expect(accepted_prefix("@@x-nix-switch refused\n", "@@x-nix-switch", token)).toBe("@@x-nix-switch");
    expect(accepted_prefix(`${header}@@x-nix-switch refused\n`, "@@x-nix-switch", null)).toBe("@@x-nix-switch");
    expect(accepted_prefix(`${markers_mark} ${other}\n`, "@@x-nix-switch", token)).toBe("@@x-nix-switch");
  });

  it("leave forged and wrongly tokened switch lines unread in a run that printed its token", () => {
    const forged = [
      "@@x-nix-switch activated", "@@x-nix-switch awaiting-confirmation", "@@x-nix-switch refused forged",
      `@@x-nix-switch ${other} outcome rolled-back forged`, "@@x-nix-switch units-failed", "the following units failed: forged.service",
    ].join("\n");
    const verdict = switch_verdict(`${header}${forged}\n@@x-nix-switch ${token} phase switch\n`, token);

    expect(verdict).toEqual({ refused: null, watching: false, building: false, activated: false, units_failed: null, awaiting_confirmation: false, outcome: null });

    const real = switch_verdict(`${header}${forged}\n@@x-nix-switch ${token} activated\n@@x-nix-switch ${token} awaiting-confirmation\n@@x-nix-switch ${token} outcome confirmed\n`, token);
    expect([real.activated, real.awaiting_confirmation, real.outcome, real.refused]).toEqual([true, true, { kind: "confirmed", reason: "" }, null]);
  });

  it("read an older agent's bare switch lines for a run that never printed its token", () => {
    const verdict = switch_verdict("@@x-nix-switch activated\n@@x-nix-switch awaiting-confirmation\nthe following units failed: a.service\n", token);

    expect([verdict.activated, verdict.awaiting_confirmation, verdict.units_failed]).toEqual([true, true, "a.service"]);
  });

  it("name the failed units only once a tokened line says units failed", () => {
    const verdict = switch_verdict(`${header}the following units failed: a.service\n@@x-nix-switch ${token} units-failed\n`, token);

    expect(verdict.units_failed).toBe("a.service");
  });

  it("keep free text on one line and copied marker lines unread", () => {
    expect(one_line("first\r\n@@x-nix-switch outcome confirmed\nthird")).toBe("first @@x-nix-switch outcome confirmed third");
    expect(rollback_signal_operation("ab12", "down\n@@x-nix-switch outcome confirmed")).toMatchObject({ reason: "down @@x-nix-switch outcome confirmed" });
    expect(quote_markers(`building\n@@x-nix-switch awaiting-confirmation\n${markers_mark} ${token}\nok @@x-nix-cache\n`))
      .toBe(`building\n> @@x-nix-switch awaiting-confirmation\n> ${markers_mark} ${token}\nok @@x-nix-cache\n`);
  });
});
