// Performs one operation the server asked for, in TypeScript, running only plain programs; answers its exit status.

// ── Imports ──────────────────────────────────────────────────────────────────

import { spawn } from "node:child_process";

import { timed_out_exit_code, type GithubTokenOperation, type KeptAwakeOperation, type NixConfigOperation, type Operation, type TimedOperation } from "../../shared/operations.ts";
import { send_magic_packet } from "@x-tech-laboratories/x-app-agent/wake";
import { declares_unit, start_host_unit } from "../host_commands.ts";
import { run_steps, step_argv, type Context } from "../programs.ts";
import { checks_programs, is_active, operation_refusal, policy_refused_exit_code, program_refusal } from "../policy.ts";
import { sudo_refusal } from "../sudo_groups.ts";
import { boot_probe } from "./boot.ts";
import { cache_build, cache_build_all, cache_check, cache_push } from "./cache.ts";
import { build, cache_holds, closure_diff, evaluate, github_land, github_update, local_update, tend_pull_request } from "./deploy.ts";
import { derivations } from "./derivations.ts";
import { freeze_runs } from "./freeze.ts";
import { install, media } from "./provision.ts";
import { cache_storage, generations, locate, piece, probe, products, remote_heads, store_probe } from "./reads.ts";
import { confirm_switch, signal_rollback, stop_switch, switch_system } from "./switch.ts";

// ── Performing ───────────────────────────────────────────────────────────────

// Refuses an operation the host's policy leaves out, saying why, before it runs anything.
export async function perform(context: Context, operation: Operation): Promise<number> {
  const policy = context.policy;
  if (policy === undefined || !is_active(policy)) return perform_operation(context, operation);
  const refusal = operation_refusal(operation, policy);
  if (refusal !== null) {
    context.err.write(`${refusal}\n`);
    return policy_refused_exit_code;
  }
  // An operation whose own programs are not checked runs them without the policy, which its flake has passed.
  return perform_operation(checks_programs(operation) ? context : { ...context, policy: undefined }, operation);
}

async function perform_operation(context: Context, operation: Operation): Promise<number> {
  switch (operation.kind) {
    case "probe": return probe(context);
    case "store_probe": return store_probe(context, operation);
    case "boot_probe": return boot_probe(context, operation);
    case "generations": return generations(context);
    case "products": return products(context, operation);
    case "locate": return locate(context, operation);
    case "piece": return piece(context, operation);
    case "derivations": return derivations(context, operation);
    case "cache_holds": return cache_holds(context, operation);
    case "freeze_runs": return freeze_runs(context, operation);
    case "closure_diff": return closure_diff(context, operation);
    case "remote_heads": return remote_heads(context, operation);
    case "cache_storage": return cache_storage(context, operation);
    case "programs":
      if (operation.note !== undefined) context.out.write(`${operation.note}\n`);
      if (operation.host_unit !== undefined && declares_unit(operation.host_unit)) return start_host_unit(context, operation.host_unit);
      return run_steps(context, operation.steps);
    case "wake":
      await send_magic_packet(operation);
      return 0;
    case "kept_awake": return kept_awake(context, operation);
    case "timed": return timed(context, operation);
    case "nix_config": return nix_config(context, operation);
    case "github_token": return github_token(context, operation);
    case "evaluate": return evaluate(context, operation);
    case "build": return build(context, operation);
    case "switch": return switch_system(context, operation);
    case "github_update": return github_update(context, operation);
    case "github_land": return github_land(context, operation);
    case "local_update": return local_update(context, operation);
    case "confirm_switch": return confirm_switch(context, operation);
    case "signal_rollback": return signal_rollback(context, operation);
    case "stop_switch": return stop_switch(context, operation);
    case "cache_check": return cache_check(context, operation);
    case "cache_build": return cache_build(context, operation);
    case "cache_push": return cache_push(context, operation);
    case "cache_build_all": return cache_build_all(context, operation);
    case "install": return install(context, operation);
    case "media": return media(context, operation);
    case "tend_pull_request": return tend_pull_request(context, operation);
  }
}

// ── Wrappers ─────────────────────────────────────────────────────────────────

// Holds the inhibitor through a pipe only this operation keeps open, so it lets go however the operation ends, and
// nothing the operation leaves running, such as a watchdog, holds it.
async function kept_awake(context: Context, operation: KeptAwakeOperation): Promise<number> {
  const argv = step_argv(operation.inhibitor);
  const [program, ...args] = argv;
  let ended = false;
  const warn = () => {
    if (!ended) context.out.write(`${operation.warning}\n`);
    ended = true;
  };
  // An inhibitor this host's sudo rules or agent policy leave out is not tried.
  const refusal = sudo_refusal(argv) ?? (context.policy === undefined ? null : program_refusal(argv, context.policy));
  if (refusal !== null) {
    warn();
    context.out.write(`${refusal}\n`);
  }
  // An inhibitor with no program is warned about as one that could not start.
  if (program === undefined) warn();
  const inhibitor = refusal === null && program !== undefined ? spawn(program, args, { detached: context.own_groups, stdio: ["pipe", "ignore", "ignore"] }) : null;
  inhibitor?.stdin.on("error", () => {});
  inhibitor?.on("error", warn);
  inhibitor?.on("exit", (code) => (code === 0 ? (ended = true) : warn()));
  try {
    if (operation.after_wake !== undefined) {
      const result = await context.program(context, step_argv(operation.after_wake), { echo: true, stdout: "show" });
      if (result.exit_code !== 0) context.out.write(`The command run after waking the host failed with status ${result.exit_code}; running the job anyway\n`);
    }
    return await perform(context, operation.operation);
  } finally {
    ended = true;
    inhibitor?.stdin.end();
  }
}

// Stops the operation once it runs past its time, answering the status `timeout` gives.
async function timed(context: Context, operation: TimedOperation): Promise<number> {
  const controller = new AbortController();
  const forward = () => controller.abort();
  // A run stopped before this operation began is stopped at once, as no abort event comes for it.
  if (context.signal.aborted) controller.abort();
  else context.signal.addEventListener("abort", forward, { once: true });
  let timed_out = false;
  const timer = setTimeout(() => {
    timed_out = true;
    controller.abort();
  }, operation.seconds * 1000);
  try {
    const status = await perform({ ...context, signal: controller.signal }, operation.operation);
    return timed_out ? timed_out_exit_code : status;
  } finally {
    clearTimeout(timer);
    context.signal.removeEventListener("abort", forward);
  }
}

// Adds an include of the file to NIX_CONFIG for every program the operation runs; a missing file fails nix rather than going unnoticed.
function nix_config(context: Context, operation: NixConfigOperation): Promise<number> {
  const program: Context["program"] = (inner, argv, options = {}) => {
    const env = options.env ?? process.env;
    const config = [env.NIX_CONFIG, `include ${operation.file}`].filter(Boolean).join("\n");
    return context.program(inner, argv, { ...options, env: { ...env, NIX_CONFIG: config } });
  };
  return perform({ ...context, program }, operation.operation);
}

// Takes the GitHub token from the run's stdin and hands it on: to nix through NIX_CONFIG when asked, and to the
// operation inside, whose pushes and API calls may use it. The token is never printed, and the operation inside gets no
// stdin of its own.
function github_token(context: Context, operation: GithubTokenOperation): Promise<number> {
  const token = (context.stdin ?? "").trim();
  if (!is_github_token(token)) {
    context.err.write("The server handed this run no GitHub token on its stdin\n");
    return Promise.resolve(1);
  }
  const program: Context["program"] = !operation.nix ? context.program : (inner, argv, options = {}) => {
    const env = options.env ?? process.env;
    const config = [env.NIX_CONFIG, `access-tokens = github.com=${token}`].filter(Boolean).join("\n");
    return context.program(inner, argv, { ...options, env: { ...env, NIX_CONFIG: config } });
  };
  return perform({ ...context, stdin: null, program, github_token: token }, operation.operation);
}

// Whether the text looks like a GitHub token, so nothing else written to stdin can reach NIX_CONFIG or a header: letters,
// digits, `_`, `.` and `-`, with no space, `=` or line break. An App installation token is `ghs_` and 36 characters in
// the old format, or since 2026 `ghs_<app id>_<JWT>`, whose dots and length (about 520 characters) the old check refused.
export function is_github_token(text: string): boolean {
  return /^[A-Za-z0-9_.-]{20,4096}$/.test(text);
}
