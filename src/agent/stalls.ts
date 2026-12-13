// Notes a long run's stall in its own output through X-Libs' agent/stalls, naming the Nix locks a stalled switch most
// often waits for and marking each line so the server picks the notes out; and clears the stale Nix fetcher locks that
// keep every fetch of an input waiting.

// ── Imports ──────────────────────────────────────────────────────────────────

import { closeSync, fstatSync, openSync, readdirSync, statSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { watch_for_stalls as watch, type KnownLock, type StallWatch, type StallWatchOptions } from "@x-tech-laboratories/x-app-agent/stalls";

import { mark_prefix, stall_mark } from "../shared/operations.ts";

// ── Settings ─────────────────────────────────────────────────────────────────

export const nix_database_lock = "/nix/var/nix/db/big-lock";
export const switch_lock = "/run/nixos/switch-to-configuration.lock";

const known_locks: Record<string, KnownLock> = {
  [nix_database_lock]: {
    name: "the Nix store database",
    hint:
      "A newer Nix needs the store database to itself to upgrade it; long-lived Nix clients, such as a language server, keep it from getting it. " +
      "close_nix_lock_holders stops them on its own.",
  },
  [switch_lock]: { name: "the switch lock, held by another switch" },
};

// ── Watching ─────────────────────────────────────────────────────────────────

// Marks each note with the run's marker token after the mark, when the server issued one.
export function watch_for_stalls(root: number, write: (text: string) => void, options: StallWatchOptions = {}, marker_token: string | null = null): StallWatch {
  return watch(root, write, { known_locks, mark: mark_prefix(stall_mark, marker_token), ...options });
}

// ── Fetcher locks ────────────────────────────────────────────────────────────

// Where Nix keeps its fetcher locks for the user running it, as Nix's getCacheDir finds its cache.
export function fetcher_locks_dir(env: NodeJS.ProcessEnv = process.env): string {
  const cache = env.NIX_CACHE_HOME || join(env.XDG_CACHE_HOME || join(env.HOME || homedir(), ".cache"), "nix");
  return join(cache, "fetcher-locks");
}

// Removes each lock file Nix marked stale but left in place. Nix writes a byte into a lock file it is done with after
// unlinking it, and a process that locks a file with content opens the path again; while such a file stays at its path,
// every fetch of that input loops forever, "waiting for another Nix process to finish fetching input". Returns the
// paths removed.
export function clear_stale_fetcher_locks(dir: string = fetcher_locks_dir()): string[] {
  const removed: string[] = [];
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    // No folder yet, so nothing to clear.
    return removed;
  }
  for (const name of names) {
    if (!name.endsWith(".lock")) continue;
    const path = join(dir, name);
    try {
      const fd = openSync(path, "r");
      try {
        const opened = fstatSync(fd);
        const now = statSync(path);
        if (opened.size === 0 || opened.ino !== now.ino || opened.dev !== now.dev) continue;
        unlinkSync(path);
        removed.push(path);
      } finally {
        closeSync(fd);
      }
    } catch {
      // A lock gone or busy since it was listed is left alone.
      continue;
    }
  }
  return removed;
}
