// The process that carries out one long run, started by the agent in a process group of its own so it outlives the
// agent. It reads the operation from the run's folder, writes everything the operation prints into the folder's `out`,
// and ends by writing its exit status there in one rename. Stdin, which may carry a key, is read from a pipe only.

// ── Imports ──────────────────────────────────────────────────────────────────

import { openSync, readFileSync, renameSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { text } from "node:stream/consumers";

import { perform } from "./operations/index.ts";
import { read_policy } from "./policy.ts";
import { mark_prefix, marker_token_of, stall_mark } from "../shared/operations.ts";
import { run_output } from "./output.ts";
import { announce_marker_token, spawn_program, type Context } from "./programs.ts";
import { clear_stale_fetcher_locks, watch_for_stalls } from "./stalls.ts";
import { plan_file, type RunPlan } from "./tasks.ts";

// ── Settings ─────────────────────────────────────────────────────────────────

const fetcher_lock_check_in_milliseconds = 60_000;

// ── Run ──────────────────────────────────────────────────────────────────────

const folder = process.argv[2];
if (folder === undefined) {
  process.stderr.write("Give the run's folder as the only argument\n");
  process.exit(2);
}
const plan = JSON.parse(readFileSync(join(folder, plan_file), "utf8")) as RunPlan;
const stdin = plan.stdin ? await text(process.stdin) : null;
const out = openSync(join(folder, "out"), "a");
const write = (chunk: Buffer | string) => void writeSync(out, typeof chunk === "string" ? Buffer.from(chunk) : chunk);
const marker_token = marker_token_of(plan.operation);
const stalls = watch_for_stalls(process.pid, write, {}, marker_token);

const clear_fetcher_locks = () => {
  for (const path of clear_stale_fetcher_locks()) write(`${mark_prefix(stall_mark, marker_token)} Removed ${path}, a Nix fetcher lock left stale, which kept every fetch of its input waiting\n`);
};
clear_fetcher_locks();
const fetcher_lock_timer = setInterval(clear_fetcher_locks, fetcher_lock_check_in_milliseconds);
fetcher_lock_timer.unref();

const output = run_output((piece) => write(piece), { progressed: () => stalls.heard() });
const sink = { write: (chunk: Buffer | string) => output.write(chunk) };
const context: Context = { out: sink, err: sink, signal: new AbortController().signal, own_groups: false, log: true, stdin, program: spawn_program, marker_token };
announce_marker_token(context);

let status: number;
try {
  context.policy = read_policy();
  status = await perform(context, plan.operation);
} catch (error) {
  sink.write(`${(error as Error).message}\n`);
  status = 1;
}
stalls.stop();
clearInterval(fetcher_lock_timer);
output.end();
writeFileSync(join(folder, "exit.part"), `${status}\n`);
renameSync(join(folder, "exit.part"), join(folder, "exit"));
process.exit(status < 0 || status > 255 ? 1 : status);
