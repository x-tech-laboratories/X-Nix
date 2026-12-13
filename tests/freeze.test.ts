// Freezing and thawing runs on the agent: which processes are the run's and the Nix daemon's working for it, and what is
// run to pause and resume them, against a list of processes rather than the host's own.

import { afterEach, describe, expect, it } from "vitest";

import { freeze_runs, orphaned_daemon, run_processes, type ProcessEntry } from "../src/agent/operations/freeze.ts";
import type { Context, ProgramResult, RunProgram } from "../src/agent/programs.ts";
import { run_unit_file_variable } from "../src/agent/tasks.ts";

const entry = (pid: number, ppid: number, args: string[], state = "S"): ProcessEntry => ({ pid, ppid, pgrp: pid, state, args });

// A run of runner.ts with a nix client under it, the daemon's worker for that client and the builder it forked, and
// processes that are none of these.
const host: ProcessEntry[] = [
  entry(1, 0, ["/sbin/init"]),
  entry(100, 1, ["node", "/nix/store/a-x-nix-agent/lib/x-nix-agent/src/agent/runner.ts", "/var/lib/x-nix-agent/runs/cache-build-all-1"]),
  entry(101, 100, ["nix-eval-jobs", "--workers", "2"]),
  entry(102, 101, ["nix-eval-jobs", "--worker"]),
  entry(200, 1, ["nix-daemon", "--daemon"]),
  entry(201, 200, ["nix-daemon", "101"]),
  entry(202, 201, ["bash", "-e", "builder.sh"]),
  entry(203, 200, ["nix-daemon", "999"]),
  entry(300, 1, ["node", "/nix/store/a-x-nix-agent/lib/x-nix-agent/src/agent/runner.ts", "/var/lib/x-nix-agent/runs/other-1"]),
];

function scripted(): { context: Context; calls: string[][]; output: () => string } {
  const calls: string[][] = [];
  const out: string[] = [];
  const program: RunProgram = async (_context, argv) => {
    calls.push(argv);
    return { exit_code: 0, stdout: "", stderr: "" } satisfies ProgramResult;
  };
  const context: Context = {
    out: { write: (chunk) => void out.push(String(chunk)) }, err: { write: (chunk) => void out.push(String(chunk)) },
    signal: new AbortController().signal, own_groups: false, log: false, stdin: null, program,
  };
  return { context, calls, output: () => out.join("") };
}

afterEach(() => {
  delete process.env[run_unit_file_variable];
});

describe("a run's processes", () => {
  it("are its runner's tree and the daemon's workers serving any of them, with what those started", () => {
    expect(run_processes(host, "cache-build-all-1")).toEqual({ own: [100, 101, 102], daemon: [201, 202] });
    expect(run_processes(host, "missing")).toEqual({ own: [], daemon: [] });
  });

  it("leave a stopped daemon worker behind once their client is gone, which a thaw resumes", () => {
    expect(orphaned_daemon([...host, entry(204, 200, ["nix-daemon", "4242"], "T"), entry(205, 204, ["bash"], "T")])).toEqual([204, 205]);
    expect(orphaned_daemon(host)).toEqual([]);
  });
});

describe("freeze_runs", () => {
  it("freezes a run's unit, then stops the daemon's processes for it, under sudo", async () => {
    process.env[run_unit_file_variable] = "/nix/store/x-run-unit.json";
    const ran = scripted();

    expect(await freeze_runs(ran.context, { kind: "freeze_runs", action: "freeze", run_ids: ["cache-build-all-1"] }, () => host, false)).toBe(0);

    expect(ran.calls).toEqual([
      ["sudo", "-n", "systemctl", "freeze", "x-nix-run-cache-build-all-1.service"],
      ["sudo", "-n", "kill", "-STOP", "201", "202"],
    ]);
    expect(ran.output()).toContain("Froze cache-build-all-1: 3 of its own processes and 2 of the Nix daemon's");
  });

  it("thaws the daemon's processes first, then a run that is no unit, and resumes orphaned workers", async () => {
    const ran = scripted();
    const list = () => [...host, entry(204, 200, ["nix-daemon", "4242"], "T")];

    await freeze_runs(ran.context, { kind: "freeze_runs", action: "thaw", run_ids: ["cache-build-all-1"] }, list, true);

    expect(ran.calls).toEqual([
      ["kill", "-CONT", "201", "202"],
      ["kill", "-CONT", "100", "101", "102"],
      ["kill", "-CONT", "204"],
    ]);
  });

  it("skips a run that is not running, and refuses a malformed run id", async () => {
    const ran = scripted();

    expect(await freeze_runs(ran.context, { kind: "freeze_runs", action: "freeze", run_ids: ["gone-1", "../etc"] }, () => host, true)).toBe(2);
    expect(ran.calls).toEqual([]);
    expect(ran.output()).toContain("gone-1 is not running here");
  });
});
