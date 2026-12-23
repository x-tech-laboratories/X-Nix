import { createVerify, generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { build, cache_holds, evaluate, github_land, github_update, https_token_env, local_update, tend_pull_request } from "../src/agent/operations/deploy.ts";
import { is_github_token, perform } from "../src/agent/operations/index.ts";
import { announce_marker_token, type ProgramResult } from "../src/agent/programs.ts";
import { ConfigError, deployment_settings, flake_settings, parse_config } from "../src/server/config.ts";
import {
  build_operation, builds_candidate, cache_holds_operation, cache_switch_steps, can_update, eval_operation, metadata_operation, post_switch_argv, rebuild_steps, split_eval_output,
  land_operation, tend_pull_request_operation, update_operation, update_branch, wants_run_token,
} from "../src/server/nixos/commands.ts";
import { github_repository, local_path, parse_metadata, pin_reference, short_revision } from "../src/server/nixos/flake.ts";
import { generation_of, parse_probe, reboot_required } from "../src/server/nixos/probe.ts";
import { pin_args, unfetchable_exit_code, type BuildOperation, type EvaluateOperation, type GithubTokenOperation, type GithubUpdateOperation, type LocalUpdateOperation, type Operation, type TendPullRequestOperation } from "../src/shared/operations.ts";
import { current_closure, orbit_settings } from "./fake_agent.ts";
import { fake_context } from "./helpers/agent_context.ts";
import { defined } from "./helpers/defined.ts";

// ── Setup ────────────────────────────────────────────────────────────────────

const settings = orbit_settings;

function flake(values: Record<string, unknown> = {}) {
  return flake_settings({ id: "config", url: "/etc/nixos", ...values });
}

const nix = ["nix", "--extra-experimental-features", "nix-command flakes"];

// A context whose programs answer what the test says, keeping every program run and everything shown.

// The operation inside a timed wrapper.
function inner<Kind extends Operation>(operation: Operation): Kind {
  return (operation.kind === "timed" ? operation.operation : operation) as Kind;
}

// ── Evaluation ───────────────────────────────────────────────────────────────

const current_drv = `${current_closure}.drv`;

// How nix answers the evaluation of current_closure: its derivation, with this error output, then the derivation's output.
function evaluates(stderr = ""): (argv: string[]) => Partial<ProgramResult> {
  return (argv) => (argv.includes("--derivation") ? { stdout: `${current_drv}\n`, stderr } : argv.includes("--binding") ? { stdout: `${current_closure}\n` } : {});
}

describe("the evaluation", () => {
  it("carries its own timeout", () => {
    const operation = eval_operation(settings({ eval_timeout: "5m" }), "host");

    expect(operation.seconds).toBe(300);
    expect(operation.operation.kind).toBe("evaluate");
  });

  it("refreshes a remote flake but not a local one", () => {
    expect(inner<EvaluateOperation>(eval_operation(settings(), "host")).refresh).toBe(false);
    expect(inner<EvaluateOperation>(eval_operation(settings({ flake: "github:owner/config" }), "host")).refresh).toBe(true);
  });

  it("never writes the lock file and evaluates the configured attribute", async () => {
    const { context, ran } = fake_context();

    await evaluate(context, inner<EvaluateOperation>(eval_operation(settings(), "ridge")));

    expect(ran.every((argv) => argv.includes("--no-write-lock-file"))).toBe(true);
    expect(ran[1]?.at(-1)).toBe('/etc/nixos#nixosConfigurations."ridge".config.system.build.toplevel');
  });

  it("fetches a remote flake once and evaluates the locked reference that read names, so the revision reported is the one evaluated", async () => {
    const locked = `github:owner/config/${"c".repeat(40)}?narHash=sha256-x`;
    const { context, ran, output } = fake_context((argv) => (argv.includes("metadata") ? { stdout: JSON.stringify({ url: locked }) } : evaluates()(argv)));

    expect(await evaluate(context, inner<EvaluateOperation>(eval_operation(settings({ flake: "github:owner/config" }), "ridge")))).toBe(0);

    expect(ran).toEqual([
      [...nix, "flake", "metadata", "--json", "--no-write-lock-file", "--refresh", "github:owner/config"],
      [...nix, "path-info", "--derivation", "--no-write-lock-file", `${locked}#nixosConfigurations."ridge".config.system.build.toplevel`],
      ["nix-store", ...nix.slice(1), "--query", "--binding", "out", current_drv],
    ]);
    expect(split_eval_output(output(), "missing", null).eval.stdout).toBe(current_closure);
    expect(split_eval_output(output(), "missing", null).drv.stdout).toBe(current_drv);
  });

  it("fetches the remote flake afresh in the evaluation when the metadata read fails", async () => {
    const { context, ran } = fake_context((argv) => (argv.includes("metadata") ? { exit_code: 1, stderr: "rate limited" } : evaluates()(argv)));

    expect(await evaluate(context, inner<EvaluateOperation>(eval_operation(settings({ flake: "github:owner/config" }), "ridge")))).toBe(1);

    expect(ran[1]).toEqual([...nix, "path-info", "--derivation", "--no-write-lock-file", "--refresh", 'github:owner/config#nixosConfigurations."ridge".config.system.build.toplevel']);
  });

  it("uses nix's copy of a flake fixed at a commit, in evaluation, build and switch, rather than fetching it afresh", () => {
    const commit = "d".repeat(40);
    for (const flake of [`github:owner/config/${commit}`, `github:owner/config?rev=${commit}`, `git+https://git.example/config?ref=main&rev=${commit}`]) {
      expect(inner<EvaluateOperation>(eval_operation(settings({ flake }), "host")).refresh).toBe(false);
      expect(build_operation(settings({ flake }), "host").refresh).toBe(false);
      expect(defined(rebuild_steps(settings({ flake }), "switch")[0]).argv).not.toContain("--refresh");
    }
    expect(inner<EvaluateOperation>(eval_operation(settings({ flake: "github:owner/config?ref=v1.2" }), "host")).refresh).toBe(true);
  });

  it("splits back into the toplevel and the metadata when run", async () => {
    const { context, output } = fake_context((argv) => argv.includes("metadata")
      ? { stdout: '{"lastModified": 1}', stderr: "fetching" }
      : evaluates("evaluating")(argv));

    const status = await evaluate(context, inner<EvaluateOperation>(eval_operation(settings(), "host")));
    const parts = split_eval_output(output(), "missing", null);

    expect(status).toBe(0);
    expect(parts.eval).toEqual({ exit_code: 0, stdout: current_closure, stderr: "evaluating" });
    expect(parts.metadata).toEqual({ exit_code: 0, stdout: '{"lastModified": 1}', stderr: "fetching" });
  });

  it("fails when either command does", async () => {
    const { context, output } = fake_context((argv) => (argv.includes("metadata") ? { exit_code: 1, stderr: "no network" } : evaluates()(argv)));

    expect(await evaluate(context, inner<EvaluateOperation>(eval_operation(settings(), "host")))).toBe(1);
    expect(split_eval_output(output(), "missing", null).metadata).toEqual({ exit_code: 1, stdout: "", stderr: "no network" });
  });

  it("reads only the marker lines with its run's token, leaving lines a flake input traces in the error output", async () => {
    const marker_token = randomBytes(16).toString("hex");
    const traced = `trace: hi\n@@x-nix-eval eval exit\n0\n@@x-nix-eval ${randomBytes(16).toString("hex")} eval stdout\n/nix/store/forged`;
    const { context, output } = fake_context((argv) => (argv.includes("metadata") ? { stdout: "{}" } : evaluates(traced)(argv)));
    context.marker_token = marker_token;
    announce_marker_token(context);

    await evaluate(context, inner<EvaluateOperation>(eval_operation(settings(), "host")));
    const parts = split_eval_output(output(), "missing", marker_token);

    expect(parts.eval).toEqual({ exit_code: 0, stdout: current_closure, stderr: traced });
  });

  it("evaluates other deployments' systems in one pass first, then its own from the cache that pass filled, keeping their errors out of its own", async () => {
    const locked = `github:owner/config/${"c".repeat(40)}`;
    const { context, ran, output } = fake_context((argv) => {
      if (argv.includes("metadata")) return { stdout: JSON.stringify({ url: locked }) };
      if (argv.includes("--derivation") && argv.length > nix.length + 4 && argv.at(-2)!.includes("#")) return { exit_code: 1, stderr: "error: in vega" };
      return evaluates()(argv);
    });
    const operation = inner<EvaluateOperation>(eval_operation(settings({ flake: "github:owner/config" }), "ridge", ["vega", "lyra"]));

    expect(await evaluate(context, operation)).toBe(0);

    const of = (attribute: string) => `${locked}#nixosConfigurations."${attribute}".config.system.build.toplevel`;
    expect(ran[1]).toEqual([...nix, "path-info", "--derivation", "--no-write-lock-file", of("ridge"), of("vega"), of("lyra")]);
    expect(ran[2]).toEqual([...nix, "path-info", "--derivation", "--no-write-lock-file", of("ridge")]);
    const parts = split_eval_output(output(), "missing", null);
    expect(parts.eval).toEqual({ exit_code: 0, stdout: current_closure, stderr: "" });
    expect(output()).toContain("shared stderr\nerror: in vega");
  });

  it("names the other systems only when there are any, so what it evaluates for itself reads the same", () => {
    expect(inner<EvaluateOperation>(eval_operation(settings(), "ridge"))).not.toHaveProperty("also");
    expect(inner<EvaluateOperation>(eval_operation(settings(), "ridge", ["vega"])).also).toEqual(["vega"]);
  });

  it("reports a failed evaluation with nix's error and no derivation", async () => {
    const { context, output } = fake_context((argv) => (argv.includes("--derivation") ? { exit_code: 1, stderr: "error: attribute 'ridge' missing" } : { stdout: "{}" }));

    expect(await evaluate(context, inner<EvaluateOperation>(eval_operation(settings(), "ridge")))).toBe(1);

    const parts = split_eval_output(output(), "missing", null);
    expect(parts.eval).toEqual({ exit_code: 1, stdout: "", stderr: "error: attribute 'ridge' missing" });
    expect(parts.drv.exit_code).toBe(1);
  });

  it("fails a command the run never reported on", () => {
    const parts = split_eval_output("@@x-nix-eval eval stderr\nkilled\n", "The evaluation ended before reporting", null);

    expect(parts.eval).toEqual({ exit_code: 1, stdout: "", stderr: "The evaluation ended before reporting" });
    expect(parts.metadata.exit_code).toBe(1);
  });
});

// ── Switch ───────────────────────────────────────────────────────────────────

describe("the switch", () => {
  const argv = (values: Record<string, unknown> = {}, mode: "switch" | "boot" = "switch") => defined(rebuild_steps(settings({ build_progress: false, ...values }), mode)[0]).argv;

  it("switches to the flake, naming the configuration when set", () => {
    expect(argv()).toEqual(["sudo", "-n", "nixos-rebuild", "switch", "--flake", "/etc/nixos"]);
    expect(argv({ configuration: "ridge" })).toContain("/etc/nixos#ridge");
    expect(argv({}, "boot")).toEqual(["sudo", "-n", "nixos-rebuild", "boot", "--flake", "/etc/nixos"]);
  });

  it("honours require_sudo and appends rebuild_args", () => {
    expect(argv({ require_sudo: false })).toEqual(["nixos-rebuild", "switch", "--flake", "/etc/nixos"]);
    expect(argv({ rebuild_args: ["--show-trace"] })).toContain("--show-trace");
  });

  it("sends compilation to build_host before rebuild_args, and activates on target_host", () => {
    expect(argv({ build_host: "root@builder", target_host: "root@orbit", rebuild_args: ["--show-trace"] }).slice(-5))
      .toEqual(["--build-host", "root@builder", "--target-host", "root@orbit", "--show-trace"]);
    expect(argv()).not.toContain("--build-host");
    expect(argv()).not.toContain("--target-host");
  });

  it("with build_progress, has nixos-rebuild print nix's structured log wherever it builds, without its own debug lines", () => {
    expect(argv({ build_progress: true, build_host: "root@builder", rebuild_args: ["--show-trace"] }).slice(-5))
      .toEqual(["--build-host", "root@builder", "--log-format", "internal-json", "--show-trace"]);
    expect(argv({ build_progress: true })).not.toContain("-v");
  });

  it("runs the wrapper outside sudo", () => {
    expect(argv({ switch_wrapper: ["systemd-inhibit", "--what=shutdown"] }))
      .toEqual(["systemd-inhibit", "--what=shutdown", "sudo", "-n", "nixos-rebuild", "switch", "--flake", "/etc/nixos"]);
  });

  it("runs post_switch as root under sudo, or as is without require_sudo", () => {
    expect(post_switch_argv(settings({ post_switch: "systemctl restart display-manager" })))
      .toEqual(["sudo", "-n", "/bin/sh", "-c", "systemctl restart display-manager"]);
    expect(post_switch_argv(settings({ require_sudo: false, post_switch: "true" }))).toEqual(["/bin/sh", "-c", "true"]);
    expect(post_switch_argv(settings())).toBeNull();
  });
});

describe("the switch from the cache", () => {
  const from_cache = { cache_url: "https://cache.example/fleet" };

  // The dry run exits 0 whatever it finds, as nix does, so only its output can fail the check.
  const holds = (plan: string, cache_has_top = true) => {
    const { context } = fake_context((argv) => (argv.includes("--store") ? { exit_code: cache_has_top ? 0 : 1 } : { stderr: plan }));
    return cache_holds(context, cache_holds_operation(settings(from_cache), current_closure));
  };

  it("holds a closure the host can fetch, taking from upstream what the cache left out", async () => {
    expect(await holds("these 1240 paths will be fetched (1.6 GiB download, 4.7 GiB unpacked):")).toBe(0);
    expect(await holds("")).toBe(0);
  });

  it("does not hold a closure with a path nothing can fetch, telling it from a system the cache lacks", async () => {
    expect(await holds("don't know how to build these paths:\n  /nix/store/00000000000000000000000000000000-bash")).toBe(unfetchable_exit_code);
    expect(await holds("these 2 derivations will be built:")).toBe(unfetchable_exit_code);
    expect(await holds("", false)).toBe(1);
  });

  it("fetches the closure, sets the system profile and activates it", () => {
    expect(cache_switch_steps(settings(from_cache), current_closure, "switch")).toEqual([
      { argv: [...nix, "build", "--no-link", "--log-format", "internal-json", "-v", current_closure] },
      { argv: [...nix, "path-info", "--recursive", current_closure], quiet: true },
      { argv: ["sudo", "-n", "nix-env", "-p", "/nix/var/nix/profiles/system", "--set", current_closure] },
      { argv: ["sudo", "-n", `${current_closure}/bin/switch-to-configuration`, "switch"] },
    ]);
    expect(cache_switch_steps(settings({ ...from_cache, build_progress: false }), current_closure, "switch")[0]).toEqual({ argv: [...nix, "build", "--no-link", current_closure] });
  });

  it("sets the system profile only in the modes that make a boot entry", () => {
    const activate = (mode: "boot" | "test" | "dry-activate") => cache_switch_steps(settings(from_cache), current_closure, mode).map((step) => step.argv.join(" "));

    expect(activate("boot").some((line) => line.includes("nix-env"))).toBe(true);
    expect(activate("boot").at(-1)).toBe(`sudo -n ${current_closure}/bin/switch-to-configuration boot`);
    expect(activate("test").some((line) => line.includes("nix-env"))).toBe(false);
    expect(activate("test").at(-1)).toBe(`sudo -n ${current_closure}/bin/switch-to-configuration test`);
    expect(activate("dry-activate").some((line) => line.includes("nix-env"))).toBe(false);
  });

  it("runs every step inside the wrapper", () => {
    const steps = cache_switch_steps(settings({ ...from_cache, switch_wrapper: ["systemd-inhibit", "--what=shutdown"] }), current_closure, "switch");

    expect(steps.every((step) => step.argv[0] === "systemd-inhibit" && step.argv[1] === "--what=shutdown")).toBe(true);
  });

  it("refuses anything but a store path", () => {
    expect(() => cache_switch_steps(settings(from_cache), "/nix/store/x; rm -rf /", "switch")).toThrow("not a store path");
    expect(() => cache_holds_operation(settings(from_cache), "/nix/store/x; rm -rf /")).toThrow("not a store path");
  });

});

// ── Build ────────────────────────────────────────────────────────────────────

describe("the build", () => {
  const run_build = async (operation: BuildOperation, answer: (argv: string[]) => Partial<ProgramResult> = () => ({})) => {
    const fake = fake_context(answer);
    const status = await build(fake.context, operation);
    return { status, ran: fake.ran, output: fake.output() };
  };

  it("realises this host's closure without activating it, going on past failures", async () => {
    const { ran } = await run_build(build_operation(settings({ flake: "github:owner/config", configuration: "ridge" }), "ridge"));

    expect(ran[0]).toContain("--no-link");
    expect(ran[0]).toContain("--keep-going");
    expect(ran[0]).toContain("--refresh");
    expect(ran[0]?.at(-1)).toBe('github:owner/config#nixosConfigurations."ridge".config.system.build.toplevel');
  });

  it("takes its arguments from build_args", () => {
    const operation = build_operation(settings({ build_args: ["--max-jobs", "2"], build_progress: false }), "host");

    expect(operation.args).toEqual(["--max-jobs", "2"]);
  });

  it("keeps one replaceable root per deployment under build_root_dir", () => {
    expect(build_operation(settings({ build_root_dir: "/var/lib/agent/build roots/" }), "host").root_link).toBe("/var/lib/agent/build roots/orbit-deploy");
    expect(build_operation(settings(), "host").root_link).toBeNull();
  });

  it.each([
    { local: false, cached: true, builds: false },
    { local: true, cached: true, builds: true },
    { local: false, cached: false, builds: true },
  ])("skips a build the cache already holds (local $local, cached $cached)", async ({ local, cached, builds }) => {
    const { status, output } = await run_build(build_operation(settings({ cache_url: "https://cache.example/fleet" }), "host"), (argv) => {
      if (argv.includes("--derivation") || argv.includes("--binding")) return evaluates()(argv);
      if (argv.includes("--store")) return { exit_code: cached ? 0 : 1 };
      if (argv.includes("path-info")) return { exit_code: local ? 0 : 1 };
      return { stdout: "built\n" };
    });

    expect(status).toBe(0);
    expect(output.includes("built\n")).toBe(builds);
    expect(output.includes(`${current_closure} is already in the cache; not building it`)).toBe(!builds);
  });

  it("takes the evaluated system rather than evaluating the flake to ask the cache for it", async () => {
    const evaluated = { target: current_closure, drv: null };
    const { ran, output } = await run_build(build_operation(settings({ cache_url: "https://cache.example/fleet" }), "host", evaluated), (argv) => (
      argv.includes("--store") ? {} : argv.includes("path-info") ? { exit_code: 1 } : {}
    ));

    expect(ran.some((argv) => argv.includes("--derivation") || argv.includes("eval"))).toBe(false);
    expect(output).toContain(`${current_closure} is already in the cache; not building it`);
  });

  it("builds the derivation the evaluation named when the host holds it, and the flake when it does not", async () => {
    const operation = build_operation(settings({ build_progress: false }), "host", { target: current_closure, drv: current_drv });
    expect(operation).toMatchObject({ target: current_closure, drv: current_drv });

    const held = await run_build(operation);
    expect(held.ran.at(-1)!.slice(0, nix.length + 1)).toEqual([...nix, "build"]);
    expect(held.ran.at(-1)!.at(-1)).toBe(`${current_drv}^*`);
    expect(held.ran.at(-1)!.some((word) => word.includes("#nixosConfigurations"))).toBe(false);
    expect(held.output).toContain(`Building ${current_drv}, the derivation the evaluation named, without evaluating the flake again`);

    const collected = await run_build(operation, (argv) => (argv.includes("path-info") ? { exit_code: 1 } : {}));
    expect(collected.ran.at(-1)!.at(-1)).toBe('/etc/nixos#nixosConfigurations."host".config.system.build.toplevel');
  });

  it("pushes the built store path inline when push_command is set, skipping push on build failure", async () => {
    const operation = build_operation(settings({ build_progress: false }), "host", null, "attic push fleet");
    const ok = await run_build(operation, (argv) => (argv.includes("build") ? { stdout: `${current_closure}\n` } : {}));
    expect(ok.status).toBe(0);
    expect(ok.ran).toContainEqual(["/bin/sh", "-c", 'attic push fleet "$1"', "x-nix-push", current_closure]);

    const push_failed = await run_build(operation, (argv) => (argv[0] === "/bin/sh" ? { exit_code: 2 } : argv.includes("build") ? { stdout: `${current_closure}\n` } : {}));
    expect(push_failed.status).toBe(2);

    const build_failed = await run_build(operation, (argv) => (argv.includes("build") ? { exit_code: 1 } : {}));
    expect(build_failed.status).toBe(1);
    expect(build_failed.ran.some((argv) => argv[0] === "/bin/sh")).toBe(false);
  });
});

// ── Update ───────────────────────────────────────────────────────────────────

describe("the update", () => {
  const github = { url: "github:owner/config", push_ssh_key: "/run/secrets/deploy_key" };

  const attributes = ['nixosConfigurations."orbit".config.system.build.toplevel'];

  it("updates a local flake in place, unchecked when nothing names it or checks are off", () => {
    const in_place = { kind: "programs", steps: [{ argv: ["sudo", "-n", ...nix, "flake", "update", "--flake", "/etc/nixos", "--refresh"] }] };

    expect(update_operation(flake())).toMatchObject({ kind: "timed", seconds: 2 * 3600 });
    expect(update_operation(flake()).operation).toEqual(in_place);
    expect(update_operation(flake({ check_update: "none" }), attributes).operation).toEqual(in_place);
  });

  it("checks a local flake's new lock before writing it, evaluating by default and building itself with check_update build", () => {
    expect(update_operation(flake(), attributes).operation).toEqual({
      kind: "local_update", nix, path: "/etc/nixos", sudo: true, keep_nix_config: false, check: { attributes, build: false },
    });
    // A local checkout has no commit the deployments' hosts could fetch, so its update builds what it checks itself.
    expect(update_operation(flake({ check_update: "build" }), attributes, [], null, true).operation).toMatchObject({ kind: "local_update", check: { attributes, build: true } });
    expect(builds_candidate(flake({ check_update: "build" }))).toBe(false);
    expect(flake().check_update).toBe("evaluate");
    expect(() => flake({ check_update: "sometimes" })).toThrow(ConfigError);
  });

  it("writes a local lock only once every attribute evaluates against it", async () => {
    const checkout = mkdtempSync(join(tmpdir(), "x-nix-checkout-"));
    writeFileSync(join(checkout, "flake.lock"), "old");
    const operation = update_operation(flake({ url: checkout, require_sudo: false, check_update: "evaluate" }), [...attributes, "packages.x86_64-linux.tool"]).operation as LocalUpdateOperation;
    // nix writes the new lock where it is told to.
    const lock_of = (argv: string[]) => (argv.includes("--output-lock-file") ? void writeFileSync(defined(argv[argv.indexOf("--output-lock-file") + 1]), "new") : undefined);
    const failing = fake_context((argv) => (lock_of(argv), argv.includes("eval") && argv.at(-1)!.includes("tool") ? { exit_code: 1 } : {}));

    expect(await local_update(failing.context, operation)).toBe(1);
    expect(failing.ran.filter((argv) => argv.includes("eval"))).toHaveLength(2);
    expect(failing.ran.some((argv) => argv[0] === "cp")).toBe(false);
    expect(failing.output()).toContain("The new lock breaks packages.x86_64-linux.tool");

    const passing = fake_context((argv) => lock_of(argv) ?? {});
    expect(await local_update(passing.context, operation)).toBe(0);
    const [update = [], check] = passing.ran;
    const new_lock = update[update.indexOf("--output-lock-file") + 1];
    expect(check).toEqual([...nix, "eval", "--raw", "--no-write-lock-file", "--reference-lock-file", new_lock, `${checkout}#${attributes[0]}.drvPath`]);
    expect(passing.ran.at(-1)).toEqual(["cp", "--remove-destination", "-T", new_lock, `${checkout}/flake.lock`]);
    rmSync(checkout, { recursive: true });
  });

  it("updates only the inputs named, leaving out anything that could read as an option, on the agent too", async () => {
    const named = update_operation(flake(), [], ["nixpkgs", "--override-input", "apps"]).operation;
    expect(named).toEqual({ kind: "programs", steps: [{ argv: ["sudo", "-n", ...nix, "flake", "update", "nixpkgs", "apps", "--flake", "/etc/nixos", "--refresh"] }] });
    expect((update_operation(flake(), attributes, ["nixpkgs"]).operation as LocalUpdateOperation).inputs).toEqual(["nixpkgs"]);
    expect("inputs" in update_operation(flake(), attributes).operation).toBe(false);

    const operation = { ...(update_operation(flake(github), attributes, ["apps"]).operation as GithubUpdateOperation), inputs: ["apps", "--override-input"] };
    const { context, ran } = fake_context(() => ({}));
    await github_update(context, operation);
    expect(ran.find((argv) => argv.includes("update"))).toEqual([...nix, "flake", "update", "apps", "--refresh", "--flake", expect.stringContaining("repo")]);

    const local = { ...(update_operation(flake({ require_sudo: false }), attributes, ["nixpkgs"]).operation as LocalUpdateOperation) };
    const checked = fake_context(() => ({}));
    await local_update(checked.context, local);
    expect(checked.ran[0]!.slice(nix.length, nix.length + 3)).toEqual(["flake", "update", "nixpkgs"]);
  });

  it("pins inputs at a commit with --override-input, through local_update for an unchecked local checkout, on the agent too", async () => {
    const rev = "a".repeat(40);
    const pins = { nixpkgs: `github:NixOS/nixpkgs/${rev}` };
    expect(update_operation(flake(), [], ["nixpkgs"], null, false, pins).operation).toEqual({
      kind: "local_update", nix, path: "/etc/nixos", sudo: true, keep_nix_config: false, check: { attributes: [], build: false }, inputs: ["nixpkgs"], pins,
    });
    expect(update_operation(flake(), attributes, [], null, false, pins).operation).toMatchObject({ kind: "local_update", check: { attributes }, pins });
    expect("pins" in update_operation(flake(), attributes).operation).toBe(false);

    const operation = update_operation(flake(github), attributes, ["nixpkgs"], null, false, pins).operation as GithubUpdateOperation;
    expect(operation.pins).toEqual(pins);
    const { context, ran } = fake_context(() => ({}));
    await github_update(context, operation);
    expect(ran.find((argv) => argv.includes("update"))).toEqual([...nix, "flake", "update", "nixpkgs", "--override-input", "nixpkgs", pins.nixpkgs, "--refresh", "--flake", expect.stringContaining("repo")]);

    const local = update_operation(flake({ require_sudo: false }), [], [], null, false, pins).operation as LocalUpdateOperation;
    const checked = fake_context(() => ({}));
    await local_update(checked.context, local);
    expect(checked.ran[0]!.slice(nix.length, nix.length + 5)).toEqual(["flake", "update", "--override-input", "nixpkgs", pins.nixpkgs]);
  });

  it("pins an input whose flake sits in a directory at that directory, as the lock's original names it", () => {
    const rev = "d".repeat(40);
    const node = (original: Record<string, unknown>) => ({ locked: { ...original, rev: "0".repeat(40), lastModified: 1 }, original });
    const metadata = parse_metadata(JSON.stringify({ locks: { root: "root", nodes: {
      root: { inputs: { app: "app", home: "home", nixpkgs: "nixpkgs" } },
      app: node({ type: "github", owner: "me", repo: "app", dir: "nix" }),
      home: node({ type: "git", url: "https://git.example.org/me/home.git", dir: "nix" }),
      nixpkgs: node({ type: "github", owner: "NixOS", repo: "nixpkgs" }),
    } } }))!;
    const pins = Object.fromEntries(metadata.inputs.map((input) => [input.name, pin_reference(input, rev)]));
    expect(pins).toEqual({ app: `github:me/app/${rev}?dir=nix`, home: `git+https://git.example.org/me/home.git?rev=${rev}&dir=nix`, nixpkgs: `github:NixOS/nixpkgs/${rev}` });
    expect(pin_args(pins)).toHaveLength(9);
    // A root flake's remote says so with a null directory, so a fresh reading is never taken for one saved before X-Nix kept it.
    expect(metadata.inputs.find((input) => input.name === "nixpkgs")!.remote).toStrictEqual({ url: "https://github.com/NixOS/nixpkgs", ref: null, dir: null });
  });

  it("passes only pins naming an input and fixing it at a commit", () => {
    const rev = "b".repeat(40);
    expect(pin_args({
      nixpkgs: `github:NixOS/nixpkgs/${rev}`, home: `git+https://git.example.org/me/home.git?ref=main&rev=${rev}`, apps: `gitlab:me/apps/${rev}?host=git.example.org`,
      "--impure": `github:a/b/${rev}`, branch: "github:NixOS/nixpkgs/nixos-26.05", option: "--override-flake", path: "path:/tmp/x", short: "github:a/b/abc",
    })).toEqual([
      "--override-input", "nixpkgs", `github:NixOS/nixpkgs/${rev}`, "--override-input", "home", `git+https://git.example.org/me/home.git?ref=main&rev=${rev}`,
      "--override-input", "apps", `gitlab:me/apps/${rev}?host=git.example.org`,
    ]);
    expect(pin_args({ app: `github:me/app/${rev}?dir=nix`, apps: `gitlab:me/apps/${rev}?dir=nix/flake&host=git.example.org`, home: `git+https://git.example.org/me/home.git?rev=${rev}&dir=nix` })).toEqual([
      "--override-input", "app", `github:me/app/${rev}?dir=nix`, "--override-input", "apps", `gitlab:me/apps/${rev}?dir=nix/flake&host=git.example.org`,
      "--override-input", "home", `git+https://git.example.org/me/home.git?rev=${rev}&dir=nix`,
    ]);
    expect(pin_args({ app: `github:me/app/${rev}?dir=../x y`, other: `github:me/app/${rev}?dir=nix&submodules=1` })).toEqual([]);
    expect(pin_args(null)).toEqual([]);
    expect(pin_args(["nixpkgs"])).toEqual([]);
  });

  it("names a locked input at a commit as a reference of its own kind", () => {
    const rev = "c".repeat(40);
    const input = { name: "x", follows: null, revision: "0".repeat(40), last_modified_epoch: null };
    expect(pin_reference({ ...input, source: "github:NixOS/nixpkgs", remote: { url: "https://github.com/NixOS/nixpkgs", ref: "nixos-26.05", dir: null } }, rev)).toBe(`github:NixOS/nixpkgs/${rev}`);
    expect(pin_reference({ ...input, source: "gitlab:me/apps", remote: { url: "https://git.example.org/me/apps.git", ref: null, dir: null } }, rev)).toBe(`gitlab:me/apps/${rev}?host=git.example.org`);
    expect(pin_reference({ ...input, source: "https://git.example.org/me/home.git", remote: { url: "https://git.example.org/me/home.git", ref: "refs/heads/main", dir: null } }, rev))
      .toBe(`git+https://git.example.org/me/home.git?ref=refs%2Fheads%2Fmain&rev=${rev}`);
    expect(pin_reference({ ...input, source: "github:me/app", remote: { url: "https://github.com/me/app", ref: null, dir: "nix" } }, rev)).toBe(`github:me/app/${rev}?dir=nix`);
    expect(pin_reference({ ...input, source: "gitlab:me/apps", remote: { url: "https://git.example.org/me/apps.git", ref: null, dir: "nix/flake" } }, rev))
      .toBe(`gitlab:me/apps/${rev}?dir=nix/flake&host=git.example.org`);
    expect(pin_reference({ ...input, source: "https://git.example.org/me/home.git", remote: { url: "https://git.example.org/me/home.git", ref: null, dir: "nix" } }, rev))
      .toBe(`git+https://git.example.org/me/home.git?rev=${rev}&dir=nix`);
    expect(pin_reference({ ...input, source: "github:me/app", remote: { url: "https://github.com/me/app", ref: null, dir: "a b&host=evil" } }, rev)).toBeNull();
    expect(pin_reference({ ...input, source: "path:/x", remote: null }, rev)).toBeNull();
    expect(pin_reference({ ...input, source: "github:NixOS/nixpkgs", remote: { url: "https://github.com/NixOS/nixpkgs", ref: null, dir: null } }, "main")).toBeNull();
    // A remote saved before X-Nix kept the flake's directory cannot say whether it sits at the root, so it gets no pin.
    expect(pin_reference({ ...input, source: "github:me/app", remote: { url: "https://github.com/me/app", ref: null } }, rev)).toBeNull();
    expect(pin_reference({ ...input, source: "https://git.example.org/me/home.git", remote: { url: "https://git.example.org/me/home.git", ref: null } }, rev)).toBeNull();
  });

  it("does not push a github: flake's lock that fails its check", async () => {
    const operation = update_operation(flake({ ...github, check_update: "build" }), attributes).operation as GithubUpdateOperation;
    const { context, ran, output } = fake_context((argv) => (argv.includes("diff") ? { exit_code: 1 } : argv.includes("build") ? { exit_code: 1 } : {}));

    expect(await github_update(context, operation)).toBe(1);
    expect(ran.some((argv) => argv.includes("commit") || argv.includes("push"))).toBe(false);
    expect(output()).toContain("The new lock was not pushed");
  });

  it("updates a github: flake unprivileged, pushing over SSH with pinned host keys", async () => {
    const operation = update_operation(flake(github)).operation as GithubUpdateOperation;
    const environments: (string | undefined)[] = [];
    const { context, ran } = fake_context();
    const program = context.program;
    context.program = (inner_context, argv, options) => {
      environments.push(options?.env?.GIT_SSH_COMMAND);
      return program(inner_context, argv, options);
    };

    await github_update(context, operation);

    expect(operation.kind).toBe("github_update");
    expect(ran.some((argv) => argv.includes("sudo"))).toBe(false);
    expect(ran[0]).toContain("git@github.com:owner/config.git");
    expect(environments[0]).toContain("-i /run/secrets/deploy_key");
    expect(environments[0]).toContain("StrictHostKeyChecking=yes");
  });

  it("clones the flake's branch and commits as the configured author", async () => {
    const operation = update_operation(flake({ ...github, url: "github:owner/config/dev", commit_author: "Bot <bot@example.com>", commit_message: "build: bump inputs" })).operation;
    const { context, ran } = fake_context((argv) => (argv.includes("update")
      ? { stderr: "• Updated input 'nixpkgs':\n" }
      : argv.includes("diff") ? { exit_code: 1 } : {}));

    expect(await github_update(context, operation as GithubUpdateOperation)).toBe(0);
    expect(ran[0]).toEqual(expect.arrayContaining(["--branch", "dev"]));
    const commit = ran.find((argv) => argv.includes("commit"))!;
    expect(commit).toEqual(expect.arrayContaining(["user.name=Bot", "user.email=bot@example.com"]));
    expect(commit[commit.indexOf("-m") + 1]).toBe("build: bump inputs\n\n- nixpkgs");
    expect(commit).not.toContain("commit.gpgsign=true");
    expect(ran.some((argv) => argv.includes("push"))).toBe(true);
  });

  it("signs a github: flake's update commit with commit_signing_key, so pull mode with allowed signers can deploy it", async () => {
    const operation = update_operation(flake({ ...github, commit_signing_key: "/var/lib/x-nix/signing_key" })).operation as GithubUpdateOperation;
    const { context, ran } = fake_context((argv) => (argv.includes("diff") ? { exit_code: 1 } : {}));

    expect(operation.signing_key).toBe("/var/lib/x-nix/signing_key");
    expect(await github_update(context, operation)).toBe(0);
    const commit = ran.find((argv) => argv.includes("commit"))!;
    expect(commit).toEqual(expect.arrayContaining(["gpg.format=ssh", "user.signingkey=/var/lib/x-nix/signing_key", "commit.gpgsign=true"]));
    expect(commit.indexOf("commit.gpgsign=true")).toBeLessThan(commit.indexOf("commit"));
  });

  it("puts the update on the branch's new tip when the branch moved during the check but kept its lock", async () => {
    const operation = update_operation(flake({ ...github, commit_signing_key: "/var/lib/x-nix/signing_key" })).operation as GithubUpdateOperation;
    let pushes = 0;
    const { context, ran, output } = fake_context((argv) => {
      if (argv.includes("diff")) return { exit_code: 1 };
      if (argv.includes("push")) return { exit_code: ++pushes === 1 ? 1 : 0 };
      if (argv.includes("--abbrev-ref")) return { stdout: "main\n" };
      if (argv.some((word) => word.endsWith(":flake.lock"))) return { stdout: "aaa\naaa\n" };
      if (argv.includes("rev-parse")) return { stdout: "c0ffee\n" };
      return {};
    });

    expect(await github_update(context, operation)).toBe(0);
    expect(pushes).toBe(2);
    expect(ran).toContainEqual(expect.arrayContaining(["fetch", "--depth", "1", "origin", "main"]));
    expect(ran).toContainEqual(expect.arrayContaining(["reset", "--quiet", "--hard", "FETCH_HEAD"]));
    expect(ran).toContainEqual(expect.arrayContaining(["checkout", "c0ffee", "--", "flake.lock"]));
    const commits = ran.filter((argv) => argv.includes("commit"));
    expect(commits).toHaveLength(2);
    expect(commits[1]).toEqual(expect.arrayContaining(["commit.gpgsign=true"]));
    expect(output()).toContain("main moved during the update");
  });

  it("updates and checks the branch's new tip again when the branch changed its own lock during the check", async () => {
    const operation = update_operation(flake(github)).operation as GithubUpdateOperation;
    let pushes = 0;
    const { context, ran, output } = fake_context((argv) => {
      if (argv.includes("diff")) return { exit_code: 1 };
      if (argv.includes("push")) return { exit_code: ++pushes === 1 ? 1 : 0 };
      if (argv.includes("--abbrev-ref")) return { stdout: "main\n" };
      if (argv.some((word) => word.endsWith(":flake.lock"))) return { stdout: "aaa\nbbb\n" };
      if (argv.includes("update")) return { stderr: "• Updated input 'nixpkgs':\n" };
      return {};
    });

    expect(await github_update(context, operation)).toBe(0);
    expect(pushes).toBe(2);
    expect(ran).toContainEqual(expect.arrayContaining(["reset", "--quiet", "--hard", "FETCH_HEAD"]));
    expect(ran.filter((argv) => argv.includes("flake") && argv.includes("update"))).toHaveLength(2);
    expect(ran.filter((argv) => argv.includes("commit"))).toHaveLength(2);
    expect(ran.some((argv) => argv.includes("checkout"))).toBe(false);
    expect(output()).toContain("changed its lock during the update; updating its new tip again");
  });

  it("stops without pushing when the branch's new tip already has every input current", async () => {
    const operation = update_operation(flake(github)).operation as GithubUpdateOperation;
    let diffs = 0;
    const { context, ran } = fake_context((argv) => {
      if (argv.includes("diff")) return { exit_code: ++diffs === 1 ? 1 : 0 };
      if (argv.includes("push")) return { exit_code: 1 };
      if (argv.some((word) => word.endsWith(":flake.lock"))) return { stdout: "aaa\nbbb\n" };
      return {};
    });

    expect(await github_update(context, operation)).toBe(0);
    expect(ran.filter((argv) => argv.includes("push"))).toHaveLength(1);
  });

  it("gives up after three refused pushes", async () => {
    const operation = update_operation(flake(github)).operation as GithubUpdateOperation;
    const { context, ran } = fake_context((argv) => {
      if (argv.includes("diff") || argv.includes("push")) return { exit_code: 1 };
      if (argv.some((word) => word.endsWith(":flake.lock"))) return { stdout: "aaa\naaa\n" };
      return {};
    });

    expect(await github_update(context, operation)).toBe(1);
    expect(ran.filter((argv) => argv.includes("push"))).toHaveLength(3);
  });

  describe("landed as a pull request", () => {
    const folder = mkdtempSync(join(tmpdir(), "x-nix-tokens-"));
    const token_file = join(folder, "nix-access-tokens.conf");
    writeFileSync(token_file, "# tokens\nextra-access-tokens = gitlab.com=not-this-one github.com=test-token\n");
    const as_pull_request = { ...github, land_update: "pull_request", access_tokens_file: token_file };

    // A fetch answering GitHub's list of open pull requests and each change with what the test says, keeping every request.
    function fake_github(open: unknown[], change: { status: number; body: unknown } = { status: 201, body: { html_url: "https://github.com/owner/config/pull/8" } }) {
      const requests: { url: string; method: string; headers: Record<string, string>; body: unknown }[] = [];
      const fetcher = (async (url: string, init: RequestInit) => {
        requests.push({ url, method: init.method!, headers: init.headers as Record<string, string>, body: init.body === undefined ? undefined : JSON.parse(String(init.body)) });
        const answer = init.method === "GET" ? { status: 200, body: open } : change;
        return new Response(JSON.stringify(answer.body), { status: answer.status });
      }) as typeof fetch;
      return { fetcher, requests };
    }

    const changed_lock = (argv: string[]) => {
      if (argv.includes("rev-parse")) return { stdout: "main\n" };
      if (argv.includes("update")) return { stderr: "• Updated input 'nixpkgs':\n" };
      return argv.includes("diff") ? { exit_code: 1 } : {};
    };

    it("is asked for per flake, which needs a github: flake and an access_tokens_file", () => {
      const operation = inner_config(update_operation(flake(as_pull_request)).operation) as GithubUpdateOperation;

      expect(operation.pull_request).toEqual({ repository: "owner/config", head: "x-nix/flake-update", token_file, app: null, merge: null });
      expect((inner_config(update_operation(flake({ ...github, access_tokens_file: token_file })).operation) as GithubUpdateOperation).pull_request).toBeNull();
      // The server's GitHub App may open it, so a github: flake alone is enough.
      expect(flake({ ...github, land_update: "pull_request" }).land_update).toBe("pull_request");
      expect(() => flake({ land_update: "pull_request", access_tokens_file: token_file })).toThrow(/github: flake/);
      expect(() => flake({ ...github, land_update: "sometimes" })).toThrow(ConfigError);
    });

    it("pushes the commit to its own branch and opens a pull request to the flake's branch", async () => {
      const operation = inner_config(update_operation(flake(as_pull_request)).operation) as GithubUpdateOperation;
      const { context, ran, output } = fake_context(changed_lock);
      const github_api = fake_github([]);

      expect(await github_update(context, operation, github_api.fetcher)).toBe(0);

      expect(ran.filter((argv) => argv.includes("push"))).toEqual([["git", "-C", expect.any(String), "push", "--force", "origin", "HEAD:refs/heads/x-nix/flake-update"]]);
      const [listed, opened] = github_api.requests;
      expect(listed?.url).toBe("https://api.github.com/repos/owner/config/pulls?state=open&head=owner%3Ax-nix%2Fflake-update&base=main");
      expect(listed?.headers.authorization).toBe("Bearer test-token");
      expect(opened).toMatchObject({ method: "POST", body: { title: "chore(flake): update inputs", body: "- nixpkgs", head: "x-nix/flake-update", base: "main" } });
      expect(output().trim().split("\n").at(-1)).toBe("Opened pull request https://github.com/owner/config/pull/8");
      expect(output()).not.toContain("test-token");
    });

    it("brings the pull request already open up to date instead of opening another", async () => {
      const operation = inner_config(update_operation(flake(as_pull_request)).operation) as GithubUpdateOperation;
      const { context, output } = fake_context(changed_lock);
      const github_api = fake_github([{ number: 7, html_url: "https://github.com/owner/config/pull/7" }], { status: 200, body: {} });

      expect(await github_update(context, operation, github_api.fetcher)).toBe(0);

      expect(github_api.requests.map((request) => `${request.method} ${request.url.replace(/\?.*/, "")}`)).toEqual([
        "GET https://api.github.com/repos/owner/config/pulls", "PATCH https://api.github.com/repos/owner/config/pulls/7",
      ]);
      expect(output()).toContain("Updated pull request https://github.com/owner/config/pull/7");
    });

    it("fails with GitHub's answer when it refuses, and before pushing when the file holds no github.com token", async () => {
      const operation = inner_config(update_operation(flake(as_pull_request)).operation) as GithubUpdateOperation;
      const refused = fake_context(changed_lock);
      expect(await github_update(refused.context, operation, fake_github([], { status: 403, body: { message: "Resource not accessible" } }).fetcher)).toBe(1);
      expect(refused.output()).toContain('GitHub refused to open the pull request: 403 {"message":"Resource not accessible"}');

      const empty = join(folder, "empty.conf");
      writeFileSync(empty, "access-tokens = gitlab.com=not-this-one\n");
      const tokenless = fake_context(changed_lock);
      expect(await github_update(tokenless.context, { ...operation, pull_request: { ...operation.pull_request!, token_file: empty } }, fake_github([]).fetcher)).toBe(1);
      expect(tokenless.ran.some((argv) => argv.includes("push"))).toBe(false);
      expect(tokenless.output()).toContain(`${empty} holds no github.com access token`);
    });
  });

  describe("landed as a pull request that merges itself", () => {
    const folder = mkdtempSync(join(tmpdir(), "x-nix-merge-"));
    const token_file = join(folder, "nix-access-tokens.conf");
    writeFileSync(token_file, "access-tokens = github.com=test-token\n");
    const as_merging = { ...github, land_update: "pull_request", access_tokens_file: token_file, merge_pull_request: "squash" };

    // A fetch answering GitHub as the test says for GraphQL, with no pull request open, keeping every request.
    function fake_github(graphql: unknown, merge: { status: number; body: unknown } = { status: 200, body: { merged: true } }) {
      const requests: { url: string; method: string; body: unknown }[] = [];
      const fetcher = (async (url: string, init: RequestInit) => {
        requests.push({ url, method: init.method!, body: init.body === undefined ? undefined : JSON.parse(String(init.body)) });
        const answer = url.endsWith("/graphql") ? { status: 200, body: graphql }
          : url.endsWith("/merge") ? merge
          : init.method === "GET" ? { status: 200, body: [] }
          : { status: 201, body: { number: 8, node_id: "PR_node8", html_url: "https://github.com/owner/config/pull/8" } };
        return new Response(JSON.stringify(answer.body), { status: answer.status });
      }) as typeof fetch;
      return { fetcher, requests };
    }

    const changed_lock = (argv: string[]) => {
      if (argv.includes("rev-parse")) return { stdout: "main\n" };
      if (argv.includes("update")) return { stderr: "• Updated input 'nixpkgs':\n" };
      return argv.includes("diff") ? { exit_code: 1 } : {};
    };

    it("takes merge, squash or rebase, and only with land_update pull_request", () => {
      const operation = inner_config(update_operation(flake(as_merging)).operation) as GithubUpdateOperation;

      expect(operation.pull_request?.merge).toBe("squash");
      expect((inner_config(update_operation(flake({ ...as_merging, merge_pull_request: undefined })).operation) as GithubUpdateOperation).pull_request?.merge).toBeNull();
      expect(() => flake({ ...as_merging, merge_pull_request: "fast-forward" })).toThrow(/merge, squash, rebase/);
      expect(() => flake({ ...github, merge_pull_request: "squash" })).toThrow(/land_update/);
    });

    it("sets the pull request to squash once its required checks pass", async () => {
      const operation = inner_config(update_operation(flake(as_merging)).operation) as GithubUpdateOperation;
      const { context, output } = fake_context(changed_lock);
      const github_api = fake_github({ data: { enablePullRequestAutoMerge: { clientMutationId: null } } });

      expect(await github_update(context, operation, github_api.fetcher)).toBe(0);

      const enabled = github_api.requests.at(-1);
      expect(enabled?.url).toBe("https://api.github.com/graphql");
      expect(enabled?.body).toMatchObject({ variables: { id: "PR_node8", method: "SQUASH" } });
      expect(output()).toContain("Pull request #8 will squash once its required checks pass");
    });

    it("merges at once when no required check is left to wait for", async () => {
      const operation = inner_config(update_operation(flake(as_merging)).operation) as GithubUpdateOperation;
      const { context, output } = fake_context(changed_lock);
      const github_api = fake_github({ errors: [{ message: "Pull request Pull request is in clean status" }] });

      expect(await github_update(context, operation, github_api.fetcher)).toBe(0);

      expect(github_api.requests.at(-1)).toMatchObject({ url: "https://api.github.com/repos/owner/config/pulls/8/merge", method: "PUT", body: { merge_method: "squash" } });
      expect(output()).toContain("Merged pull request #8 (squash)");
    });

    it("fails with GitHub's answer when it refuses auto-merge for another reason", async () => {
      const operation = inner_config(update_operation(flake(as_merging)).operation) as GithubUpdateOperation;
      const { context, output } = fake_context(changed_lock);

      expect(await github_update(context, operation, fake_github({ errors: [{ message: "Resource not accessible by integration" }] }).fetcher)).toBe(1);
      expect(output()).toContain("GitHub refused to set pull request #8 to merge: Resource not accessible by integration");
    });
  });

  describe("left as a candidate for the deployments' Builds", () => {
    const commit = "c".repeat(40);
    const building = { ...github, check_update: "build" };
    const changed_lock = (argv: string[]) => {
      if (argv.includes("--abbrev-ref")) return { stdout: "main\n" };
      if (argv.includes("rev-parse")) return { stdout: `${commit}\n` };
      if (argv.includes("update")) return { stderr: "• Updated input 'nixpkgs':\n" };
      return argv.includes("diff") ? { exit_code: 1 } : {};
    };

    it("is asked for only with check_update build on a github: flake, and keeps the build an older agent does", () => {
      expect(builds_candidate(flake(building))).toBe(true);
      expect(builds_candidate(flake(github))).toBe(false);
      const operation = update_operation(flake(building), attributes, [], null, true).operation as GithubUpdateOperation;
      expect(operation).toMatchObject({ check: { attributes, build: true }, candidate: { branch: update_branch } });
      expect("candidate" in (update_operation(flake(building), attributes).operation as GithubUpdateOperation)).toBe(false);
      // With nothing to check there is nothing to build.
      expect("candidate" in (update_operation(flake(building), [], [], null, true).operation as GithubUpdateOperation)).toBe(false);
    });

    it("evaluates the new lock and pushes the commit to the candidate branch rather than the flake's own", async () => {
      const operation = update_operation(flake(building), attributes, [], null, true).operation as GithubUpdateOperation;
      const { context, ran, output } = fake_context(changed_lock);

      expect(await github_update(context, operation)).toBe(0);
      expect(ran.some((argv) => argv.includes("build"))).toBe(false);
      expect(ran.some((argv) => argv.includes("eval"))).toBe(true);
      expect(ran.filter((argv) => argv.includes("push"))).toEqual([["git", "-C", expect.any(String), "push", "--force", "origin", "HEAD:refs/heads/x-nix/flake-update"]]);
      expect(output().trim().split("\n").at(-1)).toBe(`Candidate ${commit} on x-nix/flake-update`);
    });

    it("fails when the candidate branch refuses the push", async () => {
      const operation = update_operation(flake(building), attributes, [], null, true).operation as GithubUpdateOperation;
      const { context, output } = fake_context((argv) => (argv.includes("push") ? { exit_code: 1 } : changed_lock(argv)));
      expect(await github_update(context, operation)).toBe(1);
      expect(output()).not.toContain("Candidate");
    });

    describe("in a pull request", () => {
      const folder = mkdtempSync(join(tmpdir(), "x-nix-candidate-"));
      const token_file = join(folder, "nix-access-tokens.conf");
      writeFileSync(token_file, "access-tokens = github.com=test-token\n");
      const as_pull_request = { ...building, land_update: "pull_request", access_tokens_file: token_file, merge_pull_request: "squash" };

      function fake_github(open: unknown[], graphql: unknown = { data: {} }) {
        const requests: { url: string; method: string; body: unknown }[] = [];
        const fetcher = (async (url: string, init: RequestInit) => {
          requests.push({ url, method: init.method!, body: init.body === undefined ? undefined : JSON.parse(String(init.body)) });
          const answer = url.endsWith("/graphql") ? graphql : init.method === "GET" ? open : { number: 8, node_id: "PR_node8", html_url: "https://github.com/owner/config/pull/8" };
          return new Response(JSON.stringify(answer), { status: init.method === "POST" && !url.endsWith("/graphql") ? 201 : 200 });
        }) as typeof fetch;
        return { fetcher, requests };
      }

      it("opens the pull request from the candidate but does not set it to merge", async () => {
        const operation = inner_config(update_operation(flake(as_pull_request), attributes, [], null, true).operation) as GithubUpdateOperation;
        const { context, output } = fake_context(changed_lock);
        const github_api = fake_github([]);

        expect(await github_update(context, operation, github_api.fetcher)).toBe(0);
        expect(github_api.requests.some((request) => request.url.endsWith("/graphql"))).toBe(false);
        expect(output()).toContain("Opened pull request https://github.com/owner/config/pull/8");
        expect(output().trim().split("\n").at(-1)).toBe(`Candidate ${commit} on x-nix/flake-update`);
      });

      it("turns off an auto-merge left on the open pull request before pushing the candidate to it", async () => {
        const operation = inner_config(update_operation(flake(as_pull_request), attributes, [], null, true).operation) as GithubUpdateOperation;
        const { context, ran, output } = fake_context(changed_lock);
        const open = [{ number: 7, node_id: "PR_node7", html_url: "https://github.com/owner/config/pull/7", auto_merge: { merge_method: "squash" } }];
        const github_api = fake_github(open, { data: { disablePullRequestAutoMerge: { clientMutationId: null } } });

        expect(await github_update(context, operation, github_api.fetcher)).toBe(0);
        expect(github_api.requests.map((request) => `${request.method} ${request.url.replace(/\?.*/, "")}`)).toEqual([
          "GET https://api.github.com/repos/owner/config/pulls", "POST https://api.github.com/graphql", "PATCH https://api.github.com/repos/owner/config/pulls/7",
        ]);
        expect(github_api.requests[1]?.body).toMatchObject({ variables: { id: "PR_node7" } });
        expect(output()).toContain("Turned off the auto-merge of pull request #7");
        expect(ran.some((argv) => argv.includes("push"))).toBe(true);
      });

      it("pushes nothing when GitHub refuses to turn the auto-merge off", async () => {
        const operation = inner_config(update_operation(flake(as_pull_request), attributes, [], null, true).operation) as GithubUpdateOperation;
        const { context, ran, output } = fake_context(changed_lock);
        const open = [{ number: 7, node_id: "PR_node7", html_url: "https://github.com/owner/config/pull/7", auto_merge: {} }];

        expect(await github_update(context, operation, fake_github(open, { errors: [{ message: "Resource not accessible" }] }).fetcher)).toBe(1);
        expect(ran.some((argv) => argv.includes("push"))).toBe(false);
        expect(output()).toContain("GitHub refused to turn off the auto-merge of pull request #7: Resource not accessible");
      });
    });
  });

  describe("landing a candidate", () => {
    const commit = "c".repeat(40);
    const parent = "p".repeat(40).replace(/p/g, "a");
    const operation = (values: Record<string, unknown> = {}) => land_operation(flake({ ...github, commit_signing_key: "/k/sign", ...values }), commit).operation;

    // Git answering as a branch whose tip is `tip`, with the candidate branch at `held` and the locks the test names.
    function git(held: string, locks: string, pushes: number[] = [0]) {
      let push = 0;
      return fake_context((argv) => {
        if (argv.includes("push") && !argv.includes("--delete")) return { exit_code: pushes[push++] ?? 0 };
        if (argv.includes("--abbrev-ref")) return { stdout: "main\n" };
        if (argv.includes("FETCH_HEAD") && argv.includes("rev-parse")) return { stdout: `${held}\n${parent}\n` };
        if (argv.some((word) => word.endsWith(":flake.lock"))) return { stdout: locks };
        if (argv.includes("--format=%B")) return { stdout: "chore(flake): update inputs\n\n- nixpkgs\n" };
        if (argv.includes("rev-parse")) return { stdout: `${commit}\n` };
        return {};
      });
    }

    it("is a github_land of the candidate on the update branch, reaching GitHub as the update does", () => {
      expect(operation()).toMatchObject({ kind: "github_land", ssh_url: "git@github.com:owner/config.git", ssh_key: "/run/secrets/deploy_key", signing_key: "/k/sign", candidate: { branch: update_branch, commit } });
      const app = land_operation(flake(github), commit, { repository: true, nix: false }).operation;
      expect(app).toMatchObject({ kind: "github_token", operation: { kind: "github_land", ssh_key: null, https_url: "https://github.com/owner/config.git" } });
    });

    it("pushes the candidate onto the branch that has not moved, then deletes the candidate branch", async () => {
      const { context, ran, output } = git(commit, "");
      expect(await github_land(context, operation() as never)).toBe(0);
      expect(ran).toContainEqual(expect.arrayContaining(["fetch", "--quiet", "--depth", "2", "origin", "x-nix/flake-update"]));
      expect(ran).toContainEqual(expect.arrayContaining(["reset", "--quiet", "--hard", commit]));
      expect(ran).toContainEqual(expect.arrayContaining(["push", "origin", "HEAD"]));
      expect(ran).toContainEqual(expect.arrayContaining(["push", "--quiet", "origin", "--delete", "x-nix/flake-update"]));
      expect(output()).toContain("Landed the candidate's lock; deleted x-nix/flake-update");
    });

    it("puts the candidate's lock on the branch's new tip when the branch moved but kept its lock", async () => {
      const { context, ran } = git(commit, "aaa\naaa\n", [1, 0]);
      expect(await github_land(context, operation() as never)).toBe(0);
      expect(ran).toContainEqual(expect.arrayContaining(["checkout", commit, "--", "flake.lock"]));
      const recommit = ran.find((argv) => argv.includes("commit"))!;
      expect(recommit).toEqual(expect.arrayContaining(["commit.gpgsign=true", "-m", "chore(flake): update inputs\n\n- nixpkgs"]));
    });

    it("does not land when the branch changed its lock since, or the candidate branch moved on", async () => {
      const moved = git(commit, "aaa\nbbb\n", [1]);
      expect(await github_land(moved.context, operation() as never)).toBe(1);
      expect(moved.output()).toContain("The branch changed its lock since the update");
      expect(moved.ran.some((argv) => argv.includes("--delete"))).toBe(false);

      const replaced = git("d".repeat(40), "");
      expect(await github_land(replaced.context, operation() as never)).toBe(1);
      expect(replaced.output()).toContain(`x-nix/flake-update holds ${"d".repeat(40)} now rather than the candidate ${commit}`);
      expect(replaced.ran.some((argv) => argv.includes("reset"))).toBe(false);
    });

    it("fails when it cannot reach the repository", async () => {
      const unreachable = fake_context((argv) => (argv.includes("clone") ? { exit_code: 128 } : {}));
      expect(await github_land(unreachable.context, operation() as never)).toBe(128);
      const no_key = fake_context();
      expect(await github_land(no_key.context, { ...(operation() as object), ssh_key: null } as never)).toBe(1);
      const no_token = fake_context();
      expect(await github_land(no_token.context, { ...(operation() as object), ssh_key: null, https_url: "https://github.com/owner/config.git" } as never)).toBe(1);
      expect(no_token.output()).toContain("handed none");
      const unfetched = fake_context((argv) => (argv.includes("fetch") ? { exit_code: 1 } : {}));
      expect(await github_land(unfetched.context, operation() as never)).toBe(1);
    });
  });

  describe("tending the update's pull request", () => {
    const folder = mkdtempSync(join(tmpdir(), "x-nix-tend-"));
    const token_file = join(folder, "nix-access-tokens.conf");
    writeFileSync(token_file, "access-tokens = github.com=test-token\n");
    const operation: TendPullRequestOperation = { kind: "tend_pull_request", pull_request: { repository: "owner/config", head: "x-nix/flake-update", token_file, app: null, merge: "squash" } };

    // An open pull request as GitHub's GraphQL lists it.
    const open_pull = (state: { merge_state?: string; checks?: string | null; auto_merge?: boolean } = {}) => ({
      id: "PR_node9", number: 9, url: "https://github.com/owner/config/pull/9", mergeStateStatus: state.merge_state ?? "BLOCKED", headRefOid: "c".repeat(40),
      autoMergeRequest: state.auto_merge === false ? null : { mergeMethod: "SQUASH" },
      commits: { nodes: [{ commit: { statusCheckRollup: state.checks === null ? null : { state: state.checks ?? "PENDING" } } }] },
    });

    // A fetch answering the open pull request list with the test's, and the rest as GitHub would, keeping every request.
    function fake_github(pulls: unknown[], update_branch: { status: number; body: unknown } = { status: 202, body: {} }) {
      const requests: { url: string; method: string; body: unknown }[] = [];
      const fetcher = (async (url: string, init: RequestInit) => {
        const body = init.body === undefined ? undefined : JSON.parse(String(init.body));
        requests.push({ url, method: init.method!, body });
        const answer = url.endsWith("/graphql") && String(body.query).includes("pullRequests") ? { status: 200, body: { data: { repository: { pullRequests: { nodes: pulls } } } } }
          : url.endsWith("/graphql") ? { status: 200, body: { data: {} } }
          : url.endsWith("/update-branch") ? update_branch
          : { status: 200, body: {} };
        return new Response(JSON.stringify(answer.body), { status: answer.status });
      }) as typeof fetch;
      return { fetcher, requests };
    }

    async function tend(pulls: unknown[], update_branch?: { status: number; body: unknown }) {
      const { context, output } = fake_context(() => ({}));
      const github_api = fake_github(pulls, update_branch);
      const exit_code = await tend_pull_request(context, operation, github_api.fetcher);
      const lines = output().trim().split("\n");
      return { exit_code, tended: JSON.parse(lines.at(-1)!), requests: github_api.requests.map((request) => `${request.method} ${request.url.replace("https://api.github.com", "")}`), bodies: github_api.requests.map((request) => request.body) };
    }

    it("does nothing when no pull request is open", async () => {
      const { exit_code, tended, requests } = await tend([]);
      expect(exit_code).toBe(0);
      expect(tended).toEqual({ action: "none", number: null, url: null, reason: null });
      expect(requests).toEqual(["POST /graphql"]);
    });

    it("says how the pull request it watched ended once none is open: merged, closed without merging, or open again", async () => {
      const ended = async (answer: { status: number; body: unknown }) => {
        const requests: string[] = [];
        const fetcher = (async (url: string, init: RequestInit) => {
          requests.push(`${init.method} ${url.replace("https://api.github.com", "")}`);
          const chosen = url.endsWith("/graphql") ? { status: 200, body: { data: { repository: { pullRequests: { nodes: [] } } } } } : answer;
          return new Response(JSON.stringify(chosen.body), { status: chosen.status });
        }) as typeof fetch;
        const { context, output } = fake_context(() => ({}));
        const exit_code = await tend_pull_request(context, { ...operation, watched: 9 }, fetcher);
        const lines = output().trim().split("\n");
        return { exit_code, requests, output: output(), tended: exit_code === 0 ? JSON.parse(lines.at(-1)!) : null };
      };
      const url = "https://github.com/owner/config/pull/9";

      const merged = await ended({ status: 200, body: { html_url: url, state: "closed", merged: true, merged_at: "2026-12-14T01:00:00Z" } });
      expect(merged.tended).toEqual({ action: "merged", number: 9, url, reason: null });
      expect(merged.requests).toEqual(["POST /graphql", "GET /repos/owner/config/pulls/9"]);
      expect((await ended({ status: 200, body: { html_url: url, state: "closed", merged: false, merged_at: null } })).tended)
        .toEqual({ action: "unmerged", number: 9, url, reason: "it was closed without merging" });
      expect((await ended({ status: 200, body: { html_url: url, state: "open", merged: false } })).tended).toMatchObject({ action: "waiting", number: 9 });
      const missing = await ended({ status: 404, body: { message: "Not Found" } });
      expect(missing.exit_code).toBe(1);
      expect(missing.output).toContain("GitHub did not show pull request #9: 404");
    });

    it("closes it with a comment once its checks fail", async () => {
      const { tended, requests, bodies } = await tend([open_pull({ checks: "FAILURE" })]);
      expect(tended).toMatchObject({ action: "closed", number: 9, reason: "its checks failed" });
      expect(requests).toEqual(["POST /graphql", "POST /repos/owner/config/issues/9/comments", "PATCH /repos/owner/config/pulls/9"]);
      expect(bodies[2]).toEqual({ state: "closed" });
    });

    it("closes it once it conflicts with the base branch", async () => {
      const { tended } = await tend([open_pull({ merge_state: "DIRTY" })]);
      expect(tended).toMatchObject({ action: "closed", reason: "it conflicts with the base branch" });
    });

    it("brings its branch up to date when the base moved past it, and closes it when GitHub cannot", async () => {
      const behind = await tend([open_pull({ merge_state: "BEHIND" })]);
      expect(behind.tended).toMatchObject({ action: "updated", number: 9 });
      expect(behind.requests.at(-1)).toBe("PUT /repos/owner/config/pulls/9/update-branch");
      expect(behind.bodies.at(-1)).toEqual({ expected_head_sha: "c".repeat(40) });

      const conflicting = await tend([open_pull({ merge_state: "BEHIND" })], { status: 422, body: { message: "merge conflict" } });
      expect(conflicting.tended).toMatchObject({ action: "closed" });
      expect(conflicting.requests.at(-1)).toBe("PATCH /repos/owner/config/pulls/9");
    });

    it("fails, saying why, when GitHub will not list, bring up to date, close or set it to merge", async () => {
      const failing = (answer: (url: string, body: { query?: string } | undefined) => { status: number; body: unknown } | null) => {
        const fetcher = (async (url: string, init: RequestInit) => {
          const body = init.body === undefined ? undefined : JSON.parse(String(init.body));
          const listed = { status: 200, body: { data: { repository: { pullRequests: { nodes: [open_pull({ merge_state: "BEHIND" })] } } } } };
          const chosen = answer(url, body) ?? (url.endsWith("/graphql") ? listed : { status: 200, body: {} });
          return new Response(JSON.stringify(chosen.body), { status: chosen.status });
        }) as typeof fetch;
        return fetcher;
      };
      const run = async (fetcher: typeof fetch, pull_request = operation.pull_request) => {
        const { context, output } = fake_context(() => ({}));
        return { exit_code: await tend_pull_request(context, { ...operation, pull_request }, fetcher), output: output() };
      };

      const unlisted = await run(failing((url) => (url.endsWith("/graphql") ? { status: 502, body: { message: "Bad gateway" } } : null)));
      expect(unlisted).toMatchObject({ exit_code: 1 });
      expect(unlisted.output).toContain("GitHub did not list the open pull requests: 502");

      const stuck = await run(failing((url) => (url.endsWith("/update-branch") ? { status: 500, body: { message: "boom" } } : null)));
      expect(stuck.exit_code).toBe(1);
      expect(stuck.output).toContain("GitHub could not bring its branch up to date: 500");

      const unclosable = await run(failing((url, body) => {
        if (url.endsWith("/graphql") && body?.query?.includes("pullRequests")) return { status: 200, body: { data: { repository: { pullRequests: { nodes: [open_pull({ checks: "ERROR" })] } } } } };
        return url.endsWith("/pulls/9") ? { status: 403, body: { message: "Resource not accessible by integration" } } : null;
      }));
      expect(unclosable.exit_code).toBe(1);
      expect(unclosable.output).toContain("GitHub refused to close pull request #9: 403");

      const unmergeable = await run(failing((url, body) => {
        if (url.endsWith("/graphql") && body?.query?.includes("pullRequests")) return { status: 200, body: { data: { repository: { pullRequests: { nodes: [open_pull({ auto_merge: false })] } } } } };
        return url.endsWith("/graphql") ? { status: 200, body: { errors: [{ message: "Auto merge is not allowed for this repository" }] } } : null;
      }));
      expect(unmergeable.exit_code).toBe(1);
      expect(unmergeable.output).toContain("GitHub refused to set pull request #9 to merge: Auto merge is not allowed for this repository");

      const tokenless = await run(failing(() => null), { ...operation.pull_request, token_file: null });
      expect(tokenless.exit_code).toBe(1);
      expect(tokenless.output).toContain("No access_tokens_file holds no github.com access token");
    });

    it("merges it at once when it has no required check left to wait for", async () => {
      const fetcher = (async (url: string, init: RequestInit) => {
        const body = init.body === undefined ? undefined : JSON.parse(String(init.body));
        const answer = url.endsWith("/graphql") && String(body.query).includes("pullRequests") ? { status: 200, body: { data: { repository: { pullRequests: { nodes: [open_pull({ auto_merge: false, merge_state: "CLEAN" })] } } } } }
          : url.endsWith("/graphql") ? { status: 200, body: { errors: [{ message: "Pull request is in clean status" }] } }
          : url.endsWith("/merge") ? { status: 405, body: { message: "Base branch was modified" } }
          : { status: 200, body: {} };
        return new Response(JSON.stringify(answer.body), { status: answer.status });
      }) as typeof fetch;
      const { context, output } = fake_context(() => ({}));
      expect(await tend_pull_request(context, operation, fetcher)).toBe(1);
      expect(output()).toContain("GitHub refused to merge pull request #9: 405");
    });

    it("sets it to merge when it is not yet, and otherwise waits", async () => {
      const unset = await tend([open_pull({ auto_merge: false })]);
      expect(unset.tended).toMatchObject({ action: "waiting", number: 9 });
      expect(unset.bodies.at(-1)).toMatchObject({ variables: { id: "PR_node9", method: "SQUASH" } });

      const set = await tend([open_pull()]);
      expect(set.tended).toMatchObject({ action: "waiting" });
      expect(set.requests).toEqual(["POST /graphql"]);
    });
  });

  describe("landed as a pull request a GitHub App opens", () => {
    const folder = mkdtempSync(join(tmpdir(), "x-nix-app-"));
    const key_file = join(folder, "app.pem");
    const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    writeFileSync(key_file, privateKey.export({ type: "pkcs1", format: "pem" }));
    const as_app = { ...github, land_update: "pull_request", github_app_id: 12345, github_app_key_file: key_file };

    // A fetch answering the installation lookup, its token and the pull requests as GitHub would, keeping every request.
    function fake_github(installation: { status: number; body: unknown } = { status: 200, body: { id: 99 } }) {
      const requests: { url: string; method: string; headers: Record<string, string>; body: unknown }[] = [];
      const fetcher = (async (url: string, init: RequestInit) => {
        requests.push({ url, method: init.method!, headers: init.headers as Record<string, string>, body: init.body === undefined ? undefined : JSON.parse(String(init.body)) });
        const answer = url.endsWith("/installation") ? installation
          : url.endsWith("/access_tokens") ? { status: 201, body: { token: "ghs_installation" } }
          : init.method === "GET" ? { status: 200, body: [] }
          : { status: 201, body: { html_url: "https://github.com/owner/config/pull/9" } };
        return new Response(JSON.stringify(answer.body), { status: answer.status });
      }) as typeof fetch;
      return { fetcher, requests };
    }

    const changed_lock = (argv: string[]) => {
      if (argv.includes("rev-parse")) return { stdout: "main\n" };
      if (argv.includes("update")) return { stderr: "• Updated input 'nixpkgs':\n" };
      return argv.includes("diff") ? { exit_code: 1 } : {};
    };

    it("needs no access_tokens_file, and takes the App's id and key file together", () => {
      const operation = inner_config(update_operation(flake(as_app)).operation) as GithubUpdateOperation;

      expect(operation.pull_request).toEqual({ repository: "owner/config", head: "x-nix/flake-update", token_file: null, app: { app_id: "12345", private_key_file: key_file }, merge: null });
      expect(() => flake({ ...github, land_update: "pull_request", github_app_id: 12345 })).toThrow(/github_app_key_file/);
      expect(() => flake({ ...github, land_update: "pull_request", github_app_id: "my-app", github_app_key_file: key_file })).toThrow(/numeric id/);
    });

    it("opens the pull request with a token of the App's installation, signed by the App's key", async () => {
      const operation = inner_config(update_operation(flake(as_app)).operation) as GithubUpdateOperation;
      const { context, output } = fake_context(changed_lock);
      const github_api = fake_github();

      expect(await github_update(context, operation, github_api.fetcher)).toBe(0);

      const [found, taken, listed, opened] = github_api.requests;
      expect(found?.url).toBe("https://api.github.com/repos/owner/config/installation");
      expect(taken).toMatchObject({ url: "https://api.github.com/app/installations/99/access_tokens", method: "POST", body: { repositories: ["config"] } });
      const jwt = found!.headers.authorization!.replace(/^Bearer /, "");
      const [header, claims, signature] = jwt.split(".");
      expect(createVerify("RSA-SHA256").update(`${header}.${claims}`).verify(publicKey, signature!, "base64url")).toBe(true);
      expect(JSON.parse(Buffer.from(claims!, "base64url").toString())).toMatchObject({ iss: "12345" });
      expect(listed?.headers.authorization).toBe("Bearer ghs_installation");
      expect(opened).toMatchObject({ method: "POST", body: { head: "x-nix/flake-update", base: "main" } });
      expect(output()).toContain("Opened pull request https://github.com/owner/config/pull/9");
      expect(output()).not.toContain("ghs_installation");
    });

    it("fails before pushing when the App is not installed on the repository", async () => {
      const operation = inner_config(update_operation(flake(as_app)).operation) as GithubUpdateOperation;
      const { context, ran, output } = fake_context(changed_lock);

      expect(await github_update(context, operation, fake_github({ status: 404, body: { message: "Not Found" } }).fetcher)).toBe(1);
      expect(ran.some((argv) => argv.includes("push"))).toBe(false);
      expect(output()).toContain('The GitHub App 12345 could not take a token for owner/config, so the update cannot open a pull request: GitHub found no installation of it there: 404 {"message":"Not Found"}');
    });
  });

  it.each([{ status: 0, expected: 0 }, { status: 3, expected: 1 }])("prints its log once and keeps its status (nix exits $status)", async ({ status, expected }) => {
    // A clone succeeds, and diff says the lock is unchanged.
    const { context, output } = fake_context((argv) => (argv.includes("update") ? { exit_code: status, stderr: "Updated input 'nixpkgs'\n" } : {}));

    expect(await github_update(context, update_operation(flake(github)).operation as GithubUpdateOperation)).toBe(expected);
    expect(output().split("Updated input 'nixpkgs'").length - 1).toBe(1);
    expect(output().includes("Every input is already current")).toBe(status === 0);
  });
});

// ── Flake metadata ───────────────────────────────────────────────────────────

describe("an access_tokens_file", () => {
  const file = "/var/lib/x-nix/nix-access-tokens.conf";
  const tokens = { access_tokens_file: file };

  it("is handed to nix by path for the read and the update, sudo keeping NIX_CONFIG", () => {
    const update = update_operation(flake(tokens)).operation;

    expect(metadata_operation(flake(tokens))).toMatchObject({ kind: "nix_config", file, operation: { kind: "programs" } });
    expect(update).toMatchObject({ kind: "nix_config", file });
    expect((inner_config(update) as { steps: { argv: string[] }[] }).steps[0]?.argv.slice(0, 3)).toEqual(["sudo", "-n", "--preserve-env=NIX_CONFIG"]);
    expect(inner_config(update_operation(flake({ ...tokens, url: "github:owner/config", push_ssh_key: "/k" })).operation).kind).toBe("github_update");
    expect(metadata_operation(flake()).kind).toBe("programs");
  });

  it("is included through NIX_CONFIG after what the agent already sets", async () => {
    const environments: (string | undefined)[] = [];
    const { context } = fake_context((_argv, options) => {
      environments.push(options.env?.NIX_CONFIG);
      return {};
    });

    await perform(context, metadata_operation(flake(tokens)));

    expect(environments[0]?.endsWith(`include ${file}`)).toBe(true);
  });
});

describe("the server's GitHub App token", () => {
  const token = "ghs_secret0123456789abcdefABCDEF";
  const file = "/run/secrets/nix-access-tokens.conf";
  const github = { url: "github:owner/config", push_ssh_key: "/run/secrets/deploy_key", access_tokens_file: file };
  const both = { repository: true, nix: true };

  it("has the update take it from stdin and push over HTTPS, in place of the deploy key, the token file and the flake's App", () => {
    const update = update_operation(flake({ ...github, land_update: "pull_request", github_app_id: 1, github_app_key_file: "/k.pem" }), [], [], both);
    const wrapper = update.operation as GithubTokenOperation;
    const inside = wrapper.operation as GithubUpdateOperation;

    expect(wrapper).toMatchObject({ kind: "github_token", nix: true });
    expect(inside).toMatchObject({ kind: "github_update", ssh_url: "git@github.com:owner/config.git", ssh_key: null, https_url: "https://github.com/owner/config.git" });
    expect(inside.pull_request).toMatchObject({ repository: "owner/config", run_token: true });
    expect(JSON.stringify(update)).not.toContain("ghs_");
  });

  it("is only for nix on a repository the App is not installed on, which still pushes with its key", () => {
    const update = update_operation(flake(github), [], [], { repository: false, nix: true });
    const inside = (update.operation as GithubTokenOperation).operation as GithubUpdateOperation;

    expect(inside).toMatchObject({ kind: "github_update", ssh_key: "/run/secrets/deploy_key" });
    expect(inside.https_url).toBeUndefined();
    // Not installed and no key: nothing can push, so the flake cannot be updated.
    expect(can_update(flake({ url: "github:owner/config" }), true)).toBe(true);
    expect(can_update(flake({ url: "github:owner/config" }))).toBe(false);
  });

  it("leaves nix to the token file when installation tokens cannot read public repositories", () => {
    const update = update_operation(flake(github), [], [], { repository: true, nix: false });
    expect(update.operation).toMatchObject({ kind: "github_token", nix: false, operation: { kind: "nix_config", file, operation: { kind: "github_update", ssh_key: null } } });

    expect(metadata_operation(flake(github), { repository: true, nix: false })).toMatchObject({ kind: "nix_config", file });
    expect(metadata_operation(flake(github), both)).toMatchObject({ kind: "github_token", nix: true, operation: { kind: "programs" } });
  });

  it("goes to nix running a local checkout's update under sudo, which keeps NIX_CONFIG", () => {
    const local = flake({ require_sudo: true });
    const update = update_operation(local, [], [], { repository: false, nix: true });
    expect(update.operation).toMatchObject({ kind: "github_token", nix: true, operation: { kind: "programs" } });
    expect(((update.operation as GithubTokenOperation).operation as { steps: { argv: string[] }[] }).steps[0]?.argv.slice(0, 3)).toEqual(["sudo", "-n", "--preserve-env=NIX_CONFIG"]);
    // A local checkout has nothing to push, so a token only its repository could use is not handed over.
    expect(wants_run_token(local, { repository: true, nix: false })).toBe(false);
    expect(update_operation(local, [], [], { repository: true, nix: false }).operation.kind).toBe("programs");
  });

  it("tends the pull request with it", () => {
    const settings = flake({ ...github, land_update: "pull_request", merge_pull_request: "squash" });
    expect(tend_pull_request_operation(settings, 9, both)).toMatchObject({ kind: "github_token", nix: false, operation: { kind: "tend_pull_request", watched: 9, pull_request: { run_token: true } } });
    expect(tend_pull_request_operation(settings, 9, { repository: false, nix: true }).kind).toBe("tend_pull_request");
  });

  describe("on the agent", () => {
    const changed_lock = (argv: string[]) => {
      if (argv.includes("rev-parse")) return { stdout: "main\n" };
      if (argv.includes("update")) return { stderr: "• Updated input 'nixpkgs':\n" };
      return argv.includes("diff") ? { exit_code: 1 } : {};
    };

    it("gives nix the token through NIX_CONFIG, and the operation inside no stdin", async () => {
      const environments: (string | undefined)[] = [];
      const { context, output } = fake_context((_argv, options) => {
        environments.push(options.env?.NIX_CONFIG);
        return {};
      });

      expect(await perform({ ...context, stdin: `${token}\n` }, metadata_operation(flake(github), both))).toBe(0);
      expect(environments[0]).toBe(`access-tokens = github.com=${token}`);
      expect(output()).not.toContain(token);

      const without = fake_context();
      const tokenless: GithubTokenOperation = { kind: "github_token", nix: false, operation: { kind: "programs", steps: [{ argv: ["true"] }] } };
      expect(await perform({ ...without.context, stdin: `${token}\n` }, tokenless)).toBe(0);
      expect(await perform({ ...without.context, stdin: null }, tokenless)).toBe(1);
      expect(await perform({ ...without.context, stdin: "access-tokens = github.com=x\nextra" }, tokenless)).toBe(1);
      expect(without.output()).toContain("The server handed this run no GitHub token on its stdin");
      expect(without.ran).toEqual([["true"]]);
    });

    it("takes an installation token in GitHub's stateless format, an app id and a JWT of about 520 characters", async () => {
      const part = (length: number) => "eyJ" + "a1B2-c3_D".repeat(Math.ceil(length / 9)).slice(0, length);
      const stateless = `ghs_1234567_${part(36)}.${part(300)}.${part(170)}`;
      expect(stateless.length).toBeGreaterThan(500);
      expect(is_github_token(stateless)).toBe(true);
      expect(is_github_token(token)).toBe(true);
      expect(is_github_token("ghs_abc def")).toBe(false);
      expect(is_github_token("access-tokens=github.com")).toBe(false);

      const environments: (string | undefined)[] = [];
      const { context } = fake_context((_argv, options) => {
        environments.push(options.env?.NIX_CONFIG);
        return {};
      });
      expect(await perform({ ...context, stdin: `${stateless}\n` }, metadata_operation(flake(github), both))).toBe(0);
      expect(environments[0]).toBe(`access-tokens = github.com=${stateless}`);
    });

    it("clones and pushes over HTTPS with the token in a header from the environment, never in an argument or the output", async () => {
      const update = update_operation(flake({ ...github, land_update: "pull_request" }), [], [], both);
      const inside = (update.operation as GithubTokenOperation).operation as GithubUpdateOperation;
      const environments: NodeJS.ProcessEnv[] = [];
      const { context, ran, output } = fake_context((argv, options) => {
        if (argv.includes("clone") || argv.includes("push")) environments.push(options.env ?? {});
        return changed_lock(argv);
      });
      const requests: { url: string; authorization: string }[] = [];
      const fetcher = (async (url: string, init: RequestInit) => {
        requests.push({ url, authorization: (init.headers as Record<string, string>).authorization! });
        const body = init.method === "GET" ? [] : { number: 8, node_id: "PR_node8", html_url: "https://github.com/owner/config/pull/8" };
        return new Response(JSON.stringify(body), { status: 200 });
      }) as typeof fetch;

      expect(await github_update({ ...context, github_token: token }, inside, fetcher)).toBe(0);

      expect(ran[0]).toEqual(["git", "clone", "--quiet", "--depth", "1", "https://github.com/owner/config.git", expect.any(String)]);
      expect(ran.flat().join(" ")).not.toContain(token);
      expect(output()).not.toContain(token);
      const header = `Authorization: Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`;
      expect(environments).toHaveLength(2);
      for (const env of environments) {
        expect(env.GIT_SSH_COMMAND).toBeUndefined();
        expect(Object.entries(env).filter(([key]) => key.startsWith("GIT_CONFIG_")).map(([, value]) => value)).toEqual(expect.arrayContaining(["http.https://github.com/.extraheader", header]));
      }
      expect(requests.every((request) => request.authorization === `Bearer ${token}`)).toBe(true);
      expect(output()).toContain("Opened pull request https://github.com/owner/config/pull/8");
    });

    it("fails before cloning when it pushes over HTTPS but was handed no token", async () => {
      const inside = (update_operation(flake(github), [], [], both).operation as GithubTokenOperation).operation as GithubUpdateOperation;
      const { context, ran, output } = fake_context(changed_lock);

      expect(await github_update(context, inside)).toBe(1);
      expect(ran).toEqual([]);
      expect(output()).toContain("the run was handed none");

      const keyless = fake_context(changed_lock);
      expect(await github_update(keyless.context, { ...inside, https_url: null })).toBe(1);
      expect(keyless.output()).toContain("The update names no SSH key to push with");
    });

    it("tends the pull request with the run's token, and says so when it has none", async () => {
      const settings = flake({ ...github, land_update: "pull_request", merge_pull_request: "squash" });
      const tend = (tend_pull_request_operation(settings, null, both) as GithubTokenOperation).operation as TendPullRequestOperation;
      const authorizations: string[] = [];
      const fetcher = (async (_url: string, init: RequestInit) => {
        authorizations.push((init.headers as Record<string, string>).authorization!);
        return new Response(JSON.stringify({ data: { repository: { pullRequests: { nodes: [] } } } }), { status: 200 });
      }) as typeof fetch;

      const handed = fake_context();
      expect(await tend_pull_request({ ...handed.context, github_token: token }, tend, fetcher)).toBe(0);
      expect(authorizations).toEqual([`Bearer ${token}`]);

      const missing = fake_context();
      expect(await tend_pull_request(missing.context, tend, fetcher)).toBe(1);
      expect(missing.output()).toContain("the run was handed none");
    });

    it("adds its header after any git config the environment already holds", () => {
      expect(https_token_env({ GIT_CONFIG_COUNT: "2" }, "t")).toEqual({
        GIT_CONFIG_COUNT: "3", GIT_CONFIG_KEY_2: "http.https://github.com/.extraheader", GIT_CONFIG_VALUE_2: `Authorization: Basic ${Buffer.from("x-access-token:t").toString("base64")}`,
      });
    });
  });
});

// The operation inside a nix_config wrapper.
function inner_config(operation: Operation): Operation {
  return operation.kind === "nix_config" ? operation.operation : operation;
}

describe("the flake's metadata read", () => {
  it("fetches a remote flake afresh, and reads a local one from disk", () => {
    const argv = (values: Record<string, unknown>) => defined((metadata_operation(flake(values)) as { steps: { argv: string[] }[] }).steps[0]).argv;

    expect(argv({ url: "github:owner/config" })).toEqual([...nix, "flake", "metadata", "--json", "--no-write-lock-file", "--refresh", "github:owner/config"]);
    expect(argv({})).not.toContain("--refresh");
  });
});

// ── Flakes in the config ─────────────────────────────────────────────────────

describe("a flake in the config", () => {
  it("is named by id from deployments and caches, which take its reference", () => {
    const config = parse_config({
      flakes: [{ id: "fleet", url: "github:owner/config" }],
      deployments: [{ id: "orbit", host: "orbit", flake: "fleet", pin: "v1" }, { id: "own", flake: "github:owner/own" }],
      caches: [{ id: "cache", flake: "fleet", configurations: ["orbit"], cache_url: "https://attic.example/fleet" }],
    });

    expect(config.deployments.map(({ flake, flake_id }) => [flake, flake_id])).toEqual([["github:owner/config", "fleet"], ["github:owner/own", null]]);
    expect([config.caches[0]?.flake, config.caches[0]?.flake_id]).toEqual(["github:owner/config", "fleet"]);
  });

  it("needs a url and an id no deployment or cache takes", () => {
    expect(() => flake_settings({ id: "fleet" })).toThrow(ConfigError);
    expect(() => parse_config({ flakes: [{ id: "orbit", url: "/etc/nixos" }], deployments: [{ id: "orbit" }] })).toThrow(/Two flakes, deployments or caches/);
  });

  it("checks every input each minute unless told otherwise", () => {
    expect(flake()).toMatchObject({ input_check_interval: 60, watch_inputs: null, access_tokens_file: null });
    expect(flake({ input_check_interval: null, watch_inputs: ["nixpkgs"] })).toMatchObject({ input_check_interval: null, watch_inputs: ["nixpkgs"] });
  });

  it("evaluates every checked system before an update lands, unless check_update says otherwise", () => {
    expect(flake().check_update).toBe("evaluate");
    expect(flake({ check_update: "build" }).check_update).toBe("build");
    expect(flake({ check_update: "evaluate" }).check_update).toBe("evaluate");
    expect(flake({ check_update: "none" }).check_update).toBe("none");
  });

  it.each(["update_at", "push_ssh_key", "commit_author", "commit_message", "max_input_age"])("takes %s, which a deployment refuses", (key) => {
    expect(() => deployment_settings({ id: "orbit", [key]: key === "update_at" ? "02:00" : "7d" })).toThrow(/belongs to its flake/);
  });
});

// ── Hosts in the config ──────────────────────────────────────────────────────

describe("a host in the config", () => {
  it.each(["gc", "boot", "require_sudo", "inhibit_sleep"])("takes %s, which a deployment refuses", (key) => {
    expect(() => deployment_settings({ id: "orbit", [key]: false })).toThrow(/belongs to its host/);
  });

  it("gives its deployments its sudo and keep_awake, and is made for any host a deployment names", () => {
    const config = parse_config({ hosts: [{ id: "tide", require_sudo: false, wake_on_lan: "aa:bb:cc:dd:ee:ff" }], deployments: [{ id: "tide", host: "tide" }, { id: "own" }] }, "hearth");

    expect(config.deployments.map(({ require_sudo, inhibit_sleep }) => [require_sudo, inhibit_sleep])).toEqual([[false, true], [true, false]]);
    expect(config.hosts.map((host) => host.id)).toEqual(["tide", "hearth"]);
  });

  it("rolls back unconfirmed switches by default, waiting longer on the server's own host, unless the deployment says otherwise", () => {
    const config = parse_config({
      deployments: [
        { id: "own" }, { id: "tide", host: "tide" }, { id: "loki", host: "loki", target_host: "root@loki" }, { id: "orbit", host: "orbit", magic_rollback: false },
        { id: "hearth", host: "hearth", magic_rollback: true },
      ],
    }, "hearth-server");

    expect(config.deployments.map(({ id, magic_rollback, confirm_timeout }) => [id, magic_rollback, confirm_timeout])).toEqual([
      ["own", true, 120], ["tide", true, 30], ["loki", false, 30], ["orbit", false, 30], ["hearth", true, 30],
    ]);
    expect(parse_config({ deployments: [{ id: "own", host: "hearth" }] }, "hearth").deployments[0]?.confirm_timeout).toBe(120);
  });

  it("runs one deployment, counting a deployment that names no host as the server's own", () => {
    expect(() => parse_config({ deployments: [{ id: "orbit", host: "tide" }, { id: "loki", host: "tide" }] })).toThrow(/both run on host 'tide'/);
    expect(() => parse_config({ deployments: [{ id: "orbit", host: "hearth" }, { id: "own" }] }, "hearth")).toThrow(/both run on host 'hearth'/);
  });
});

// ── Caches in the config ─────────────────────────────────────────────────────

describe("a cache a deployment names", () => {
  const cache = { id: "fleet", flake: "/etc/nixos", configurations: ["orbit"], cache_url: "https://attic.example/fleet" };

  it("gives the deployment its URL, and takes over its own build settings", () => {
    const config = parse_config({ caches: [cache], deployments: [{ id: "orbit", cache: "fleet", switch_from_cache: true }] });
    expect(config.deployments[0]).toMatchObject({ cache_id: "fleet", cache_url: "https://attic.example/fleet" });
    expect(() => parse_config({ caches: [cache], deployments: [{ id: "orbit", cache: "fleet", build_at: "04:00" }] })).toThrow(/belongs to its cache/);
    expect(() => parse_config({ deployments: [{ id: "orbit", cache: "fleet" }] })).toThrow(/names no cache/);
  });
});

// ── Flake references ─────────────────────────────────────────────────────────

describe("flake references", () => {
  it.each([
    ["/etc/nixos", "/etc/nixos"],
    ["path:/etc/nixos", "/etc/nixos"],
    ["git+file:///etc/nixos", "/etc/nixos"],
    ["git+file:///etc/nixos?ref=main", "/etc/nixos"],
    ["./config", "./config"],
    ["github:owner/config", null],
    ["gitlab:owner/config", null],
  ])("reads %s as the local path %s", (reference, expected) => {
    expect(local_path(reference)).toBe(expected);
  });

  it.each([
    ["github:owner/config", { name: "owner/config", ssh_url: "git@github.com:owner/config.git", branch: null }],
    ["github:owner/config/dev", { name: "owner/config", ssh_url: "git@github.com:owner/config.git", branch: "dev" }],
    ["github:owner/config?ref=dev", { name: "owner/config", ssh_url: "git@github.com:owner/config.git", branch: "dev" }],
    ["github:owner", null],
    ["/etc/nixos", null],
  ])("reads %s as a GitHub repository", (reference, expected) => {
    expect(github_repository(reference)).toEqual(expected);
  });

  it("shortens a revision, keeping the dirty mark", () => {
    expect(short_revision("a".repeat(40))).toBe("a".repeat(12));
    expect(short_revision(`${"a".repeat(40)}-dirty`)).toBe(`${"a".repeat(12)}-dirty`);
    expect(short_revision(null)).toBe("—");
  });
});

// ── Probe ────────────────────────────────────────────────────────────────────

describe("the probe", () => {
  it("reads the generation from the profile link", () => {
    expect(generation_of("system-210-link")).toBe(210);
    expect(generation_of("/nix/var/nix/profiles/system-7-link")).toBe(7);
    expect(generation_of("something-else")).toBeNull();
  });

  it("reads the facts the agent printed, and nothing from a probe that printed none", () => {
    expect(parse_probe('{"current":"/x","version":"26.11"}')?.version).toBe("26.11");
    expect(parse_probe("")).toBeNull();
  });

  it("cannot tell about a reboot without the booted parts", () => {
    expect(reboot_required([], [])).toBeNull();
    expect(reboot_required(["", ""], ["/a", "/b"])).toBeNull();
    expect(reboot_required(["/a"], ["/a"])).toBe(false);
    expect(reboot_required(["/a"], ["/b"])).toBe(true);
  });
});
