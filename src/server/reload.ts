// Reading the config again while the server runs, on SIGHUP (`systemctl reload x-nix`): what each host, flake,
// deployment and cache does, and the fleet's settings, take effect at once, as every part reads its settings each time
// it acts. What wires the parts together, or belongs to the base app, waits for a restart, and the log names each such
// key: a host, flake, deployment or cache added or removed, a deployment moved to another host, provisioning, the
// notification channels, and the base app's own keys such as the database and sign-in lifetimes.

// ── Imports ──────────────────────────────────────────────────────────────────

import { isDeepStrictEqual } from "node:util";

import type { CacheSettings, Config, DeploymentSettings, FleetSettings, FlakeSettings, HostSettings } from "./config.ts";

// ── Shapes ───────────────────────────────────────────────────────────────────

// A part of X-Nix whose settings a reload may replace.
interface Settled<Settings> {
  settings: Settings;
}

export interface LiveParts {
  hosts: Iterable<Settled<HostSettings>>;
  flakes: Iterable<Settled<FlakeSettings>>;
  deployments: Iterable<Settled<DeploymentSettings>>;
  caches: Iterable<Settled<CacheSettings>>;
  fleet: { settings: FleetSettings };
}

// What a reload changed now, and what it left for a restart, each as a line for the log.
export interface ReloadOutcome {
  applied: string[];
  restart: string[];
}

// The config's own keys, which X-Nix reads; every other key is the base app's, read once at start.
export const own_keys = ["hosts", "flakes", "deployments", "caches", "provisioning", "fleet", "notifications"];

// The deployment settings that tie it to another part, which a reload cannot rewire.
const deployment_restart_keys: (keyof DeploymentSettings)[] = ["host"];

// ── Reloading ────────────────────────────────────────────────────────────────

// The keys whose values differ between two objects.
function changed_keys<Value extends object>(before: Value, after: Value): string[] {
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  return [...keys].filter((key) => !isDeepStrictEqual((before as Record<string, unknown>)[key], (after as Record<string, unknown>)[key])).sort();
}

// Gives each live part of one kind its new settings, unless a key that needs a restart changed; answers the parts changed.
function settle<Settings extends object>(
  kind: string, live: Iterable<Settled<Settings>>, next: Settings[], id_of: (settings: Settings) => string, outcome: ReloadOutcome,
  restart_keys: string[] = [],
): Settled<Settings>[] {
  const parts = new Map([...live].map((part) => [id_of(part.settings), part]));
  const wanted = new Map(next.map((settings) => [id_of(settings), settings]));
  const added = [...wanted.keys()].filter((id) => !parts.has(id));
  const removed = [...parts.keys()].filter((id) => !wanted.has(id));
  if (added.length > 0) outcome.restart.push(`${kind} added: ${added.join(", ")}`);
  if (removed.length > 0) outcome.restart.push(`${kind} removed: ${removed.join(", ")}`);
  const changed: Settled<Settings>[] = [];
  for (const [id, part] of parts) {
    const settings = wanted.get(id);
    if (settings === undefined) continue;
    const keys = changed_keys(part.settings, settings);
    if (keys.length === 0) continue;
    const blocked = keys.filter((key) => restart_keys.includes(key));
    if (blocked.length > 0) {
      outcome.restart.push(`${kind} '${id}': ${blocked.join(", ")}`);
      continue;
    }
    part.settings = settings;
    outcome.applied.push(`${kind} '${id}': ${keys.join(", ")}`);
    changed.push(part);
  }
  return changed;
}

// Applies a newly read config to the running parts. `raw` and `next_raw` are the files as read, for the base app's keys.
export function apply_config(
  current: Config, next: Config, live: LiveParts, raw: Record<string, unknown>, next_raw: Record<string, unknown>,
): { outcome: ReloadOutcome; changed: Settled<object>[] } {
  const outcome: ReloadOutcome = { applied: [], restart: [] };
  const changed: Settled<object>[] = [
    ...settle("host", live.hosts, next.hosts, (settings) => settings.id, outcome),
    ...settle("flake", live.flakes, next.flakes, (settings) => settings.id, outcome),
    ...settle("deployment", live.deployments, next.deployments, (settings) => settings.id, outcome, deployment_restart_keys),
    ...settle("cache", live.caches, next.caches, (settings) => settings.id, outcome),
  ];
  const fleet_keys = changed_keys(live.fleet.settings, next.fleet);
  if (fleet_keys.length > 0) {
    live.fleet.settings = next.fleet;
    outcome.applied.push(`fleet: ${fleet_keys.join(", ")}`);
  }
  if (!isDeepStrictEqual(current.provisioning, next.provisioning)) outcome.restart.push(`provisioning: ${changed_keys(current.provisioning, next.provisioning).join(", ")}`);
  if (!isDeepStrictEqual(current.notifications, next.notifications)) outcome.restart.push("notifications");
  const base_keys = [...new Set([...Object.keys(raw), ...Object.keys(next_raw)])].filter((key) => !own_keys.includes(key));
  const base_changed = base_keys.filter((key) => !isDeepStrictEqual(raw[key], next_raw[key])).sort();
  if (base_changed.length > 0) outcome.restart.push(`the base app's ${base_changed.join(", ")}`);
  return { outcome, changed };
}

// The log lines a reload writes.
export function reload_notes(outcome: ReloadOutcome): { level: "info" | "warn"; message: string }[] {
  const notes: { level: "info" | "warn"; message: string }[] = [];
  notes.push({ level: "info", message: outcome.applied.length === 0 ? "Read the config again; nothing that applies without a restart changed" : `Read the config again and applied ${outcome.applied.join("; ")}` });
  if (outcome.restart.length > 0) notes.push({ level: "warn", message: `These config changes take effect only after a restart: ${outcome.restart.join("; ")}` });
  return notes;
}
