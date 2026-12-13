// Pauses and resumes long runs, so a job force started on the host has it to itself. A run's own processes are frozen
// as its transient unit with `systemctl freeze`, or stopped with SIGSTOP when runs are not units. A Nix client hands its
// builds and downloads to the daemon, which serves it from a worker named `nix-daemon <client pid>`; those workers and
// everything they started are stopped with `kill -STOP` too, so a frozen run builds nothing. Thawing resumes the daemon's
// processes first, then the run.

// ── Imports ──────────────────────────────────────────────────────────────────

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { is_run_id } from "@x-tech-laboratories/x-app-agent/protocol";

import type { FreezeRunsOperation } from "../../shared/operations.ts";
import type { Context } from "../programs.ts";
import { run_unit_prefix, runs_are_units } from "../tasks.ts";

// ── Processes ────────────────────────────────────────────────────────────────

export interface ProcessEntry {
  pid: number;
  ppid: number;
  pgrp: number;
  // The one-letter state /proc gives, T while stopped.
  state: string;
  args: string[];
}

// Every process the agent can see, read from /proc; one that ends while being read is left out.
export function processes(proc = "/proc"): ProcessEntry[] {
  const entries: ProcessEntry[] = [];
  for (const name of readdirSync(proc)) {
    if (!/^[0-9]+$/.test(name)) continue;
    try {
      const stat = readFileSync(join(proc, name, "stat"), "utf8");
      // The command name may hold spaces and parentheses, so the fields are read after its closing one.
      const [state = "", ppid, pgrp] = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      const args = readFileSync(join(proc, name, "cmdline"), "utf8").split("\0").filter((arg) => arg !== "");
      entries.push({ pid: Number(name), ppid: Number(ppid), pgrp: Number(pgrp), state, args });
    } catch {
      // A process gone since /proc was listed.
      continue;
    }
  }
  return entries;
}

// The pids under the roots, the roots included.
export function descendants(all: ProcessEntry[], roots: number[]): number[] {
  const found = new Set(roots);
  let grew = true;
  while (grew) {
    grew = false;
    for (const entry of all) {
      if (!found.has(entry.pid) && found.has(entry.ppid)) {
        found.add(entry.pid);
        grew = true;
      }
    }
  }
  return [...found];
}

// The runner of a run: the process running runner.ts on the run's folder.
export function runner_pid(all: ProcessEntry[], run_id: string): number | null {
  const runner = all.find((entry) => entry.args.some((arg) => arg.endsWith("/runner.ts")) && entry.args.at(-1)?.endsWith(`/runs/${run_id}`));
  return runner?.pid ?? null;
}

// The process id of the client a nix-daemon worker works for, from its command line `nix-daemon <pid>`, or null for
// any other process.
function daemon_client(entry: ProcessEntry): string | null {
  const [program, client, ...rest] = entry.args;
  return program === "nix-daemon" && client !== undefined && rest.length === 0 ? client : null;
}

// The run's processes and the daemon processes working for them.
export function run_processes(all: ProcessEntry[], run_id: string): { own: number[]; daemon: number[] } {
  const runner = runner_pid(all, run_id);
  if (runner === null) return { own: [], daemon: [] };
  const own = descendants(all, [runner]);
  const clients = new Set(own.map(String));
  const workers = all.filter((entry) => clients.has(daemon_client(entry) ?? "")).map((entry) => entry.pid);
  return { own, daemon: descendants(all, workers) };
}

// The daemon's stopped workers whose client is gone, as one frozen run's are once it was stopped or ended while frozen,
// with everything they started; left stopped they would hold the store's locks for good.
export function orphaned_daemon(all: ProcessEntry[]): number[] {
  const alive = new Set(all.map((entry) => String(entry.pid)));
  const workers = all.filter((entry) => {
    const client = daemon_client(entry);
    return client !== null && entry.state === "T" && !alive.has(client);
  });
  return descendants(all, workers.map((entry) => entry.pid));
}

// ── Freezing ─────────────────────────────────────────────────────────────────

// An agent not running as root reaches the units and the daemon's processes under `sudo -n`, as its freezeRuns rules allow.
export async function freeze_runs(
  context: Context, operation: FreezeRunsOperation, list: () => ProcessEntry[] = processes, root = process.getuid?.() === 0,
): Promise<number> {
  const sudo = root ? [] : ["sudo", "-n"];
  const units = runs_are_units();
  const signal = operation.action === "freeze" ? "-STOP" : "-CONT";
  let status = 0;
  const run = async (argv: string[]) => {
    const result = await context.program(context, argv, { stdout: "drop" });
    if (result.exit_code !== 0) status = result.exit_code;
  };
  for (const run_id of operation.run_ids) {
    if (!is_run_id(run_id)) {
      context.err.write(`'${run_id}' is not a run id\n`);
      status = 2;
      continue;
    }
    const { own, daemon } = run_processes(list(), run_id);
    if (own.length === 0) {
      context.out.write(`${run_id} is not running here\n`);
      continue;
    }
    const unit = `${run_unit_prefix}-${run_id}.service`;
    const daemon_signal = async () => {
      if (daemon.length > 0) await run([...sudo, "kill", signal, ...daemon.map(String)]);
    };
    const own_signal = async () => {
      if (units) await run([...sudo, "systemctl", operation.action, unit]);
      else await run(["kill", signal, ...own.map(String)]);
    };
    // Frozen run first, so it hands the daemon nothing new; thawed daemon first, so the run finds its builds going.
    if (operation.action === "freeze") {
      await own_signal();
      await daemon_signal();
    } else {
      await daemon_signal();
      await own_signal();
    }
    context.out.write(`${operation.action === "freeze" ? "Froze" : "Thawed"} ${run_id}: ${own.length} of its own processes and ${daemon.length} of the Nix daemon's\n`);
  }
  if (operation.action === "thaw") {
    const orphans = orphaned_daemon(list());
    if (orphans.length > 0) {
      await run([...sudo, "kill", "-CONT", ...orphans.map(String)]);
      context.out.write(`Resumed ${orphans.length} Nix daemon processes whose frozen run has ended\n`);
    }
  }
  return status;
}
