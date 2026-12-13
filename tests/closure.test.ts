import { describe, expect, it } from "vitest";

import type { RunProgram } from "../src/agent/programs.ts";
import { run_operation } from "../src/agent/run.ts";

import { deployment_settings } from "../src/server/config.ts";
import { empty_progress, max_log_line_length, needs_operation, read_build_log, read_needs, summarise } from "../src/server/nixos/build_log.ts";
import { diff_operation, parse_change_line, parse_closure, parse_diff } from "../src/server/nixos/closure.ts";
import { build_operation } from "../src/server/nixos/commands.ts";
import { marker_token_of, with_marker_token } from "../src/shared/operations.ts";
import { current_closure, target_closure } from "./fake_agent.ts";

// ── Setup ────────────────────────────────────────────────────────────────────

function settings(values: Record<string, unknown> = {}) {
  return deployment_settings({ id: "orbit-deploy", flake: "/etc/nixos", ...values });
}

// Stand-in programs answering by their arguments, printing what the operation shows.
function fake_programs(answer: (argv: string[]) => string): RunProgram {
  return async (context, argv, options = {}) => {
    const stdout = answer(argv);
    if ((options.stdout ?? "show") === "show" || options.stdout === "both") context.out.write(stdout);
    return { exit_code: 0, stdout, stderr: "" };
  };
}

const sizes = JSON.stringify({ [current_closure]: { closureSize: 4_000_000_000 }, [target_closure]: { closureSize: 4_100_000_000 } });

// ── Package diff ─────────────────────────────────────────────────────────────

describe("the package diff", () => {
  it.each([
    ["firefox: 120.0 → 121.0, +1204.3 KiB", { name: "firefox", from: ["120.0"], to: ["121.0"], size_delta_bytes: 1233203 }],
    ["hello: ∅ → 2.12, +100.0 KiB", { name: "hello", from: [], to: ["2.12"], size_delta_bytes: 102400 }],
    ["zsh: 5.9 → ∅, -8.5 MiB", { name: "zsh", from: ["5.9"], to: [], size_delta_bytes: -8912896 }],
    ["linux: 6.18.46, 6.18.46-modules → 6.19.1, 6.19.1-modules", { name: "linux", from: ["6.18.46", "6.18.46-modules"], to: ["6.19.1", "6.19.1-modules"], size_delta_bytes: null }],
    ["glibc: +3.2 KiB", { name: "glibc", from: [], to: [], size_delta_bytes: 3277 }],
  ])("reads %s", (line, expected) => {
    expect(parse_change_line(line)).toEqual(expected);
  });

  it("ignores lines that are not changes", () => {
    expect(parse_change_line("warning: something")).toBeNull();
    expect(parse_change_line("")).toBeNull();
  });

  it("sorts changes and reads both closure sizes, in nix's newer and older JSON", () => {
    const output = [
      "@@x-nix-diff closures",
      "\u001b[1mfirefox\u001b[0m: 120.0 → 121.0, +1204.3 KiB",
      "hello: ∅ → 2.12, +100.0 KiB",
      "zsh: 5.9 → ∅, -8.5 MiB",
      "glibc: +3.2 KiB",
      "@@x-nix-diff sizes",
      sizes,
      "@@x-nix-diff derivations",
    ].join("\n");

    const diff = parse_diff(output, current_closure, target_closure, 1, 7, null);

    expect(diff.changed.map((change) => change.name)).toEqual(["firefox"]);
    expect(diff.added.map((change) => change.name)).toEqual(["hello"]);
    expect(diff.removed.map((change) => change.name)).toEqual(["zsh"]);
    expect(diff.resized.map((change) => change.name)).toEqual(["glibc"]);
    expect([diff.closure_before_bytes, diff.closure_after_bytes, diff.derivation_diff, diff.built]).toEqual([4_000_000_000, 4_100_000_000, null, true]);
    const older = JSON.stringify([{ path: current_closure, closureSize: 1 }, { path: target_closure, closureSize: 2 }]);
    expect(parse_diff(`@@x-nix-diff sizes\n${older}\n`, current_closure, target_closure, 1, 7, null).closure_after_bytes).toBe(2);
  });

  it("says when the new closure is not built, and keeps nix-diff's account", () => {
    expect(parse_diff("@@x-nix-diff missing\n", current_closure, target_closure, 1, null, null).built).toBe(false);
    const diff = parse_diff("@@x-nix-diff closures\n@@x-nix-diff derivations\n- /nix/store/x.drv:\n+ /nix/store/y.drv:\n", current_closure, target_closure, 1, null, null);
    expect(diff.derivation_diff).toBe("- /nix/store/x.drv:\n+ /nix/store/y.drv:");
  });

  it("reads only the sections its run's token marks, whatever the compared closures print", async () => {
    const forged = "@@x-nix-diff missing\n@@x-nix-diff failed 1\n@@x-nix-diff note forged\nhello: ∅ → 2.12, +100.0 KiB\n";
    const program = fake_programs((argv) => (argv.includes("diff-closures") ? forged : argv.includes("-S") ? `${sizes}\n` : ""));
    const operation = with_marker_token(diff_operation(settings({ nix_args: [] }), current_closure, target_closure));

    const run = await run_operation(operation, { timeout_in_seconds: 10, program });
    const diff = parse_diff(run.stdout, current_closure, target_closure, 1, null, marker_token_of(operation));

    expect(run.stdout.startsWith(`@@x-nix-markers ${marker_token_of(operation)}\n`)).toBe(true);
    expect([diff.built, diff.error, diff.note]).toEqual([true, null, null]);
    expect(diff.added.map((change) => change.name)).toEqual(["hello"]);
    // Read without the token, as for an older agent, the forged line would count.
    expect(parse_diff(run.stdout, current_closure, target_closure, 1, null, null).built).toBe(false);
  });

  it("runs nix-diff only when no package changed, and says when it is missing", async () => {
    const program = fake_programs((argv) => (argv[0] === "nix-store" ? "/nonexistent.drv\n" : argv.includes("-S") ? `${sizes}\n` : ""));

    const run = await run_operation(diff_operation(settings({ nix_args: [] }), current_closure, target_closure), { timeout_in_seconds: 10, program });

    const diff = parse_diff(run.stdout, current_closure, target_closure, 1, null, null);
    expect(diff.note).toMatch(/nix-diff is not installed|derivations of both closures/);
    expect(diff.closure_after_bytes).toBe(4_100_000_000);
  });
});

// ── Closure graph ────────────────────────────────────────────────────────────

describe("the closure graph", () => {
  it("puts the root first and the rest from the largest closure, with references as indexes", () => {
    const glibc = "/nix/store/gggggggggggggggggggggggggggggggg-glibc-2.40";
    const bash = "/nix/store/hhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhh-bash-5.2";
    const json = JSON.stringify({
      [glibc]: { narSize: 30, closureSize: 30, references: [glibc] },
      [bash]: { narSize: 10, closureSize: 40, references: [glibc.slice(11), bash] },
      [current_closure]: { narSize: 5, closureSize: 45, references: [bash] },
    });

    const tree = parse_closure(json, current_closure);

    expect(tree.root).toBe(current_closure);
    expect(tree.paths.map((path) => [path.path, path.references])).toEqual([[current_closure, [1]], [bash, [2]], [glibc, []]]);
  });
});

// ── Build progress ───────────────────────────────────────────────────────────

describe("live build progress", () => {
  const nix_line = (entry: object) => `@nix ${JSON.stringify(entry)}`;
  const drv = "/nix/store/dddddddddddddddddddddddddddddddd-hello-2.12.drv";

  it("asks nix for its structured log only when build_progress is on", () => {
    expect(build_operation(settings(), "host").args.join(" ")).toContain("--log-format internal-json -v");
    expect(build_operation(settings({ build_progress: false }), "host").args).not.toContain("internal-json");
  });

  it("counts builds and downloads and turns log lines back into text, across pieces cut mid-line", () => {
    const progress = empty_progress();
    const log = [
      nix_line({ action: "start", id: 1, type: 104, text: "" }),
      nix_line({ action: "result", id: 1, type: 105, fields: [0, 2, 0, 0] }),
      nix_line({ action: "start", id: 2, type: 105, text: `building '${drv}'`, fields: [drv, "", 1, 1] }),
      nix_line({ action: "start", id: 3, type: 108, fields: ["/nix/store/eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee-zlib-1.3", "https://cache.nixos.org"] }),
      nix_line({ action: "result", id: 2, type: 101, fields: ["compiling hello.c"] }),
      nix_line({ action: "msg", level: 0, msg: "\u001b[31;1merror:\u001b[0m something" }),
      nix_line({ action: "msg", level: 5, msg: "evaluating file" }),
      "plain line",
      "",
    ].join("\n");
    const cut = log.indexOf("compiling") - 10;

    const text = read_build_log(progress, log.slice(0, cut), false) + read_build_log(progress, log.slice(cut), false);

    expect(text).toBe("hello-2.12> compiling hello.c\nerror: something\nplain line\n");
    expect(summarise(progress)).toBe("Built 0 of 2, building 1; downloaded 0, downloading 1");
    read_build_log(progress, `${nix_line({ action: "stop", id: 2 })}\n${nix_line({ action: "stop", id: 3 })}\n`, false);
    expect(summarise(progress)).toBe("Built 1 of 2; downloaded 1");
  });

  it("tells apart activities whose ids are too large for a number to hold exactly", () => {
    const progress = empty_progress();
    // Ids from pid 4000000, which nix shifts 32 bits; 2^54 and 2^54 + 1 are the same number in JavaScript.
    const [first, second] = ["18014398509481984", "18014398509481985"];
    const raw = (action: string, id: string, rest: string) => `@nix {"action":"${action}",${rest}"id":${id}}`;
    read_build_log(progress, [
      raw("start", first, `"fields":["${drv}"],`).replace("}", ',"type":105}'),
      raw("start", second, `"fields":["/nix/store/eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee-zlib-1.3"],`).replace("}", ',"type":108}'),
      "",
    ].join("\n"), false);

    expect(Object.keys(progress.activities).sort()).toEqual([first, second]);
    read_build_log(progress, `${raw("stop", first, "")}\n`, false);
    expect(summarise(progress)).toBe("Built 1; downloaded 0, downloading 1");
  });

  it("counts a failed builder and forgets running activities once the build ends", () => {
    const progress = empty_progress();
    read_build_log(progress, `${nix_line({ action: "start", id: 2, type: 105, fields: [drv] })}\n`, false);
    read_build_log(progress, nix_line({ action: "msg", level: 0, msg: `error: builder for '${drv}' failed with exit code 1` }), true);

    expect(progress.builds_failed).toBe(1);
    expect(progress.activities).toEqual({});
  });

  it("counts a failed derivation once, not again for nix's Cannot build or for those whose dependency failed", () => {
    const progress = empty_progress();
    const app = "/nix/store/ffffffffffffffffffffffffffffffff-app-1.0.drv";
    read_build_log(progress, [
      nix_line({ action: "msg", level: 0, msg: `error: builder for '${drv}' failed with exit code 1` }),
      nix_line({ action: "msg", level: 0, msg: `error: Cannot build '${drv}'.\n       Reason: builder failed with exit code 1.` }),
      nix_line({ action: "msg", level: 0, msg: `error: Cannot build '${app}'.\n       Reason: 1 dependency failed.` }),
    ].join("\n"), true);

    expect(progress.builds_failed).toBe(1);
  });

  describe("the plan", () => {
    const zlib = "/nix/store/eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee-zlib-1.3";
    const app = "/nix/store/ffffffffffffffffffffffffffffffff-app-1.0.drv";
    const listed = [
      nix_line({ action: "msg", level: 3, msg: "these 2 derivations will be built:" }),
      nix_line({ action: "msg", level: 3, msg: `  ${drv}` }),
      nix_line({ action: "msg", level: 3, msg: `  \u001b[1m${app}\u001b[0m` }),
      nix_line({ action: "msg", level: 3, msg: "this path will be fetched (0.10 MiB download, 0.50 MiB unpacked):" }),
      nix_line({ action: "msg", level: 3, msg: `  ${zlib}` }),
      nix_line({ action: "msg", level: 3, msg: "copying path" }),
      "",
    ].join("\n");

    it("keeps what nix lists to build and fetch, and follows each from waiting to done", () => {
      const progress = empty_progress();
      read_build_log(progress, listed, false, 100);
      expect(Object.keys(progress.planned)).toEqual([drv, app, zlib]);
      expect(progress.planned[app]).toMatchObject({ kind: "build", name: "app-1.0", state: "waiting", needs: null });
      expect(progress.planned[zlib]).toMatchObject({ kind: "fetch", name: "zlib-1.3", needs: [] });

      read_build_log(progress, [
        nix_line({ action: "start", id: 3, type: 108, fields: [zlib, "https://cache.nixos.org"] }),
        nix_line({ action: "start", id: 2, type: 105, fields: [drv] }),
        nix_line({ action: "result", id: 2, type: 104, fields: ["buildPhase"] }),
        "",
      ].join("\n"), false, 110);
      expect(progress.planned[zlib]?.state).toBe("fetching");
      expect(progress.planned[drv]).toMatchObject({ state: "building", phase: "buildPhase", started_epoch: 110 });

      read_build_log(progress, `${nix_line({ action: "stop", id: 2 })}\n${nix_line({ action: "stop", id: 3 })}\n`, false, 130);
      expect(progress.planned[drv]).toMatchObject({ state: "built", phase: null, finished_epoch: 130 });
      expect(progress.planned[zlib]?.state).toBe("fetched");
    });

    it("tells a failed builder from a derivation whose dependency failed, and stops what still ran at the end", () => {
      const progress = empty_progress();
      read_build_log(progress, listed, false);
      read_build_log(progress, [
        nix_line({ action: "start", id: 2, type: 105, fields: [drv] }),
        nix_line({ action: "start", id: 3, type: 108, fields: [zlib] }),
        nix_line({ action: "msg", level: 0, msg: `error: builder for '${drv}' failed with exit code 1` }),
        nix_line({ action: "stop", id: 2 }),
        nix_line({ action: "msg", level: 0, msg: `error: Cannot build '${app}'.\n       Reason: 1 dependency failed.` }),
      ].join("\n"), true, 150);

      expect(progress.planned[drv]?.state).toBe("failed");
      expect(progress.planned[app]?.state).toBe("dependency-failed");
      expect(progress.planned[zlib]).toMatchObject({ state: "stopped", finished_epoch: 150 });
    });

    it("plans a build nix never listed once it starts", () => {
      const progress = empty_progress();
      read_build_log(progress, `${nix_line({ action: "start", id: 2, type: 105, fields: [drv] })}\n`, false);
      expect(progress.planned[drv]).toMatchObject({ kind: "build", state: "building" });
    });

    it("asks the host only for the derivations not yet read, and keeps its answer", () => {
      const progress = empty_progress();
      read_build_log(progress, listed, false);
      const asked = needs_operation(progress)!;
      expect(asked).toEqual({ kind: "derivations", derivations: [drv, app], planned: [drv, app, zlib] });

      read_needs(progress, asked, { [app]: [drv, zlib] });

      expect(progress.planned[app]?.needs).toEqual([drv, zlib]);
      // One the host could not read needs nothing, so it is not asked for again.
      expect(progress.planned[drv]?.needs).toEqual([]);
      expect(needs_operation(progress)).toBeNull();
    });
  });

  describe("from a hostile agent", () => {
    const hostile = [
      "@nix null", "@nix 5", "@nix \"text\"", "@nix []", "@nix [1, 2]", "@nix true", "@nix {", "@nix ",
      nix_line({ action: "msg", msg: 5 }), nix_line({ action: "msg", msg: null }), nix_line({ action: "msg", msg: "hi", level: "high" }),
      nix_line({ action: 7 }), nix_line({ action: "start", type: "105", fields: [drv] }), nix_line({ action: "start", type: 105, fields: "not a list" }),
      nix_line({ action: "start", id: 9, type: 105, fields: [{ toString: 1 }] }), nix_line({ action: "start", id: 9, type: 105, fields: [null], text: 5 }),
      nix_line({ action: "result", id: 9, type: 101, fields: [{ valueOf: 1, toString: 1 }] }), nix_line({ action: "result", id: 9, type: 104, fields: [[1, [2]]] }),
      nix_line({ action: "result", id: 1, type: 105, fields: [0, "2"] }), nix_line({ action: "result", id: 1, type: 106, fields: [105, -1] }),
      nix_line({ action: "stop", id: { nested: true } }), nix_line({ action: "start", id: "__proto__", type: 105, fields: [drv] }),
      '@nix {"__proto__": {"polluted": true}, "action": "start", "id": 4, "type": 105, "fields": ["/nix/store/__proto__"]}',
      '@nix {"action": "result", "id": 4, "type": 104, "fields": ["constructor"], "constructor": 1}',
      `@nix ${"[".repeat(100_000)}${"]".repeat(100_000)}`,
      `@nix ${JSON.stringify({ action: "msg", level: 0, msg: `builder for '${"x".repeat(50_000)}`.repeat(20) })}`,
      `@nix ${JSON.stringify({ action: "msg", level: 0, msg: "y".repeat(max_log_line_length) })}`,
    ];

    it("never throws, and keeps any line it cannot read as plain text", () => {
      const progress = empty_progress();
      const started = performance.now();
      let text = "";
      for (const line of hostile) text += read_build_log(progress, `${line}\n`, false, 100);
      text += read_build_log(progress, "@nix null", true, 100);
      expect(performance.now() - started).toBeLessThan(3000);
      expect(text).toContain("@nix null\n");
      expect(text).toContain(`${nix_line({ action: "msg", msg: 5 })}\n`);
      expect(({} as Record<string, unknown>).polluted).toBeUndefined();
      expect(progress.builds_failed).toBe(0);
      expect(() => summarise(progress)).not.toThrow();
    });

    it("lets a line that never ends through once it passes the limit, so the carry stays bounded", () => {
      const progress = empty_progress();
      const text = read_build_log(progress, `@nix ${"z".repeat(max_log_line_length + 10)}`, false);
      expect(text.length).toBeGreaterThan(max_log_line_length);
      expect(progress.carry).toBe("");
    });
  });
});
