// The cache operations the agent performs, against a scripted program runner rather than a real nix.

import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { cache_build, cache_build_all, cache_check, cache_push, nix_store } from "../src/agent/operations/cache.ts";
import { announce_marker_token, type Context, type ProgramResult, type RunProgram, type StreamUse } from "../src/agent/programs.ts";
import { cache_settings, type CacheSettings } from "../src/server/config.ts";
import { build_operation, check_operation, parse_report, push_operation } from "../src/server/nixos/attic.ts";
import { nix_string, pushed_folder_variable } from "../src/shared/operations.ts";
import type { CacheBuildAllOperation, CacheBuildOperation, CacheCheckOperation, CachePushOperation, CacheSettings as CacheSpec } from "../src/shared/operations.ts";

// The single-run Build all a server from before Build all's per-target Builds sends, which the agent still runs: every
// target evaluated in one expression keyed t0, t1 and so on, with the spec a Build of one target has.
function build_all_operation(settings: CacheSettings): { operation: CacheBuildAllOperation } {
  const check = (check_operation(settings) as { operation: CacheCheckOperation }).operation;
  const cache = (build_operation(settings, check.targets[0]!.name) as { operation: CacheBuildOperation }).operation.cache;
  const entries = check.targets.map((target, index) => `t${index} = flake.${target.attribute};`).join(" ");
  const expression = `let flake = builtins.getFlake ${nix_string(settings.flake)}; in { ${entries} }`;
  return { operation: { kind: "cache_build_all", cache, targets: check.targets, eval_jobs: settings.eval_jobs_bin, eval_workers: settings.eval_workers, expression } };
}

const alpha = `/nix/store/${"a".repeat(32)}-nixos-system-Alpha`;
const beta = `/nix/store/${"b".repeat(32)}-nixos-system-Beta`;
const dep = "/nix/store/dddd-dep";

// ── Harness ──────────────────────────────────────────────────────────────────

type Answer = Partial<ProgramResult> | undefined;

interface Ran {
  context: Context;
  // Every program run, in order.
  calls: string[][];
  output: () => string;
  errors: () => string;
}

const shows = (use: StreamUse) => use === "show" || use === "both";
const keeps = (use: StreamUse) => use === "keep" || use === "both";

// A context whose programs answer from a function of their arguments and stdin.
function scripted(answer: (argv: string[], stdin: string | null) => Answer): Ran {
  const out: string[] = [];
  const err: string[] = [];
  const calls: string[][] = [];
  const program: RunProgram = async (context, argv, options = {}) => {
    calls.push(argv);
    const result = { exit_code: 0, stdout: "", stderr: "", ...evaluating(argv, (asked) => answer(asked, options.stdin ?? null)) };
    const [stdout_use, stderr_use] = [options.stdout ?? "show", options.stderr ?? "show"];
    if (shows(stdout_use)) context.out.write(result.stdout);
    if (shows(stderr_use)) context.err.write(result.stderr);
    return { exit_code: result.exit_code, stdout: keeps(stdout_use) ? result.stdout : "", stderr: keeps(stderr_use) ? result.stderr : "" };
  };
  const context: Context = {
    out: { write: (chunk) => void out.push(String(chunk)) },
    err: { write: (chunk) => void err.push(String(chunk)) },
    signal: new AbortController().signal, own_groups: false, log: false, stdin: null, program,
  };
  return { context, calls, output: () => out.join(""), errors: () => err.join("") };
}

const has = (argv: string[], ...words: string[]) => words.every((word) => argv.includes(word));

// Answers a toplevel's evaluation, `nix path-info --derivation` then the derivation's output, as the test's answer for
// `nix eval --raw` of the same installable says, with each derivation named after its output.
function evaluating(argv: string[], answer: (argv: string[]) => Answer): Answer {
  const at = argv.indexOf("--derivation");
  if (at !== -1 && argv[at - 1] === "path-info") {
    const evaluated = { exit_code: 0, stdout: "", ...answer([...argv.slice(0, at - 1), "eval", "--raw", ...argv.slice(at + 1)]) };
    return evaluated.exit_code === 0 ? { ...evaluated, stdout: `${evaluated.stdout.trim()}.drv` } : evaluated;
  }
  if (has(argv, "--binding", "out")) return { stdout: argv.at(-1)!.replace(/\.drv$/, "") };
  return answer(argv);
}

function settings(values: Record<string, unknown> = {}): CacheSettings {
  return cache_settings({ id: "fleet", flake: "/f", configurations: ["Alpha"], installables: {}, cache_url: "https://cache.example/fleet", nix_bin: "nix", nix_args: [], upstream_keys: [], ...values });
}

function check_of(values: Record<string, unknown> = {}): CacheCheckOperation {
  return (check_operation(settings(values)) as { operation: CacheCheckOperation }).operation;
}

// ── Check ────────────────────────────────────────────────────────────────────

describe("check", () => {
  it("reports targets, failures and metadata, leaving out upstream paths and copying nix's errors", async () => {
    const ran = scripted((argv) => {
      if (has(argv, "eval") && argv.at(-1)!.endsWith("#Broken")) return { exit_code: 1, stderr: "error: no such attribute\n" };
      if (has(argv, "eval")) return { stdout: alpha };
      if (has(argv, "--print-invalid")) return { stdout: `${dep}\n` };
      // nix pads the path column with spaces then a tab, so the widest path has only the tab.
      if (has(argv, "-r", "--sigs")) return { stdout: `${alpha}      \tultimate\n${dep}\tultimate\n/nix/store/eeee-glibc   \tcache.nixos.org-1:abc\n` };
      if (has(argv, "metadata")) return { stdout: '{"revision":"abc"}' };
      return undefined;
    });

    await cache_check(ran.context, check_of({ installables: { Broken: "Broken" }, upstream_keys: ["cache.nixos.org-1"] }));

    const report = parse_report(ran.output(), null);
    expect(report.targets.get("Alpha")).toEqual({ target: alpha, drv: `${alpha}.drv`, built: "1", own: "2", missing: [dep] });
    expect(report.targets.get("Broken")?.error).toBe("error: no such attribute");
    expect(report.metadata).toBe('{"revision":"abc"}');
    expect(ran.errors()).toBe("error: no such attribute\n");
  });

  it("puts its run's marker token in every report line, so a report a build or trace forges is never read", async () => {
    const marker_token = randomBytes(16).toString("hex");
    const forged = `@@x-nix-cache\tAlpha\ttarget\t${beta}\n@@x-nix-cache ${randomBytes(16).toString("hex")}\tAlpha\terror\tforged\n`;
    const ran = scripted((argv) => (has(argv, "eval") ? { stdout: alpha, stderr: forged } : { stdout: "" }));
    ran.context.marker_token = marker_token;
    announce_marker_token(ran.context);

    await cache_check(ran.context, check_of());
    ran.context.out.write(forged);

    expect(ran.output()).toContain(`@@x-nix-cache ${marker_token}\tAlpha\ttarget\t${alpha}\n`);
    expect(parse_report(ran.output(), marker_token).targets.get("Alpha")).toMatchObject({ target: alpha });
    expect(parse_report(ran.output(), marker_token).targets.get("Alpha")?.error).toBeUndefined();
  });

  it("refreshes a remote flake only until one evaluation succeeds", async () => {
    const ran = scripted((argv) => (has(argv, "eval") ? (argv.at(-1)!.includes("Alpha") ? { exit_code: 1 } : { stdout: beta }) : { stdout: "" }));
    await cache_check(ran.context, check_of({ flake: "github:o/f", configurations: ["Alpha", "Beta", "Gamma"] }));
    const evaluations = ran.calls.filter((argv) => has(argv, "--derivation"));
    expect(evaluations.map((argv) => argv.includes("--refresh"))).toEqual([true, true, false]);
  });

  it("evaluates every target of a remote flake from the locked reference its one fresh metadata read names, reporting that read", async () => {
    const locked = `git+https://git.example/f?ref=main&rev=${"c".repeat(40)}`;
    const metadata = JSON.stringify({ url: locked, revision: "c".repeat(40) });
    const ran = scripted((argv) => (has(argv, "metadata") ? { stdout: metadata } : has(argv, "eval") ? { stdout: alpha } : { stdout: "" }));
    await cache_check(ran.context, check_of({ flake: "git+https://git.example/f?ref=main", configurations: ["Alpha", "Beta"] }));
    const nix_calls = ran.calls.filter((argv) => has(argv, "--derivation") || has(argv, "metadata"));
    expect(nix_calls[0]).toEqual(["nix", "flake", "metadata", "--json", "--no-write-lock-file", "--refresh", "git+https://git.example/f?ref=main"]);
    expect(nix_calls.slice(1).map((argv) => argv.at(-1))).toEqual([
      `${locked}#nixosConfigurations."Alpha".config.system.build.toplevel`, `${locked}#nixosConfigurations."Beta".config.system.build.toplevel`,
    ]);
    expect(nix_calls.slice(1).some((argv) => argv.includes("--refresh"))).toBe(false);
    expect(parse_report(ran.output(), null).metadata).toBe(metadata);
  });

  it("asks the nix-store beside nix, and fails a check the cache did not answer", async () => {
    expect(nix_store({ nix: ["/nix/store/aaaa-nix-2.35/bin/nix", "-v"] } as CacheSpec)).toBe("/nix/store/aaaa-nix-2.35/bin/nix-store");

    const ran = scripted((argv) => (has(argv, "eval") ? { stdout: alpha } : has(argv, "--print-invalid") ? { exit_code: 1, stderr: "unable to download" } : { exit_code: 1 }));
    await cache_check(ran.context, check_of());
    expect(parse_report(ran.output(), null).targets.get("Alpha")?.cache_error).toBe("unable to download");
    expect(ran.calls.find((argv) => has(argv, "--print-invalid"))).toEqual([
      "nix-store", "--option", "narinfo-cache-negative-ttl", "0", "--store", "https://cache.example/fleet", "--check-validity", "--print-invalid", alpha,
    ]);
  });
});

// ── Kept only in the cache ───────────────────────────────────────────────────

describe("parallel check", () => {
  it("evaluates up to eval_workers targets at once and reports every one", async () => {
    const ran = scripted((argv) => {
      if (has(argv, "eval")) return { stdout: argv.at(-1)!.includes("Beta") ? beta : alpha };
      if (has(argv, "-r")) return { stdout: `${alpha}\n` };
      return undefined;
    });
    let running = 0;
    let most = 0;
    const program = ran.context.program;
    ran.context.program = async (context, argv, options) => {
      const evaluating = argv.includes("--derivation") || argv.includes("eval");
      if (evaluating) most = Math.max(most, ++running);
      try {
        if (evaluating) await new Promise((resolve) => setTimeout(resolve, 10));
        return await program(context, argv, options);
      } finally {
        if (evaluating) running--;
      }
    };
    await cache_check(ran.context, check_of({ configurations: ["Alpha", "Beta", "Gamma"], eval_workers: 2 }));
    expect(most).toBe(2);
    const report = parse_report(ran.output(), null);
    expect([...report.targets.keys()].sort()).toEqual(["Alpha", "Beta", "Gamma"]);
    expect(report.targets.get("Beta")?.target).toBe(beta);
  });
});

describe("kept only in the cache", () => {
  async function check_alpha(local: boolean, missing = "", link_to: string | null = alpha, list: string | null = null) {
    const folder = mkdtempSync(join(tmpdir(), "x-nix-cache-"));
    const link = join(folder, "alpha");
    if (link_to !== null) symlinkSync(link_to, link);
    if (list !== null) writeFileSync(`${link}.closure`, list);
    const ran = scripted((argv) => {
      if (has(argv, "eval")) return { stdout: alpha };
      if (has(argv, "--print-invalid")) return { stdout: missing ? `${missing}\n` : "" };
      if (has(argv, "-r")) return { stdout: `${alpha}\n${dep}\n` };
      if (has(argv, "path-info")) return { exit_code: local ? 0 : 1 };
      return undefined;
    });
    await cache_check(ran.context, check_of({ build_root_dir: folder, build_links: { Alpha: "alpha" }, drop_pushed: ["Alpha"] }));
    return { facts: parse_report(ran.output(), null).targets.get("Alpha")!, link, list_file: `${link}.closure` };
  }

  it("drops a fully pushed root once its closure list is written", async () => {
    const { facts, link, list_file } = await check_alpha(true);
    expect(facts.dropped).toBe("1");
    expect(lstatSync(link, { throwIfNoEntry: false })).toBeUndefined();
    expect(readFileSync(list_file, "utf8")).toBe(`${alpha}\n${alpha}\n${dep}\n`);
  });

  it("keeps a root with missing paths, or one for another closure", async () => {
    const missing = await check_alpha(true, dep);
    expect(missing.facts.dropped).toBeUndefined();
    expect(lstatSync(missing.link).isSymbolicLink()).toBe(true);
    expect(existsSync(missing.list_file)).toBe(false);

    const other = await check_alpha(true, "", beta);
    expect(other.facts.dropped).toBeUndefined();
    expect(lstatSync(other.link).isSymbolicLink()).toBe(true);
  });

  it("judges a dropped target by its list, and an older list counts for nothing", async () => {
    const dropped = await check_alpha(false, dep, null, `${alpha}\n${alpha}\n${dep}\n`);
    expect(dropped.facts).toEqual({ target: alpha, drv: `${alpha}.drv`, built: "1", local: "0", own: "2", missing: [dep] });

    const older = await check_alpha(false, "", null, `${beta}\n${beta}\n`);
    expect(older.facts.built).toBe("0");
    expect(older.facts.local).toBeUndefined();
  });
});

describe("remembered closures", () => {
  const dep2 = "/nix/store/ffff-dep2";

  // Checks Alpha with a pushed folder, evaluating to `out` with the closure `closure`, the cache lacking `missing`.
  async function check_with(folder: string, out: string, closure: string[], missing: string[] = []) {
    const ran = scripted((argv) => {
      if (has(argv, "eval")) return { stdout: out };
      if (has(argv, "--print-invalid")) return { stdout: missing.filter((path) => argv.includes(path)).map((path) => `${path}\n`).join("") };
      if (has(argv, "-r")) return { stdout: closure.map((path) => `${path}\n`).join("") };
      if (has(argv, "path-info")) return { exit_code: 0 };
      return undefined;
    });
    const before = process.env[pushed_folder_variable];
    process.env[pushed_folder_variable] = folder;
    try {
      await cache_check(ran.context, check_of());
    } finally {
      if (before === undefined) delete process.env[pushed_folder_variable];
      else process.env[pushed_folder_variable] = before;
    }
    const asked = ran.calls.find((argv) => argv.includes("--print-invalid"));
    return { facts: parse_report(ran.output(), null).targets.get("Alpha")!, calls: ran.calls, asked: asked?.slice(asked.indexOf("--print-invalid") + 1) ?? null };
  }

  it("asks nothing about a closure the cache held all of at the last check", async () => {
    const folder = mkdtempSync(join(tmpdir(), "x-nix-pushed-"));
    const first = await check_with(folder, alpha, [alpha, dep]);
    expect(first.asked).toEqual([alpha, dep]);

    const again = await check_with(folder, alpha, [alpha, dep]);
    expect(again.asked).toBeNull();
    expect(again.calls.some((argv) => argv.includes("-r"))).toBe(false);
    expect(again.facts).toEqual({ target: alpha, drv: `${alpha}.drv`, built: "1", own: "2", missing: [] });
  });

  it("asks only about the paths a changed closure adds", async () => {
    const folder = mkdtempSync(join(tmpdir(), "x-nix-pushed-"));
    await check_with(folder, alpha, [alpha, dep]);
    const changed = await check_with(folder, beta, [beta, dep, dep2], [dep2]);
    expect(changed.asked).toEqual([beta, dep2]);
    expect(changed.facts.missing).toEqual([dep2]);
  });

  it("remembers nothing while paths are missing, and asks about the whole closure after a day", async () => {
    const folder = mkdtempSync(join(tmpdir(), "x-nix-pushed-"));
    await check_with(folder, alpha, [alpha, dep], [dep]);
    expect(existsSync(join(folder, "fleet-Alpha"))).toBe(false);

    writeFileSync(join(folder, "fleet-Alpha"), `${alpha}\n${Math.floor(Date.now() / 1000) - 2 * 24 * 60 * 60}\n${alpha}\n${dep}\n`);
    const stale = await check_with(folder, alpha, [alpha, dep]);
    expect(stale.asked).toEqual([alpha, dep]);
  });
});

// ── Build and push ───────────────────────────────────────────────────────────

describe("build and push", () => {
  const quiet = (build: Answer, push: Answer = undefined) => scripted((argv) => {
    if (argv[0] === "/bin/sh") return push;
    if (has(argv, "build")) return build;
    if (has(argv, "--print-invalid")) return { stdout: "" };
    if (has(argv, "-r")) return { stdout: alpha };
    return undefined;
  });

  it("builds the evaluated derivation directly when present in the store", async () => {
    const drv = `${alpha}.drv`;
    const ran = quiet({ stdout: `${alpha}\n` });
    const op = build_operation(settings({ build_args: [] }), "Alpha", drv).operation as CacheBuildOperation;
    expect(await cache_build(ran.context, op)).toBe(0);
    const build_call = ran.calls.find((argv) => argv.includes("build"));
    expect(build_call).toContain(`${drv}^*`);
    expect(build_call).not.toContain("--refresh");
    expect(ran.output()).toContain(`Building ${drv}, the derivation the evaluation named`);
  });

  it("report the built target, keeping a failed build's status", async () => {
    const ran = quiet({ exit_code: 1, stdout: `${alpha}\n` });
    expect(await cache_build(ran.context, (build_operation(settings({ build_args: [] }), "Alpha").operation as CacheBuildOperation))).toBe(1);
    expect(parse_report(ran.output(), null).targets.get("Alpha")).toEqual({ target: alpha, built: "1", own: "1", missing: [] });
  });

  it("push what a build made before reporting, and fail the build when the push fails", async () => {
    const ran = quiet({ stdout: `${alpha}\n` }, { exit_code: 1 });
    expect(await cache_build(ran.context, (build_operation(settings({ push_command: "attic push fleet" }), "Alpha").operation as CacheBuildOperation))).toBe(1);
    expect(ran.calls).toContainEqual(["/bin/sh", "-c", 'attic push fleet "$1"', "x-nix-push", alpha]);
    expect(parse_report(ran.output(), null).targets.get("Alpha")?.target).toBe(alpha);
  });

  it("push nothing when the build failed", async () => {
    const ran = quiet({ exit_code: 1 });
    expect(await cache_build(ran.context, (build_operation(settings({ push_command: "attic push fleet" }), "Alpha").operation as CacheBuildOperation))).toBe(1);
    expect(ran.calls.some((argv) => argv[0] === "/bin/sh")).toBe(false);
  });

  it("push the row's store path, the push's status being the run's", async () => {
    const ran = quiet(undefined, { exit_code: 2 });
    expect(await cache_push(ran.context, (push_operation(settings({ push_command: "attic push fleet" }), "Alpha", alpha).operation as CachePushOperation))).toBe(2);
    expect(ran.calls[0]).toEqual(["/bin/sh", "-c", 'attic push fleet "$1"', "x-nix-push", alpha]);
    expect(parse_report(ran.output(), null).targets.get("Alpha")?.target).toBe(alpha);
  });
});

// ── Build all ────────────────────────────────────────────────────────────────

describe("build all", () => {
  // A nix-eval-jobs that notes its arguments and prints these lines.
  function fake_eval_jobs(lines: string[]): { program: string; folder: string } {
    const folder = mkdtempSync(join(tmpdir(), "x-nix-eval-jobs-"));
    const program = join(folder, "nix-eval-jobs");
    writeFileSync(program, `#!/bin/sh\nprintf '%s\\n' "$*" > '${join(folder, "eval-args")}'\ncat <<'END'\n${lines.join("\n")}\nEND\n`);
    chmodSync(program, 0o755);
    return { program, folder };
  }

  const builds_and_inspects = (push: Answer = undefined) => scripted((argv) => {
    if (argv[0] === "/bin/sh") return push;
    if (has(argv, "build")) return argv.some((word) => word.includes("bad")) ? { exit_code: 1, stderr: "error: builder failed\n" } : undefined;
    if (has(argv, "--print-invalid")) return { stdout: "" };
    if (has(argv, "-r")) return { stdout: alpha };
    if (has(argv, "path-info")) return { exit_code: argv.includes(alpha) ? 0 : 1 };
    return undefined;
  });

  it("builds each evaluated target, reports how each ended and checks it", async () => {
    const { program, folder } = fake_eval_jobs([
      `{"attr":"t0","attrPath":["t0"],"drvPath":"/nix/store/aaaa-alpha.drv","name":"alpha","outputs":{"out":"${alpha}"},"system":"x86_64-linux"}`,
      `{"attr":"t1","attrPath":["t1"],"drvPath":"/nix/store/bbbb-bad.drv","name":"beta","outputs":{"out":"${beta}"},"system":"x86_64-linux"}`,
      `{"attr":"t2","attrPath":["t2"],"error":"error: attribute 'x' missing\\n at flake.nix:3"}`,
    ]);
    const ran = builds_and_inspects();
    const operation = (build_all_operation(settings({ build_args: [], configurations: ["Alpha", "Beta"], installables: { Broken: "x" }, eval_jobs_bin: program })).operation as CacheBuildAllOperation);

    expect(await cache_build_all(ran.context, operation)).toBe(1);

    const report = parse_report(ran.output(), null);
    expect(report.targets.get("Alpha")).toMatchObject({ build: "ok", target: alpha, built: "1" });
    expect(report.targets.get("Beta")).toMatchObject({ build: "failed", target: beta, built: "0" });
    expect(report.targets.get("Broken")).toMatchObject({ build: "eval_failed", error: "error: attribute 'x' missing  at flake.nix:3" });
    expect(report.targets.get("Alpha")?.build_seconds).toMatch(/^\d+$/);
    expect(ran.output()).toContain(`Alpha: evaluated, building ${alpha}`);
    expect(ran.calls).toContainEqual(["nix", "build", "--no-link", "--log-format", "internal-json", "-v", "/nix/store/aaaa-alpha.drv^*"]);
    expect(readFileSync(join(folder, "eval-args"), "utf8")).toContain("--impure --workers 4 --gc-roots-dir");
  });

  it("pushes each target it built, and fails a target whose push fails", async () => {
    const { program } = fake_eval_jobs([`{"attr":"t0","drvPath":"/nix/store/aaaa-alpha.drv","outputs":{"out":"${alpha}"}}`]);
    const ran = builds_and_inspects({ exit_code: 1 });
    await cache_build_all(ran.context, (build_all_operation(settings({ build_args: [], push_command: "false", eval_jobs_bin: program })).operation as CacheBuildAllOperation));
    expect(parse_report(ran.output(), null).targets.get("Alpha")?.build).toBe("push_failed");
  });

  it("says why it could not take an evaluated job, rather than dropping it", async () => {
    // An error that is not text, as no nix-eval-jobs sends, makes taking the job throw.
    const { program } = fake_eval_jobs([`{"attr":"t0","error":{"msg":"odd"}}`]);
    const ran = builds_and_inspects();
    const operation = (build_all_operation(settings({ build_args: [], configurations: ["Alpha"], eval_jobs_bin: program })).operation as CacheBuildAllOperation);

    expect(await cache_build_all(ran.context, operation)).toBe(1);

    expect(ran.errors()).toMatch(/Could not take the evaluated job "t0": .*replace/);
  });

  it("fails a target whose build throws, while the others go on", async () => {
    const { program } = fake_eval_jobs([
      `{"attr":"t0","drvPath":"/nix/store/aaaa-bad.drv","outputs":{"out":"${beta}"}}`,
      `{"attr":"t1","drvPath":"/nix/store/bbbb-alpha.drv","outputs":{"out":"${alpha}"}}`,
    ]);
    const ran = builds_and_inspects();
    const program_of = ran.context.program;
    ran.context.program = (context, argv, options) => (has(argv, "build") && argv.some((word) => word.includes("bad")) ? Promise.reject(new Error("spawn nix ENOENT")) : program_of(context, argv, options));
    const operation = (build_all_operation(settings({ build_args: [], configurations: ["Beta", "Alpha"], eval_jobs_bin: program })).operation as CacheBuildAllOperation);

    expect(await cache_build_all(ran.context, operation)).toBe(1);

    const report = parse_report(ran.output(), null);
    expect(report.targets.get("Beta")?.build).toBe("failed");
    expect(report.targets.get("Alpha")?.build).toBe("ok");
    expect(ran.output()).toContain("Beta: failed: spawn nix ENOENT");
  });

  it("fetches a remote flake's inputs once and evaluates the revision it locked", async () => {
    const { program, folder } = fake_eval_jobs([]);
    const locked = "github:o/f/0123456789abcdef0123456789abcdef01234567?narHash=sha256-x";
    const ran = scripted((argv) => (has(argv, "metadata", "--refresh", "github:o/f") ? { stdout: JSON.stringify({ url: locked }) } : undefined));
    await cache_build_all(ran.context, (build_all_operation(settings({ flake: "github:o/f", eval_jobs_bin: program })).operation as CacheBuildAllOperation));
    expect(ran.calls).toContainEqual(["nix", "flake", "archive", "--no-write-lock-file", locked]);
    const args = readFileSync(join(folder, "eval-args"), "utf8");
    expect(args).toContain(`builtins.getFlake "${locked}"`);
    expect(args).not.toContain("tarball-ttl");
  });

  it("hands nix-eval-jobs the flake as it was when its metadata cannot be read", async () => {
    const { program, folder } = fake_eval_jobs([]);
    const ran = scripted((argv) => (has(argv, "flake") ? { exit_code: 1, stderr: "error: unable to download\n" } : undefined));
    await cache_build_all(ran.context, (build_all_operation(settings({ flake: "github:o/f", eval_jobs_bin: program })).operation as CacheBuildAllOperation));
    const args = readFileSync(join(folder, "eval-args"), "utf8");
    expect(args).toContain('builtins.getFlake "github:o/f"');
    expect(args).toContain("--option tarball-ttl 0");
    expect(ran.errors()).toContain("Could not fetch the flake's inputs ahead of evaluation");
  });

  it("says plainly when nix-eval-jobs is missing", async () => {
    const ran = builds_and_inspects();
    expect(await cache_build_all(ran.context, (build_all_operation(settings({ eval_jobs_bin: "/nonexistent/nix-eval-jobs" })).operation as CacheBuildAllOperation))).toBe(127);
    expect(ran.errors()).toContain("/nonexistent/nix-eval-jobs is not installed on this host");
  });
});
