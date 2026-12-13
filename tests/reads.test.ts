import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { store_probe } from "../src/agent/operations/reads.ts";
import type { Context, ProgramResult } from "../src/agent/programs.ts";
import type { GcFields } from "../src/shared/facts.ts";

// ── Helpers ──────────────────────────────────────────────────────────────────

// A context whose programs answer by their first word, printing into one string.
function fake_context(answer: (argv: string[]) => ProgramResult): { context: Context; output: () => string } {
  let output = "";
  const sink = { write: (chunk: Buffer | string) => void (output += chunk.toString()) };
  const context: Context = {
    out: sink, err: sink, signal: new AbortController().signal, own_groups: false, log: false, stdin: null,
    program: async (_context, argv) => answer(argv),
  };
  return { context, output: () => output };
}

const ok = (stdout: string): ProgramResult => ({ exit_code: 0, stdout, stderr: "" });

// ── Store ────────────────────────────────────────────────────────────────────

describe("the store read", () => {
  it("reads the unit, the timer and the journal's last lines", async () => {
    const { context, output } = fake_context((argv) => {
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
    const { context } = fake_context(() => ({ exit_code: 0, stdout: "", stderr: "" }));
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
    const { context } = fake_context((argv) => {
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
      const { context, output } = fake_context(() => ok(""));
      await store_probe(context, { kind: "store_probe", unit: "nix-gc.service", timer: "nix-gc.timer", store });
      expect((JSON.parse(output()) as GcFields).paths).toBe(4);
    } finally {
      rmSync(store, { recursive: true, force: true });
    }
  });

  it("answers empty facts when systemd and the journal say nothing", async () => {
    const { context, output } = fake_context(() => ({ exit_code: 1, stdout: "", stderr: "no such unit" }));
    await store_probe(context, { kind: "store_probe", unit: "nix-gc.service", timer: "nix-gc.timer", store: "/nonexistent-store" });
    expect(JSON.parse(output())).toMatchObject({ svc_state: "", timer_load: "", summary: "", size_bytes: null, paths: null });
  });
});
