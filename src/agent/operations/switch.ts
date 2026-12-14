// A switch: its pre-switch checks, the fetch of a closure from the cache or the build, the pre-switch checks again, its
// watchdog, the activation, post_switch and its health checks, printing marker lines that tell the server how it went;
// and the files X-Nix writes to confirm a switch or to have it rolled back. A guarded switch ends once its watchdog
// gives an outcome, even while the activation hangs, and with close_nix_lock_holders it stops what keeps the activation
// from the Nix store database. A switch whose new system changes a part that cannot be swapped while running sets it
// for the next boot instead.
//
// A switch whose run has a marker token first says it is in its build phase, then, once its checks, its fetch or build
// and its checks' second pass are done and before it changes anything on the host, takes its gate: a file made with
// O_EXCL. X-Nix stops a switch a newer revision superseded by taking the gate first (stop_switch), which only works
// while the switch has not taken it, so a stop either comes before the switch begins to change the host or is refused;
// it never lands halfway.

// ── Imports ──────────────────────────────────────────────────────────────────

import { spawn, spawnSync } from "node:child_process";
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { descendants, lock_file_id, lock_holders, read_locks, read_processes, show_holders, type ProcessInfo } from "@x-tech-laboratories/x-app-agent/stalls";

import {
  is_store_path, one_line, shared_watch_folder_parent, show_argv, stall_mark, switch_gate, switch_mark, watch_folder, watch_folder_prefix, watch_folders_parent, type ConfirmSwitchOperation,
  type DeferPart, type SignalRollbackOperation, type StopSwitchOperation, type SwitchDefer, type SwitchOperation, type SwitchSource, type SwitchWatch, toplevel,
} from "../../shared/operations.ts";
import { chosen_commands, sent_commands, type ChosenCommand } from "../host_commands.ts";
import {
  activated_systems, checked_system, flake_refusal, flakes_in, is_active, own_systems, program_refusal, record_system, signature_refusal, type Policy,
} from "../policy.ts";
import { marker, run_steps, step_argv, type Context } from "../programs.ts";
import { environment_text, runs_are_units, unit_environment } from "../tasks.ts";
import { nix_database_lock } from "../stalls.ts";
import { default_look_interval_in_milliseconds, system_profile, watch_files, write_whole, type WatchSettings } from "../watchdog.ts";
import { evaluate_toplevel } from "./deploy.ts";
import { link_target, real } from "./reads.ts";
import { before } from "../../shared/text.ts";

// ── Settings ─────────────────────────────────────────────────────────────────

const watchdog_program = fileURLToPath(new URL("../watchdog.ts", import.meta.url));

// Each watchdog's unit, when runs are units, is `x-nix-watchdog-<token>.service`, the name the sudo rules allow; its
// environment file sits in the switch's folder.
const watchdog_unit_prefix = "x-nix-watchdog";
const watchdog_environment_file = "environment";
const watchdog_unit_timeout_in_milliseconds = 30_000;

// A switch's folder whose run died this long ago is cleared by the next switch.
const stale_folder_in_milliseconds = 86_400_000;

// How often the switch looks for its watchdog's outcome, and how often the watchdog looks at its folder; the tests
// make both short.
export interface SwitchPace {
  outcome_interval_in_milliseconds: number;
  look_interval_in_milliseconds: number;
}

const default_pace: SwitchPace = { outcome_interval_in_milliseconds: 2000, look_interval_in_milliseconds: default_look_interval_in_milliseconds };

// How long a switch's program waits for the Nix store database before close_nix_lock_holders acts, and how long those
// it stopped get to let go before they are killed.
const nix_lock_patience_in_milliseconds = 60_000;
const nix_lock_grace_in_milliseconds = 10_000;

// switch-to-configuration's status when the new system is active but some units failed to start; the health checks decide then.
const units_failed_status = 4;

// ── Switch ───────────────────────────────────────────────────────────────────

export async function switch_system(
  context: Context, operation: SwitchOperation, now: () => number = () => Date.now(), pace: SwitchPace = default_pace,
): Promise<number> {
  const mark = (words: string) => context.out.write(`${marker(context, switch_mark)} ${one_line(words)}\n`);
  const say = (line: string) => context.out.write(`${line}\n`);

  // Until the switch takes its gate, just before it begins to change the host, X-Nix may stop it (stop_switch): the
  // build phase covers the policy's checks, the pre-switch checks, the fetch or build and the pre-switch checks' second
  // pass, which change nothing the host runs. Only a run with a marker token has a gate, and says so with this first phase.
  const gate = context.marker_token ? switch_gate(context.marker_token) : null;
  if (gate !== null) mark("phase build");

  // A switch the host's policy leaves out changes nothing.
  const policy = context.policy;
  if (policy !== undefined && is_active(policy)) {
    const refusal = await policy_refusal(context, operation, policy);
    if (refusal !== null) {
      mark(`refused ${refusal}`);
      return 3;
    }
  }

  const pre = chosen_commands("pre_switch_checks", sent_commands(operation.pre_switch_checks), operation.host_commands?.pre_switch_checks ?? [], false);
  if (pre.commands.length > 0) mark("phase pre-switch-checks");
  pre.notes.forEach(say);
  if (pre.missing.length > 0) {
    mark(`refused This host declares no pre-switch check named ${pre.missing.join(", ")}`);
    return 3;
  }
  const first_pass = await pre_switch_checks(context, pre.commands, "");
  if (first_pass !== null) {
    mark(`refused ${first_pass}`);
    return 3;
  }

  // Fetched or built before the watchdog starts, so a slow download or build never uses up the time the activation has.
  const fetch_steps = operation.fetch_steps ?? [];
  if (fetch_steps.length > 0) {
    mark("phase fetch");
    const fetched = await run_steps(context, fetch_steps);
    if (fetched !== 0) {
      mark(`outcome unchanged Building or fetching the system failed with status ${fetched}`);
      return fetched;
    }
  }

  const defer = operation.defer ?? null;
  const changed = defer === null ? [] : await changed_parts(context, defer);

  // The same checks run again once the fetch or build is done, right before the activation side, so what changed
  // while it ran (a /boot that filled up, a service that went down) still refuses the switch before it changes the
  // host. With nothing fetched or built in between, the first pass was already right before it.
  if (fetch_steps.length > 0 && pre.commands.length > 0) {
    mark("phase pre-switch-checks");
    const second_pass = await pre_switch_checks(context, pre.commands, " after the build");
    if (second_pass !== null) {
      mark(`refused ${second_pass}`);
      return 3;
    }
  }

  // From here on the switch changes the host, so it takes its gate first; a stop that took it before ends it here.
  const stopped_before = gate === null ? null : take_gate(gate, "committed");
  if (stopped_before !== null) {
    mark(`refused ${stopped_before}`);
    return 3;
  }
  if (defer !== null && changed.length > 0) {
    const reason = `The new system changes ${changed.join(", ")}, so it starts at the next boot`;
    say(reason);
    mark("phase boot");
    const status = await run_steps(context, defer.boot_steps);
    mark(status === 0 ? `outcome deferred ${reason}` : `outcome unchanged Setting the new system for the next boot failed with status ${status}`);
    return status;
  }

  const watch = operation.watch;
  const folder = watch === null ? null : watch_folder(watch.token);
  if (watch !== null && folder !== null) {
    mark("phase watch");
    try {
      start_watchdog(watch, folder, pace.look_interval_in_milliseconds);
    } catch (error) {
      mark(`refused Could not start the rollback watchdog on the host: ${(error as Error).message}`);
      return 3;
    }
    say(`The watchdog in ${folder} rolls this switch back unless it is confirmed`);
  }

  // A switch X-Nix stopped while its watchdog started never begins its activation.
  const stopped = folder !== null && existsSync(join(folder, watch_files.rollback));
  if (!stopped) mark(`phase ${operation.mode}`);
  const ended = stopped ? { status: 0 } : await activation_or_outcome(context, operation, folder, now, pace.outcome_interval_in_milliseconds);
  if (folder !== null && !("outcome" in ended)) touch(join(folder, watch_files.ended));
  if ("outcome" in ended) {
    context.out.write(read_log(folder!));
    rmSync(folder!, { recursive: true, force: true });
    say(`${operation.activation_name} is still running, but its watchdog has given its outcome, so this switch ends here`);
    mark(`outcome ${ended.outcome}`);
    return 1;
  }
  const units_failed = ended.status === units_failed_status;
  if (units_failed) mark("units-failed");
  const status = units_failed ? 0 : ended.status;
  // post_switch runs whatever the activation returned, and its own status never changes the switch's.
  if (!stopped) await post_switch(context, operation);
  if (watch === null || folder === null) return status;

  let failure = "";
  if (stopped) {
    failure = read_file(join(folder, watch_files.rollback)).trim();
    say(`The switch was stopped before its activation began, so nothing was activated: ${failure}`);
  } else if (existsSync(join(folder, watch_files.rollback))) {
    // Stopped while it activated: its watchdog rolls it back now the activation has ended, so no health check runs.
    failure = read_file(join(folder, watch_files.rollback)).trim();
    if (status === 0) {
      touch(join(folder, watch_files.activated));
      mark("activated");
    }
    say(`The switch was stopped while it activated, so its watchdog rolls it back: ${failure}`);
  } else if (status !== 0) {
    failure = `${operation.activation_name} failed with status ${status}`;
    signal_rollback_in(folder, failure);
  } else {
    touch(join(folder, watch_files.activated));
    mark("activated");
    const health = chosen_commands("health_commands", sent_commands(watch.health_commands), watch.host_health_commands ?? [], false);
    health.notes.forEach(say);
    if (health.missing.length > 0) {
      failure = `This host declares no health command named ${health.missing.join(", ")}`;
      signal_rollback_in(folder, failure);
    } else if (health.commands.length > 0) {
      failure = await health_checks(context, watch, health.commands, folder, now);
    }
    if (failure === "") mark("awaiting-confirmation");
  }

  // The run waits for the watchdog's outcome a little longer than the watchdog itself can take.
  const deadline = now() + (watch.activation_timeout + watch.confirm_window + 120) * 1000;
  let outcome = read_outcome(folder);
  while (outcome === "" && now() < deadline) {
    await sleep(pace.outcome_interval_in_milliseconds);
    outcome = read_outcome(folder);
  }
  context.out.write(read_log(folder));
  // A watchdog that never reported may still be running, so its folder is left for the next switch's sweep.
  if (outcome !== "") rmSync(folder, { recursive: true, force: true });
  mark(`outcome ${outcome || "unknown The watchdog never reported an outcome"}`);
  // An unchanged outcome means the checks failed or no confirmation came, with nothing to roll back, so the switch failed.
  if (/^(confirmed|kept)\b/.test(outcome)) return status;
  return status !== 0 ? status : 1;
}

// ── Pre-switch checks ────────────────────────────────────────────────────────

// Runs the pre-switch checks in order, answering why the first that fails refuses the switch, or null when they all
// pass. `when` names the pass in what it prints: empty for the first, before the fetch or build, and " after the build"
// for the second, right before the activation side. The caller marks each pass with its own pre-switch-checks phase,
// which the server counts as part of the build phase.
async function pre_switch_checks(context: Context, checks: ChosenCommand[], when: string): Promise<string | null> {
  if (checks.length === 0) return null;
  if (when !== "") context.out.write(`Running the pre-switch checks again${when}\n`);
  for (const [index, check] of checks.entries()) {
    context.out.write(`$ ${check.label}\n`);
    const result = await context.program(context, check.argv);
    if (result.exit_code !== 0) return `Pre-switch check ${index + 1} (${clip_line(check.label)}) failed${when} with status ${result.exit_code}`;
  }
  context.out.write(`Every pre-switch check passed${when}\n`);
  return null;
}

// ── Policy ───────────────────────────────────────────────────────────────────

// Why the host's policy refuses the switch, or null when it allows it: checks the signature of each commit nixos-rebuild
// switches to, and that each system the switch activates is one the agent evaluated itself, evaluating the switch's
// source to find out when it has not yet. The programs themselves are checked again as they run.
async function policy_refusal(context: Context, operation: SwitchOperation, policy: Policy): Promise<string | null> {
  const steps = [...(operation.fetch_steps ?? []), ...operation.steps, ...(operation.defer?.boot_steps ?? [])].map(step_argv);
  for (const argv of steps) {
    if (policy.require_signed_commits && argv.some((arg) => (arg.split("/").pop() ?? "").startsWith("nixos-rebuild"))) {
      for (const flake of flakes_in(argv)) {
        const refusal = flake_refusal(flake, policy) ?? (await signature_refusal(context, flake, policy));
        if (refusal !== null) return refusal;
      }
    }
    for (const system of activated_systems(argv)) {
      const refusal = await system_refusal(context, system, operation.source ?? null, policy);
      if (refusal !== null) return refusal;
    }
    const refusal = program_refusal(argv, policy);
    if (refusal !== null) return refusal;
  }
  return null;
}

// Why the system may not be activated, or null once the agent has checked where it comes from.
async function system_refusal(context: Context, system: string, source: SwitchSource | null, policy: Policy): Promise<string | null> {
  let checked = checked_system(policy, system);
  if (checked === null && own_systems().has(system)) return null;
  if (checked === null && source !== null) {
    const refusal = flake_refusal(source.flake, policy) ?? (await signature_refusal(context, source.flake, policy));
    if (refusal !== null) return refusal;
    const installable = toplevel(source.flake, source.attribute ?? hostname());
    context.out.write(`Evaluating ${installable} to check it names ${system}, as this host's X-Nix agent policy asks\n`);
    const evaluated = await evaluate_toplevel(context, source.nix, installable, [], "show");
    if (evaluated.exit_code !== 0) return `Could not evaluate ${installable} to check where ${system} comes from`;
    record_system(policy, evaluated.stdout, evaluated.drv, source.flake, policy.require_signed_commits);
    if (evaluated.stdout !== system) return `${installable} evaluates to ${evaluated.stdout}, not to ${system}, the system the switch would activate`;
    checked = checked_system(policy, system);
  }
  const which = policy.require_signed_commits ? "an allowed flake and a signed commit" : "an allowed flake";
  if (checked === null) return `This host only activates systems its X-Nix agent evaluated itself from ${which}, and the switch does not say where ${system} comes from`;
  const refusal = flake_refusal(checked.flake, policy);
  if (refusal !== null) return refusal;
  if (policy.require_signed_commits && !checked.signed) {
    const unsigned = await signature_refusal(context, checked.flake, policy);
    if (unsigned !== null) return unsigned;
    record_system(policy, system, checked.drv, checked.flake, true);
  }
  return null;
}

// Waits for the activation, or for the watchdog's outcome should it come first, as when the activation hangs and the
// watchdog has already tried to roll it back; meanwhile clears the Nix store database's lock when the switch asks.
async function activation_or_outcome(
  context: Context, operation: SwitchOperation, folder: string | null, now: () => number, interval_in_milliseconds: number,
): Promise<{ status: number } | { outcome: string }> {
  const activation = run_steps(context, operation.steps).then((status) => ({ status }));
  const clearing = operation.close_nix_lock_holders ? nix_lock_clearing(context, operation.close_nix_lock_holders.sudo, now) : null;
  for (;;) {
    const ended = await Promise.race([activation, sleep(interval_in_milliseconds).then(() => null)]);
    if (ended !== null) return ended;
    const outcome = folder === null ? "" : read_outcome(folder);
    if (outcome !== "") return { outcome };
    await clearing?.();
  }
}

// Stops what holds the Nix store database open once one of the switch's own programs has waited a minute for it, as a
// newer Nix does to upgrade it: TERM first, then KILL for any still holding it.
function nix_lock_clearing(context: Context, sudo: boolean, now: () => number): () => Promise<void> {
  const raise = sudo ? ["sudo", "-n"] : [];
  let waiting_since: number | null = null;
  return async () => {
    const database = lock_file_id(nix_database_lock);
    if (database === null) return;
    const processes = read_processes();
    const own = new Set(descendants(processes, process.pid).map((info) => info.pid));
    const waits = read_locks().some((entry) => entry.waiting && entry.file === database && own.has(entry.pid));
    if (!waits) {
      waiting_since = null;
      return;
    }
    waiting_since ??= now();
    if (now() - waiting_since < nix_lock_patience_in_milliseconds) return;
    waiting_since = null;

    // The daemon itself only hands out connections, so it is left running; its workers each hold one client's.
    const daemon = (info: ProcessInfo) => info.name === "nix-daemon" && processes.get(info.ppid)?.name !== "nix-daemon";
    const holders = lock_holders(nix_database_lock, own).filter((info) => !daemon(info));
    if (holders.length === 0) return;
    context.out.write(`${marker(context, stall_mark)} close_nix_lock_holders: stopping what holds the Nix store database open: ${show_holders(holders)}\n`);
    await context.program(context, [...raise, "kill", "-TERM", ...holders.map((info) => String(info.pid))], { echo: true });
    await sleep(nix_lock_grace_in_milliseconds);
    const left = lock_holders(nix_database_lock, own).filter((info) => holders.some((holder) => holder.pid === info.pid));
    if (left.length > 0) await context.program(context, [...raise, "kill", "-KILL", ...left.map((info) => String(info.pid))], { echo: true });
  };
}

// Runs the host's own post_switch commands, or the server's for a host that declares none, each shown as it runs.
async function post_switch(context: Context, operation: SwitchOperation): Promise<void> {
  const sent = operation.post_switch === null ? [] : [{ label: show_argv(operation.post_switch), argv: operation.post_switch }];
  const names = operation.host_commands?.post_switch ?? [];
  const chosen = chosen_commands("post_switch", sent, names, operation.host_commands?.sudo ?? operation.post_switch?.[0] === "sudo");
  for (const note of chosen.notes) context.out.write(`${note}\n`);
  if (chosen.missing.length > 0) context.out.write(`This host declares no post_switch command named ${chosen.missing.join(", ")}\n`);
  for (const command of chosen.commands) await context.program(context, command.argv, { echo: true });
}

// Runs the health commands every health_period until they all pass, answering the last failure once health_timeout passes.
async function health_checks(context: Context, watch: SwitchWatch, checks: ChosenCommand[], folder: string, now: () => number): Promise<string> {
  context.out.write(`${marker(context, switch_mark)} phase health-checks\n`);
  const started = now();
  for (;;) {
    let failure = "";
    for (const [index, check] of checks.entries()) {
      const result = await context.program(context, check.argv, { stdout: "keep", stderr: "keep" });
      if (result.exit_code === 0) continue;
      const tail = `${result.stdout}\n${result.stderr}`.trim().split("\n").slice(-3).join(" ").slice(0, 300);
      failure = `Health check ${index + 1} (${clip_line(check.label)}) failed with status ${result.exit_code}: ${tail}`;
      break;
    }
    if (failure === "") {
      context.out.write("Every health check passed\n");
      return "";
    }
    if (now() - started >= watch.health_timeout * 1000) {
      context.out.write(`${failure}\n`);
      signal_rollback_in(folder, failure);
      return failure;
    }
    context.out.write(`Waiting for the health checks: ${failure}\n`);
    await sleep(watch.health_period * 1000);
  }
}

// Clears the folders of switches whose run died long ago, makes this switch's folder, notes the previous system, and
// starts the watchdog in a unit of its own when runs are units, or else in a session of its own.
function start_watchdog(watch: SwitchWatch, folder: string, look_interval_in_milliseconds: number): void {
  clear_stale_switch_files();
  mkdirSync(folder, { mode: 0o700 });
  writeFileSync(join(folder, watch_files.previous_system), `${real("/run/current-system") ?? ""}\n`);
  writeFileSync(join(folder, watch_files.previous_profile), `${link_target(system_profile) ?? ""}\n`);
  const settings: WatchSettings = { ...watch, look_interval_in_milliseconds };
  writeFileSync(join(folder, watch_files.settings), JSON.stringify(settings));
  const log = openSync(join(folder, watch_files.log), "a");
  closeSync(log);
  if (runs_are_units()) {
    // The run's own unit ends every process in it when X-Nix stops the run, so the watchdog gets a unit of its own.
    writeFileSync(join(folder, watchdog_environment_file), environment_text(unit_environment(process.env)), { mode: 0o600 });
    const [program, ...args] = watchdog_unit_argv(watch.token, folder, process.getuid?.() ?? 0, process.getgid?.() ?? 0);
    const started = spawnSync(program!, args, { encoding: "utf8", stdio: ["ignore", "ignore", "pipe"], timeout: watchdog_unit_timeout_in_milliseconds });
    if (started.status !== 0) throw new Error(`systemd-run failed: ${(started.stderr || started.error?.message || `status ${started.status}`).trim()}`);
    return;
  }
  const output = openSync(join(folder, watch_files.log), "a");
  try {
    spawn(process.execPath, [watchdog_program, folder], { detached: true, stdio: ["ignore", output, output] }).unref();
  } finally {
    closeSync(output);
  }
}

// Makes the folder switches keep their files in, and clears the folders and gates of switches whose run died long ago.
function clear_stale_switch_files(): void {
  const parent = watch_folders_parent();
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  for (const name of readdirSync(parent)) {
    if (!name.startsWith(watch_folder_prefix)) continue;
    try {
      if (Date.now() - statSync(join(parent, name)).mtimeMs > stale_folder_in_milliseconds) rmSync(join(parent, name), { recursive: true, force: true });
    } catch {
      // Another switch's folder, gone already or not ours to clear.
    }
  }
}

// ── The gate ─────────────────────────────────────────────────────────────────

// The words a stop leaves in a switch's gate, before its reason.
const cancelled_word = "cancelled";

// Makes the switch's gate with these words unless it exists, answering null when this call made it, or the reason a
// stop left in it when the stop made it first. Made with O_EXCL, so of a switch and a stop that race, exactly one makes
// it, and the other reads what the first wrote.
function take_gate(gate: string, words: string): string | null {
  clear_stale_switch_files();
  try {
    writeFileSync(gate, `${words}\n`, { flag: "wx", mode: 0o600 });
    return null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const kept = read_file(gate).trim();
  if (!kept.startsWith(cancelled_word)) return null;
  return kept.slice(cancelled_word.length).trim() || "X-Nix stopped the switch before it began to change the host";
}

// Stops a switch before it begins to change the host: takes its gate first, or refuses once the switch has taken it.
export async function stop_switch(context: Context, operation: StopSwitchOperation): Promise<number> {
  const gate = switch_gate(operation.token);
  const reason = one_line(operation.reason).trim() || "X-Nix stopped the switch before it began to change the host";
  const first = take_gate(gate, `${cancelled_word} ${reason}`);
  // Made here, or made by an earlier stop: either way the switch never begins.
  if (first === null && read_file(gate).trim().startsWith(cancelled_word)) {
    context.out.write("The switch will not begin to change the host\n");
    return 0;
  }
  if (first !== null) {
    context.out.write("The switch was stopped already\n");
    return 0;
  }
  context.err.write("The switch has begun to change the host, so it is not stopped");
  return 1;
}

// The command that starts a switch's watchdog as `x-nix-watchdog-<token>.service`, running as the agent's user with the
// agent's environment and writing to the switch folder's log, as the sudo rules allow it.
export function watchdog_unit_argv(token: string, folder: string, uid: number, gid: number): string[] {
  return [
    "sudo", "-n", "systemd-run", `--unit=${watchdog_unit_prefix}-${token}.service`, "--quiet", "--collect", `--uid=${uid}`, `--gid=${gid}`,
    `--working-directory=${folder}`,
    "--property", `EnvironmentFile=${join(folder, watchdog_environment_file)}`,
    "--property", `StandardOutput=append:${join(folder, watch_files.log)}`,
    "--property", `StandardError=append:${join(folder, watch_files.log)}`,
    "--", process.execPath, watchdog_program, folder,
  ];
}

// ── Deferring ────────────────────────────────────────────────────────────────

// Where each part lies inside a system.
const part_paths: Record<DeferPart, string> = { kernel: "kernel", systemd: "systemd", dbus: "sw/bin/dbus-daemon" };

// The parts the new system changes from the running one; none when the new system's path cannot be found.
export async function changed_parts(context: Context, defer: SwitchDefer, running = "/run/current-system"): Promise<DeferPart[]> {
  let system = defer.system;
  if (!system.startsWith("/")) {
    const built = await context.program(context, [...defer.nix, "build", "--no-link", "--print-out-paths", system], { stdout: "keep", stderr: "drop" });
    system = built.stdout.trim().split("\n").pop() ?? "";
  }
  if (!is_store_path(system) && !existsSync(system)) {
    context.out.write("Could not find the new system's path, so it switches without checking what it changes\n");
    return [];
  }
  return defer.parts.filter((part) => real(join(system, part_paths[part])) !== real(join(running, part_paths[part])));
}

// ── Signals ──────────────────────────────────────────────────────────────────

// A switch's folder, or the one an older agent made for it in /tmp, which counts only when this user owns it.
function existing_watch_folder(token: string): string {
  const folder = watch_folder(token);
  if (existsSync(folder)) return folder;
  const shared = watch_folder(token, shared_watch_folder_parent);
  return existsSync(shared) && lstatSync(shared).isDirectory() && lstatSync(shared).uid === process.getuid?.() ? shared : folder;
}

export async function confirm_switch(context: Context, operation: ConfirmSwitchOperation): Promise<number> {
  const folder = existing_watch_folder(operation.token);
  if (!existsSync(folder)) {
    context.err.write(`${folder} is gone`);
    return 1;
  }
  touch(join(folder, watch_files.confirmed));
  return 0;
}

export async function signal_rollback(context: Context, operation: SignalRollbackOperation): Promise<number> {
  const folder = existing_watch_folder(operation.token);
  if (!existsSync(folder)) {
    context.err.write(`${folder} is gone`);
    return 1;
  }
  signal_rollback_in(folder, operation.reason);
  return 0;
}

function signal_rollback_in(folder: string, reason: string): void {
  write_whole(join(folder, watch_files.rollback), `${one_line(reason)}\n`);
}

// ── Helpers ──────────────────────────────────────────────────────────────────

function touch(path: string): void {
  writeFileSync(path, "");
}

function read_outcome(folder: string): string {
  return read_file(join(folder, watch_files.outcome)).trim();
}

function read_log(folder: string): string {
  return read_file(join(folder, watch_files.log));
}

function read_file(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch {
    // A file not written yet reads as empty.
    return "";
  }
}

function clip_line(text: string): string {
  const line = before(text, "\n").trim();
  return line.length > 80 ? `${line.slice(0, 77)}...` : line;
}
