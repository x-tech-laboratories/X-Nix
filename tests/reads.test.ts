import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { cache_storage, store_probe } from "../src/agent/operations/reads.ts";
import { perform } from "../src/agent/operations/index.ts";
import type { ProgramResult } from "../src/agent/programs.ts";
import type { GcFields } from "../src/shared/facts.ts";
import type { CacheStorageFacts } from "../src/shared/operations.ts";
import { fake_context } from "./helpers/agent_context.ts";

// A context whose programs answer from `answer` and print nothing, as a read runs them.
const quiet_context = (answer: (argv: string[]) => ProgramResult) => fake_context(answer, { log: false, shows: false });

// ── Helpers ──────────────────────────────────────────────────────────────────

// A context whose programs answer by their first word, printing into one string.

const ok = (stdout: string): ProgramResult => ({ exit_code: 0, stdout, stderr: "" });

// ── Store ────────────────────────────────────────────────────────────────────

describe("the store read", () => {
  it("reads the unit, the timer and the journal's last lines", async () => {
    const { context, output } = quiet_context((argv) => {
      if (argv[0] === "systemctl" && argv[2] === "nix-gc.service") return ok("ActiveState=inactive\nResult=success\nInactiveEnterTimestamp=@1788757200\n");
      if (argv[0] === "systemctl") return ok("LoadState=loaded\nActiveState=active\nNextElapseUSecRealtime=@1789000000\n");
      if (argv.includes("store paths deleted")) return ok("1788757199.2 host nix-gc-start[1]: 12 store paths deleted, 1.0 GiB freed\n");
      if (argv.includes("error:")) return ok("");
      return ok("1788757200.5 host systemd[1]: Finished Nix Garbage Collector.\n");
    });
    expect(await store_probe(context, { kind: "store_probe", unit: "nix-gc.service", timer: "nix-gc.timer", store: "/" })).toBe(0);
    const fields = JSON.parse(output()) as GcFields;
    expect(fields).toMatchObject({
      svc_state: "inactive", svc_result: "success", svc_exit: "@1788757200", timer_load: "loaded", timer_state: "active", timer_next: "@1789000000",
      error: "",
    });
    expect(fields.summary).toContain("12 store paths deleted");
    expect(fields.outcome).toContain("Finished Nix Garbage Collector");
    expect(fields.size_bytes).toBeGreaterThan(0);
  });

  it("asks systemd and the journal at once, and looks for the summary and error only around the last run", async () => {
    const calls: string[][] = [];
    let running = 0;
    let most = 0;
    const { context } = quiet_context(() => ({ exit_code: 0, stdout: "", stderr: "" }));
    context.program = async (_context, argv) => {
      calls.push(argv);
      most = Math.max(most, ++running);
      await new Promise((resolve) => setTimeout(resolve, 5));
      running -= 1;
      if (argv[0] === "systemctl" && argv[2] === "nix-gc.service") return ok("InactiveEnterTimestamp=@1788757300\n");
      if (argv.includes("Finished |Failed with result")) return ok("1788757200.5 host systemd[1]: Finished Nix Garbage Collector.\n");
      return ok("");
    };
    await store_probe(context, { kind: "store_probe", unit: "nix-gc.service", timer: "nix-gc.timer", store: "/" });
    expect(most).toBeGreaterThanOrEqual(3);
    const journal = (pattern: string) => calls.find((argv) => argv.includes(pattern))!;
    expect(journal("Finished |Failed with result").some((arg) => arg.startsWith("--since"))).toBe(false);
    expect(journal("store paths deleted")).toContain("--since=@1788756900");
    expect(journal("error:")).toContain("--since=@1788756900");
  });

  it("looks through the whole journal for the summary when nothing tells when the last run was", async () => {
    const calls: string[][] = [];
    const { context } = quiet_context((argv) => {
      calls.push(argv);
      return ok("");
    });
    await store_probe(context, { kind: "store_probe", unit: "nix-gc.service", timer: "nix-gc.timer", store: "/" });
    expect(calls.filter((argv) => argv[0] === "journalctl")).toHaveLength(3);
    expect(calls.flat().some((arg) => arg.startsWith("--since"))).toBe(false);
  });

  it("counts the store's paths and the roots, leaving out hidden entries", async () => {
    const store = mkdtempSync(join(tmpdir(), "x-nix-store-"));
    try {
      for (const name of ["a-one", "b-two", "c-three", ".links"]) mkdirSync(join(store, name));
      writeFileSync(join(store, "d-four.drv"), "");
      const { context, output } = quiet_context(() => ok(""));
      await store_probe(context, { kind: "store_probe", unit: "nix-gc.service", timer: "nix-gc.timer", store });
      expect((JSON.parse(output()) as GcFields).paths).toBe(4);
    } finally {
      rmSync(store, { recursive: true, force: true });
    }
  });

  it("answers empty facts when systemd and the journal say nothing", async () => {
    const { context, output } = quiet_context(() => ({ exit_code: 1, stdout: "", stderr: "no such unit" }));
    await store_probe(context, { kind: "store_probe", unit: "nix-gc.service", timer: "nix-gc.timer", store: "/nonexistent-store" });
    expect(JSON.parse(output())).toMatchObject({ svc_state: "", timer_load: "", summary: "", size_bytes: null, paths: null });
  });
});

// ── Cache storage ────────────────────────────────────────────────────────────

describe("the cache storage read", () => {
  const shown = "LoadState=loaded\nActiveState=inactive\nResult=exit-code\nExecMainStartTimestamp=@1788757200\nExecMainExitTimestamp=@1788757500\nExecMainStatus=1\n";

  it("reads the unit's last run with systemctl show, and the filesystem's sizes", async () => {
    const calls: string[][] = [];
    const { context, output } = quiet_context((argv) => {
      calls.push(argv);
      return ok(shown);
    });
    expect(await perform(context, { kind: "cache_storage", unit: "attic-gc.service", path: "/" })).toBe(0);
    const facts = JSON.parse(output()) as CacheStorageFacts;
    expect(facts.unit).toEqual({ active_state: "inactive", result: "exit-code", started_epoch: 1788757200, finished_epoch: 1788757500, exit_status: 1 });
    expect(facts.size_bytes).toBeGreaterThan(0);
    expect(facts.used_bytes).toBeGreaterThan(0);
    expect(facts.error).toBeNull();
    expect(calls[0]?.slice(0, 4)).toEqual(["systemctl", "show", "attic-gc.service", "--timestamp=unix"]);
    expect(calls[0]).toContain("ExecMainStartTimestamp");
  });

  it("reads a unit that never ran as having no times or status", async () => {
    const { context, output } = quiet_context(() => ok("LoadState=loaded\nActiveState=inactive\nResult=success\nExecMainStartTimestamp=\nExecMainExitTimestamp=\nExecMainStatus=0\n"));
    await cache_storage(context, { kind: "cache_storage", unit: "attic-gc.service", path: null });
    const facts = JSON.parse(output()) as CacheStorageFacts;
    expect(facts).toEqual({ unit: { active_state: "inactive", result: "success", started_epoch: null, finished_epoch: null, exit_status: null }, used_bytes: null, size_bytes: null, error: null });
  });

  it("says why a unit not loaded or a path that cannot be read gives nothing", async () => {
    const { context, output } = quiet_context(() => ok("LoadState=not-found\nActiveState=inactive\n"));
    await cache_storage(context, { kind: "cache_storage", unit: "attic-gc.service", path: "/nonexistent-cache-path" });
    const facts = JSON.parse(output()) as CacheStorageFacts;
    expect(facts.unit).toBeNull();
    expect(facts.error).toBe("attic-gc.service is not found on this host; The filesystem of /nonexistent-cache-path cannot be read");
    const { context: silent, output: silent_output } = quiet_context(() => ({ exit_code: 1, stdout: "", stderr: "" }));
    await cache_storage(silent, { kind: "cache_storage", unit: "attic-gc.service", path: null });
    expect((JSON.parse(silent_output()) as CacheStorageFacts).error).toBe("attic-gc.service is unreadable on this host");
  });
});
