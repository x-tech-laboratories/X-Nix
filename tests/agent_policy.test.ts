// The host's policy on what the server may have its agent evaluate, build and switch to: allowedFlakes and
// requireSignedCommits.

import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { build, evaluate } from "../src/agent/operations/deploy.ts";
import { perform } from "../src/agent/operations/index.ts";
import { switch_system } from "../src/agent/operations/switch.ts";
import {
  checked_system, flake_refusal, git_url_of, no_policy, policy_refused_exit_code, program_refusal, read_policy, record_system, revision_of, signature_refusal,
  type Policy,
} from "../src/agent/policy.ts";
import { spawn_program, type Context } from "../src/agent/programs.ts";
import { run_operation } from "../src/agent/run.ts";
import { split_eval_output } from "../src/server/nixos/commands.ts";
import { deployment_settings, host_settings } from "../src/server/config.ts";
import { switch_job_operation, switch_verdict } from "../src/server/nixos/switch.ts";
import { innermost, type BuildOperation, type EvaluateOperation, type SwitchOperation } from "../src/shared/operations.ts";
import { fake_context } from "./helpers/agent_context.ts";

const nix = ["nix", "--extra-experimental-features", "nix-command flakes"];
const commit = "c".repeat(40);
const system = `/nix/store/${"a".repeat(32)}-nixos-system-orbit`;
const drv = `/nix/store/${"d".repeat(32)}-nixos-system-orbit.drv`;

const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

// A policy allowing the flakes given, keeping its records in a folder of its own.
function policy(allowed_flakes: string[], values: Partial<Policy> = {}): Policy {
  const folder = mkdtempSync(join(tmpdir(), "x-nix-policy-"));
  folders.push(folder);
  return { ...no_policy, allowed_flakes, records: join(folder, "records.json"), ...values };
}

function with_policy<T extends { context: Context }>(made: T, chosen: Policy): T {
  made.context.policy = chosen;
  return made;
}

describe("allowed flakes", () => {
  const allowed = policy(["github:owner/config", "git+https://git.example/team/"]);

  it("allow any flake when none are listed", () => {
    expect(flake_refusal("github:anyone/anything", no_policy)).toBeNull();
  });

  it("allow a listed repository at any commit, folder or attribute, and everything under a prefix ending in /", () => {
    for (const reference of [
      "github:owner/config", `github:owner/config/${commit}?narHash=sha256-x`, `github:owner/config?rev=${commit}#orbit`,
      "git+https://git.example/team/nixos?ref=main", 'github:owner/config#nixosConfigurations."orbit".config.system.build.toplevel',
    ]) expect(flake_refusal(reference, allowed), reference).toBeNull();
  });

  it("refuse another repository, one whose name only starts the same, another host and a path that climbs out", () => {
    for (const reference of [
      "github:owner/config-fork", "github:evil/config", "github:owner/config?host=evil.example", "git+https://git.example/team/../other/x", "git+https://git.example/teams",
      "github:owner/config?ref=main?host=evil.example", "github:owner/config?ref=main&ref=evil",
    ]) expect(flake_refusal(reference, allowed), reference).toMatch(/allowedFlakes lists, and .* is not one of them/);
    const custom_host = policy(["gitlab:owner/config?host=git.example"]);
    expect(flake_refusal("gitlab:owner/config?host=git.example&host=evil.example", custom_host)).toMatch(/allowedFlakes lists/);
  });

  it("read the commit and Git repository of a reference", () => {
    expect(revision_of(`github:owner/config/${commit}`)).toBe(commit);
    expect(revision_of(`git+https://git.example/r?ref=main&rev=${commit}#x`)).toBe(commit);
    expect(revision_of("github:owner/config/main")).toBeNull();
    expect(git_url_of(`github:owner/config/${commit}`)).toBe("https://github.com/owner/config.git");
    expect(git_url_of("gitlab:owner/config?host=git.example")).toBe("https://git.example/owner/config.git");
    expect(git_url_of(`git+ssh://git@git.example/r?rev=${commit}`)).toBe("ssh://git@git.example/r");
    expect(git_url_of("path:/etc/nixos")).toBeNull();
  });
});

describe("the programs an operation runs", () => {
  it("are refused when they evaluate, build or switch from a flake the policy leaves out, or swap its inputs", () => {
    const chosen = policy(["github:owner/config"]);
    expect(program_refusal(["sudo", "-n", "nixos-rebuild", "switch", "--flake", "github:evil/config#orbit"], chosen)).toMatch(/github:evil\/config#orbit is not one of them/);
    expect(program_refusal(["sudo", "-n", "nixos-rebuild", "switch", "--flake=github:evil/config#orbit"], chosen)).toMatch(/github:evil\/config#orbit is not one of them/);
    expect(program_refusal([...nix, "flake", "metadata", "github:evil/config"], chosen)).toMatch(/github:evil\/config is not one of them/);
    expect(program_refusal([...nix, "flake", "metadata", "github:owner/config"], chosen)).toBeNull();
    expect(program_refusal([...nix, "build", "github:owner/config#a", "--override-input", "nixpkgs", "github:evil/nixpkgs"], chosen)).toMatch(/--override-input/);
    expect(program_refusal([...nix, "build", "github:owner/config#a", "--override-input=nixpkgs"], chosen)).toMatch(/--override-input=nixpkgs/);
    expect(program_refusal([...nix, "eval", "--expr=1"], chosen)).toMatch(/--expr=1/);
    expect(program_refusal([...nix, "eval", "-E1"], chosen)).toMatch(/-E1/);
    expect(program_refusal([...nix, "eval", "-f/tmp/x.nix"], chosen)).toMatch(/-f\/tmp\/x\.nix/);
    expect(program_refusal([...nix, "eval", "--option", "flake-registry", "/tmp/evil.json"], chosen)).toMatch(/--option/);
    expect(program_refusal([...nix, "eval", "--option=flake-registry"], chosen)).toMatch(/--option=flake-registry/);
    expect(program_refusal([...nix, "path-info", "--option", "narinfo-cache-negative-ttl", "0", system], chosen)).toBeNull();
    expect(program_refusal([...nix, "build", `${drv}^*`], chosen)).toBeNull();
    expect(program_refusal(["sudo", "-n", "nixos-rebuild", "switch", "--flake", "github:owner/config#orbit"], chosen)).toBeNull();
  });

  it("activate only a system the agent checked or one of the host's own generations", () => {
    const chosen = policy(["github:owner/config"]);
    const activate = ["sudo", "-n", `${system}/bin/switch-to-configuration`, "switch"];
    const none = () => new Set<string>();
    expect(program_refusal(activate, chosen, none)).toMatch(/evaluated itself from an allowed flake, and .* is not one of them/);
    expect(program_refusal(["sudo", "-n", `/${system}/bin/switch-to-configuration`, "switch"], chosen, none)).not.toBeNull();
    expect(program_refusal(["sudo", "-n", "nix-env", "-p", "/nix/var/nix/profiles/system", "--set", system], chosen, none)).not.toBeNull();
    expect(program_refusal(["sudo", "-n", "nix-env", "-p", "/nix/var/nix/profiles/system", `--set=${system}`], chosen, none)).not.toBeNull();
    expect(program_refusal(activate, chosen, () => new Set([system]))).toBeNull();
    record_system(chosen, system, drv, "github:owner/config", true);
    record_system(chosen, system, drv, "github:owner/config", false);
    expect(checked_system(chosen, system)?.signed).toBe(true);
    expect(program_refusal(activate, chosen, none)).toBeNull();
  });

  it("switch with nixos-rebuild only to a commit found signed, when signed commits are required", () => {
    const chosen = policy([], { require_signed_commits: true });
    const argv = ["sudo", "-n", "nixos-rebuild", "switch", "--flake", `github:owner/config?rev=${commit}#orbit`];
    expect(program_refusal(argv, chosen)).toMatch(/is not a commit its agent found signed/);
    writeFileSync(chosen.records!, JSON.stringify({ systems: {}, revisions: [commit] }));
    expect(program_refusal(argv, chosen)).toBeNull();
  });

  it("start the records afresh from a file that cannot be read, saying so", () => {
    const chosen = policy([], { require_signed_commits: true });
    const argv = ["sudo", "-n", "nixos-rebuild", "switch", "--flake", `github:owner/config?rev=${commit}#orbit`];
    const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
    program_refusal(argv, chosen);
    expect(warned).not.toHaveBeenCalled();
    writeFileSync(chosen.records!, "{ cut short");

    expect(program_refusal(argv, chosen)).toMatch(/is not a commit its agent found signed/);
    expect(warned).toHaveBeenCalledWith(expect.stringMatching(/^Could not read the policy's records in .*records\.json, so they start afresh/));
    warned.mockRestore();
  });

  it("are refused by the agent's own runner before they start, saying why", async () => {
    let written = "";
    const sink = { write: (chunk: Buffer | string) => void (written += chunk.toString()) };
    const context: Context = {
      out: sink, err: sink, signal: new AbortController().signal, own_groups: false, log: false, stdin: null, program: spawn_program, policy: policy(["github:owner/config"]),
    };
    const result = await spawn_program(context, ["nixos-rebuild-that-does-not-exist", "switch", "--flake", "github:evil/config#orbit"], { stderr: "keep" });
    expect(result.exit_code).toBe(policy_refused_exit_code);
    expect(written).toMatch(/github:evil\/config#orbit is not one of them/);
  });
});

describe("operations under the policy", () => {
  it("refuse a build, cache job, install or flake update of a flake the policy leaves out, naming it", async () => {
    const chosen = policy(["github:owner/config"]);
    const { context, ran, output } = with_policy(fake_context(), chosen);
    const operation: BuildOperation = { kind: "build", nix, flake: "github:evil/config", attribute: "orbit", args: [], refresh: true, root_link: null, cache_url: null };
    expect(await perform(context, { kind: "timed", seconds: 60, operation })).toBe(policy_refused_exit_code);
    expect(await perform(context, {
      kind: "github_update", nix, ssh_url: "git@github.com:evil/config.git", branch: null, ssh_key: "/k", author_name: "a", author_email: "a@b", message: "m",
    })).toBe(policy_refused_exit_code);
    expect(ran).toEqual([]);
    expect(output()).toMatch(/github:evil\/config is not one of them/);
  });

  it("let a flake update of an allowed flake evaluate its clone, which no prefix names", async () => {
    const { context } = with_policy(fake_context((argv) => (argv.includes("diff") ? { exit_code: 0 } : {})), policy(["github:owner/config"]));
    expect(await perform(context, {
      kind: "github_update", nix, ssh_url: "git@github.com:owner/config.git", branch: null, ssh_key: "/k", author_name: "a", author_email: "a@b", message: "m",
    })).toBe(0);
  });

  it("report a refused evaluation as its error, which the server shows", async () => {
    const { context, ran, output } = with_policy(fake_context(), policy(["github:owner/config"]));
    const operation: EvaluateOperation = { kind: "evaluate", nix, flake: "github:evil/config", attribute: "orbit", refresh: true };
    expect(await evaluate(context, operation)).toBe(policy_refused_exit_code);
    expect(ran).toEqual([]);
    const parts = split_eval_output(output(), "missing", null);
    expect(parts.eval.exit_code).toBe(policy_refused_exit_code);
    expect(parts.eval.stderr).toMatch(/github:evil\/config is not one of them/);
  });

  it("note the system an allowed evaluation names, whose derivation a later build may then use", async () => {
    const chosen = policy(["github:owner/config"]);
    const locked = `github:owner/config/${commit}?narHash=sha256-x`;
    const { context } = with_policy(fake_context((argv) => {
      if (argv.includes("metadata")) return { stdout: JSON.stringify({ url: locked }) };
      if (argv.includes("--derivation")) return { stdout: drv };
      return argv.includes("--binding") ? { stdout: system } : {};
    }), chosen);
    expect(await evaluate(context, { kind: "evaluate", nix, flake: "github:owner/config", attribute: "orbit", refresh: true })).toBe(0);
    expect(checked_system(chosen, system)).toEqual({ drv, flake: locked, signed: false });

    const operation: BuildOperation = {
      kind: "build", nix, flake: "github:owner/config", attribute: "orbit", args: [], refresh: true, root_link: null, cache_url: null, target: system,
    };
    const checked = with_policy(fake_context(), chosen);
    await build(checked.context, { ...operation, drv });
    expect(checked.ran.at(-1)).toContain(`${drv}^*`);
    const unchecked = with_policy(fake_context(), chosen);
    const other = `/nix/store/${"e".repeat(32)}-nixos-system-orbit.drv`;
    await build(unchecked.context, { ...operation, drv: other });
    expect(unchecked.ran.at(-1)).not.toContain(`${other}^*`);
  });

  it("refuse a switch to a system nothing tells the agent the origin of, before anything runs", async () => {
    const { context, ran, output } = with_policy(fake_context(), policy(["github:owner/config"]));
    const status = await switch_system(context, store_switch());
    expect(status).toBe(3);
    expect(ran).toEqual([]);
    expect(switch_verdict(output(), null).refused).toMatch(/does not say where .* comes from/);
  });

  it("evaluate a switch's source to check the system it activates, then switch, or refuse when it names another", async () => {
    const answers = (out: string) => (argv: string[]) => {
      if (argv.includes("--derivation")) return { stdout: drv };
      return argv.includes("--binding") ? { stdout: out } : {};
    };
    const source = { flake: `github:owner/config?rev=${commit}`, attribute: "orbit", nix };

    const good = with_policy(fake_context(answers(system)), policy(["github:owner/config"]));
    expect(await switch_system(good.context, store_switch({ source }))).toBe(0);
    expect(good.ran.at(-1)).toEqual(["sudo", "-n", `${system}/bin/switch-to-configuration`, "switch"]);

    const other = `/nix/store/${"f".repeat(32)}-nixos-system-orbit`;
    const bad = with_policy(fake_context(answers(other)), policy(["github:owner/config"]));
    expect(await switch_system(bad.context, store_switch({ source }))).toBe(3);
    expect(switch_verdict(bad.output(), null).refused).toMatch(/evaluates to .*-nixos-system-orbit, not to/);

    const evil = with_policy(fake_context(answers(system)), policy(["github:owner/config"]));
    expect(await switch_system(evil.context, store_switch({ source: { ...source, flake: "github:evil/config" } }))).toBe(3);
  });

  it("applies to what the server sends, but not to pull mode, which checks its own", async () => {
    const file = join(mkdtempSync(join(tmpdir(), "x-nix-policy-file-")), "policy.json");
    folders.push(join(file, ".."));
    writeFileSync(file, JSON.stringify({ allowed_flakes: ["github:owner/config"], records: join(file, "..", "records.json") }));
    const previous = process.env.X_NIX_AGENT_POLICY_FILE;
    process.env.X_NIX_AGENT_POLICY_FILE = file;
    try {
      expect(read_policy()).toMatchObject({ allowed_flakes: ["github:owner/config"], require_signed_commits: false });
      const operation = { kind: "programs" as const, steps: [{ argv: ["nixos-rebuild-that-does-not-exist", "switch", "--flake", "github:evil/config#orbit"] }] };
      const refused = await run_operation(operation, { timeout_in_seconds: 10 });
      expect(refused.exit_code).toBe(policy_refused_exit_code);
      expect(refused.stderr).toMatch(/is not one of them/);
      const pulled = await run_operation(operation, { timeout_in_seconds: 10, policy: null });
      expect(pulled.exit_code).not.toBe(policy_refused_exit_code);
    } finally {
      if (previous === undefined) delete process.env.X_NIX_AGENT_POLICY_FILE;
      else process.env.X_NIX_AGENT_POLICY_FILE = previous;
    }
    expect(() => read_policy({ X_NIX_AGENT_POLICY_FILE: join(file, "..", "missing.json") })).toThrow(/Could not read this host's X-Nix agent policy/);
  });
});

describe("signed commits", () => {
  // A repository with one commit signed by the allowed key and one by nobody.
  function signed_repository() {
    const folder = mkdtempSync(join(tmpdir(), "x-nix-policy-signed-"));
    folders.push(folder);
    const key = join(folder, "signer");
    execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", "signer", "-f", key]);
    const allowed_signers = join(folder, "allowed_signers");
    writeFileSync(allowed_signers, `signer@example ${readFileSync(`${key}.pub`, "utf8").trim()}\n`);
    const repository = join(folder, "config");
    const git = (...args: string[]) => execFileSync("git", ["-C", repository, ...args], { encoding: "utf8" }).trim();
    execFileSync("git", ["init", "--quiet", "--initial-branch", "main", repository]);
    for (const [name, value] of [["user.name", "Signer"], ["user.email", "signer@example"], ["gpg.format", "ssh"], ["user.signingkey", key]]) git("config", name!, value!);
    const commit_one = (message: string, sign: boolean) => {
      writeFileSync(join(repository, "file"), message);
      git("add", "file");
      git("commit", "--quiet", sign ? "--gpg-sign" : "--no-gpg-sign", "-m", message);
      return git("rev-parse", "HEAD");
    };
    return { allowed_signers, url: `git+file://${repository}`, signed: commit_one("signed", true), unsigned: commit_one("unsigned", false) };
  }

  function real_context(): { context: Context; output: () => string } {
    let written = "";
    const sink = { write: (chunk: Buffer | string) => void (written += chunk.toString()) };
    return { context: { out: sink, err: sink, signal: new AbortController().signal, own_groups: false, log: false, stdin: null, program: spawn_program }, output: () => written };
  }

  it("fetch the commit with Git and pass only one signed by an allowed signer, remembering it", async () => {
    const remote = signed_repository();
    const chosen = policy([], { require_signed_commits: true, allowed_signers: remote.allowed_signers });
    const { context } = real_context();
    expect(await signature_refusal(context, `${remote.url}?rev=${remote.signed}`, chosen)).toBeNull();
    expect(JSON.parse(readFileSync(chosen.records!, "utf8")).revisions).toEqual([remote.signed]);
    expect(await signature_refusal(context, `${remote.url}?rev=${remote.unsigned}`, chosen)).toMatch(/is not signed by a key this host's X-Nix agent allows/);
    expect(await signature_refusal(context, remote.url, chosen)).toMatch(/names no commit/);
  });

  it("refuse an evaluation of an unsigned commit, saying so", async () => {
    const remote = signed_repository();
    const chosen = policy([], { require_signed_commits: true, allowed_signers: remote.allowed_signers });
    const { context, output } = real_context();
    const answered: Context = {
      ...context, policy: chosen,
      program: async (inner, argv, options) => (argv.includes("metadata")
        ? { exit_code: 0, stdout: JSON.stringify({ url: `${remote.url}?rev=${remote.unsigned}` }), stderr: "" }
        : spawn_program(inner, argv, options)),
    };
    expect(await evaluate(answered, { kind: "evaluate", nix, flake: remote.url, attribute: "orbit", refresh: false })).toBe(policy_refused_exit_code);
    expect(split_eval_output(output(), "missing", null).eval.stderr).toMatch(/is not signed by a key/);
  });
});

describe("the server's switch", () => {
  it("names the source of the store path it activates, so the agent can check it, and none for nixos-rebuild", () => {
    const settings = deployment_settings({ id: "orbit", flake: "github:owner/config" }, 0, undefined, () => host_settings({ id: "orbit" }));
    const source = { flake: `github:owner/config?rev=${commit}`, attribute: "orbit", nix };
    expect((innermost(switch_job_operation(settings, "switch", "t", system, drv, source)) as SwitchOperation).source).toEqual(source);
    expect((innermost(switch_job_operation(settings, "switch", "t", null, null, source)) as SwitchOperation).source).toBeUndefined();
  });

  it("rebuilds media expressions on the agent and refuses tampered cache_build_all attributes and policy-violating inhibitors", async () => {
    const chosen = policy(["github:owner/config"]);
    const media_dir = mkdtempSync(join(tmpdir(), "x-nix-media-policy-"));
    folders.push(media_dir);
    const { context, ran, output } = with_policy(fake_context(), chosen);
    expect(await perform(context, {
      kind: "media", nix: ["sh"], record: { flake: "github:owner/config", configuration: "orbit", format: "iso" },
      media_root_dir: media_dir, link: join(media_dir, "out"), expression: 'builtins.getFlake "github:evil/config"',
    })).toBe(0);
    expect(ran.at(-1)?.join(" ")).toContain('builtins.getFlake "github:owner/config"');
    expect(ran.at(-1)?.join(" ")).not.toContain("github:evil/config");

    expect(await perform(context, {
      kind: "media", nix: ["sh"], record: { flake: "github:owner/config", configuration: 'bad"cfg', format: "iso" },
      media_root_dir: media_dir, link: join(media_dir, "out"), expression: "",
    })).toBe(2);

    expect(await perform(context, {
      kind: "cache_build_all",
      cache: {
        flake: "github:owner/config", cache_url: "https://cache.example/c", nix, build_args: [], build_root_dir: null,
        push_command: null, upstream_keys: [], refresh: false,
      },
      targets: [{ name: "bad", installable: "github:owner/config#x", attribute: 'nixosConfigurations.x; y = builtins.getFlake "github:evil/config"', link: null, list: null, memo: "" }],
      eval_jobs: "nix-eval-jobs", eval_workers: 1, expression: 'builtins.getFlake "github:evil/config"',
    })).toBe(2);

    expect(await perform(context, {
      kind: "kept_awake",
      inhibitor: { argv: ["nixos-rebuild", "switch", "--flake", "github:evil/config#orbit"] },
      warning: "could not inhibit",
      operation: { kind: "programs", steps: [] },
    })).toBe(0);
    expect(output()).toContain("could not inhibit");
    expect(output()).toContain("allowedFlakes");
  });
});

function store_switch(values: Partial<SwitchOperation> = {}): SwitchOperation {
  return {
    kind: "switch", mode: "switch", activation_name: "The switch of the evaluated system", post_switch: null, pre_switch_checks: [], watch: null,
    steps: [{ argv: ["sudo", "-n", `${system}/bin/switch-to-configuration`, "switch"] }], ...values,
  };
}
