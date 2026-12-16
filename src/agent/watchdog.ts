// The watchdog of one guarded switch, started in a transient unit of its own when runs are units, or else in a session
// of its own, so it outlives the switch's run, a stop of that run, the agent and any lost connection. It waits for the activation, then for a confirmation, and rolls back to the previous system
// without one. Its folder holds what the switch left it: the previous system and profile link, its settings, and the
// files X-Nix writes to confirm or to ask for a rollback; it ends by writing its outcome there. A rollback while the
// switch lock is held changes nothing and names its holder, since the previous system's activation could not run anyway.

// ── Imports ──────────────────────────────────────────────────────────────────

import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";

import { lock_holders, show_holders, type ProcessInfo } from "@x-tech-laboratories/x-app-agent/stalls";

import { is_store_path, one_line, type SwitchWatch } from "../shared/operations.ts";
import { link_target, real } from "./operations/reads.ts";
import { spawn_program, type Context } from "./programs.ts";
import { switch_lock } from "./stalls.ts";

// ── Settings ─────────────────────────────────────────────────────────────────

export const system_profile = "/nix/var/nix/profiles/system";

// How often the watchdog looks at its folder, unless its settings say otherwise.
export const default_look_interval_in_milliseconds = 1000;

// The settings a switch leaves its watchdog: what the server sent, and how often to look.
export interface WatchSettings extends SwitchWatch {
  look_interval_in_milliseconds?: number;
}

// The files of a watchdog's folder.
export const watch_files = {
  settings: "watch.json",
  previous_system: "previous_system",
  previous_profile: "previous_profile",
  // The switch's activation has ended, or will never run, so a rollback asked for before it can act.
  ended: "ended",
  activated: "activated",
  confirmed: "confirmed",
  rollback: "rollback",
  outcome: "outcome",
  log: "log",
} as const;

// ── Watching ─────────────────────────────────────────────────────────────────

// Watches the switch and answers its outcome: confirmed, kept, unchanged, rolled-back or rollback-failed, then why.
export async function watch_switch(
  folder: string, context: Context, now: () => number = () => Date.now(), switch_lock_holders: () => ProcessInfo[] = () => lock_holders(switch_lock),
): Promise<string> {
  const watch = JSON.parse(readFileSync(join(folder, watch_files.settings), "utf8")) as WatchSettings;
  const look_interval_in_milliseconds = watch.look_interval_in_milliseconds ?? default_look_interval_in_milliseconds;
  const previous = read(folder, watch_files.previous_system);
  const previous_profile = read(folder, watch_files.previous_profile);
  const raise = watch.require_sudo ? ["sudo", "-n"] : [];
  const has = (name: string) => existsSync(join(folder, name));

  const profile_link = () => link_target(system_profile) ?? "";
  const changed = () => (real("/run/current-system") ?? "") !== previous || profile_link() !== previous_profile;

  const roll_back = async (reason: string): Promise<string> => {
    if (!changed()) return `unchanged ${reason}`;
    // Without a valid previous store path there is nothing to activate, and `/bin/switch-to-configuration` would be run instead.
    if (!is_store_path(previous)) return `rollback-failed ${reason}; the previous system was not known when the switch began, so nothing was rolled back`;
    const blocking = switch_lock_holders();
    if (blocking.length > 0) return `rollback-failed ${reason}; nothing was rolled back, as the switch lock is still held by ${show_holders(blocking)}`;
    context.out.write(`Rolling back to ${previous}: ${reason}\n`);
    if (profile_link() !== previous_profile) {
      const generation = previous_profile.replace(/^system-/, "").replace(/-link$/, "");
      if (!/^[1-9][0-9]*$/.test(generation)) return `rollback-failed ${reason}; the previous system profile generation was not valid`;
      const reset = await context.program(context, [...raise, "nix-env", "-p", system_profile, "--switch-generation", generation], { echo: true });
      if (reset.exit_code !== 0) return `rollback-failed ${reason}; the system profile could not be reset`;
    }
    const activated = await context.program(context, [...raise, `${previous}/bin/switch-to-configuration`, watch.rollback_mode], { echo: true });
    return activated.exit_code === 0 ? `rolled-back ${reason}` : `rollback-failed ${reason}; the previous system did not activate cleanly`;
  };

  let deadline = now() + watch.activation_timeout * 1000;
  while (!has(watch_files.activated)) {
    // A rollback asked for while the activation still runs, as when X-Nix stops the switch, waits for it to end, since
    // rolling back under it would race it; one that never ends is rolled back at the deadline below.
    if (has(watch_files.rollback) && has(watch_files.ended)) return roll_back(read(folder, watch_files.rollback));
    if (now() >= deadline) return roll_back(watch.activation_reason);
    await sleep(look_interval_in_milliseconds);
  }
  deadline = now() + watch.confirm_window * 1000;
  for (;;) {
    // A rollback asked for by the health checks or by X-Nix wins over a confirmation that came with it.
    if (has(watch_files.rollback)) return roll_back(read(folder, watch_files.rollback));
    if (has(watch_files.confirmed)) return "confirmed";
    if (now() >= deadline) return watch.magic_rollback ? roll_back(watch.unconfirmed_reason) : `kept ${watch.unconfirmed_reason}`;
    await sleep(look_interval_in_milliseconds);
  }
}

// Writes a file in one rename, so a reader never sees half of it.
export function write_whole(path: string, text: string): void {
  writeFileSync(`${path}.part`, text);
  renameSync(`${path}.part`, path);
}

// A file of the folder as one trimmed line, so a reason read from it can never start a second marker line.
function read(folder: string, name: string): string {
  try {
    return one_line(readFileSync(join(folder, name), "utf8")).trim();
  } catch {
    // A file not written yet reads as empty.
    return "";
  }
}

// ── Start ────────────────────────────────────────────────────────────────────

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const folder = process.argv[2];
  if (folder === undefined) {
    process.stderr.write("Give the run's folder as the only argument\n");
    process.exit(2);
  }
  const sink = { write: (chunk: Buffer | string) => void process.stdout.write(chunk) };
  const context: Context = { out: sink, err: sink, signal: new AbortController().signal, own_groups: false, log: true, stdin: null, program: spawn_program };
  const outcome = await watch_switch(folder, context);
  write_whole(join(folder, watch_files.outcome), `${outcome}\n`);
}
