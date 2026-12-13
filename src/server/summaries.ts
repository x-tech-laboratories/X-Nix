// Short answers for other apps, such as a monitoring dashboard, which would otherwise evaluate the flake themselves: each
// deployment's drift (whether its host runs what the flake builds) and each cache's coverage (whether every target is
// built and pushed). Both read what X-Nix's own cycles last found; neither evaluates or asks a host anything.

// ── Imports ──────────────────────────────────────────────────────────────────

import type { Cache } from "./cache.ts";
import type { Status } from "./config.ts";
import type { Deployment } from "./deployment.ts";
import { targets, type TargetRow } from "./nixos/attic.ts";

// ── Drift ────────────────────────────────────────────────────────────────────

// in_sync: the host runs the system the flake evaluates to. drifted: it runs another. evaluating: a fresh evaluation
// runs or is due before drift can be judged. eval_failed: the flake did not evaluate. unavailable: the host, or the host
// evaluating for it, could not be reached. unknown: nothing has been read yet.
export type DriftState = "in_sync" | "drifted" | "evaluating" | "eval_failed" | "unavailable" | "unknown";

export interface DriftEntry {
  id: string;
  name: string;
  // The host it runs on, by its agent's name.
  host: string | null;
  configuration: string | null;
  state: DriftState;
  // The deployment's status as its page shows it, or null before its first reading.
  status: Status | null;
  running: string | null;
  booted: string | null;
  // The system the flake last evaluated to.
  target: string | null;
  reboot_required: boolean | null;
  flake_revision: string | null;
  checked_epoch: number | null;
  evaluated_epoch: number | null;
  // Since when the host has run another system than the flake's, while it drifts.
  drift_since_epoch: number | null;
  // Since when the host has run the flake's system, while it does.
  in_sync_since_epoch: number | null;
  eval_error: string | null;
}

export function drift_entry(deployment: Deployment): DriftEntry {
  const reading = deployment.reading();
  const evaluation = deployment.evaluation();
  const unreachable = reading?.status === "unavailable" || (evaluation.eval_error !== null && evaluation.eval_unreachable);
  let state: DriftState;
  if (reading === null) state = "unknown";
  else if (unreachable) state = "unavailable";
  else if (evaluation.eval_error !== null) state = "eval_failed";
  else if (reading.up_to_date === true) state = "in_sync";
  else if (reading.up_to_date === false) state = "drifted";
  else state = deployment.sync_pending() ? "evaluating" : "unknown";
  return {
    id: deployment.settings.id,
    name: deployment.settings.name,
    host: deployment.host?.name ?? null,
    configuration: deployment.settings.configuration,
    state,
    status: reading?.status ?? null,
    running: reading?.current ?? null,
    booted: reading?.booted ?? null,
    target: evaluation.target,
    reboot_required: reading?.reboot_required ?? null,
    flake_revision: evaluation.flake_revision,
    checked_epoch: reading?.checked_epoch ?? null,
    evaluated_epoch: evaluation.evaluated_epoch,
    drift_since_epoch: state === "drifted" ? evaluation.drift_since_epoch : null,
    in_sync_since_epoch: state === "in_sync" ? (evaluation.in_sync?.since_epoch ?? null) : null,
    eval_error: evaluation.eval_error,
  };
}

// ── Coverage ─────────────────────────────────────────────────────────────────

// pushed: built and its whole closure is in the cache. partly_pushed: built, but the cache lacks some of its own paths.
// not_built: the latest revision's system is not in the building host's store. eval_failed: it did not evaluate.
// unchecked: no check has reached it yet.
export type CoverageState = "pushed" | "partly_pushed" | "not_built" | "eval_failed" | "unchecked";

export interface CoverageTarget {
  name: string;
  state: CoverageState;
  // The store path the latest revision evaluates to.
  target: string | null;
  // How many of the closure's own paths the cache should hold, and how many it lacks.
  own: number | null;
  missing_count: number;
  status: Status | null;
  summary: string | null;
  eval_error: string | null;
}

export interface CoverageEntry {
  id: string;
  name: string;
  cache_url: string;
  // The cache's status as its page shows it, or null before its first check.
  status: Status | null;
  // The flake revision the targets were evaluated at.
  revision: string | null;
  checked_epoch: number | null;
  evaluated_epoch: number | null;
  // How many targets are in each state.
  counts: Record<CoverageState, number>;
  targets: CoverageTarget[];
}

function target_state(row: TargetRow | undefined): CoverageState {
  if (row === undefined) return "unchecked";
  if (row.eval_error !== null) return "eval_failed";
  if (row.built === null) return "unchecked";
  if (!row.built) return "not_built";
  return row.pushed_ok ? "pushed" : "partly_pushed";
}

export function coverage_entry(cache: Cache): CoverageEntry {
  const reading = cache.reading();
  const rows = new Map((reading?.rows ?? []).map((row) => [row.name, row]));
  const counts: Record<CoverageState, number> = { pushed: 0, partly_pushed: 0, not_built: 0, eval_failed: 0, unchecked: 0 };
  // Every tracked target, so one the last check never reached still shows, as unchecked.
  const covered = targets(cache.settings).map(([name]): CoverageTarget => {
    const row = rows.get(name);
    const state = target_state(row);
    counts[state] += 1;
    return {
      name, state, target: row?.target ?? null, own: row?.own ?? null, missing_count: row?.missing_count ?? 0,
      status: row?.status ?? null, summary: row?.summary ?? null, eval_error: row?.eval_error ?? null,
    };
  });
  return {
    id: cache.settings.id,
    name: cache.settings.name,
    cache_url: cache.settings.cache_url,
    status: reading?.status ?? null,
    revision: reading?.revision ?? null,
    checked_epoch: reading?.checked_epoch ?? null,
    evaluated_epoch: reading?.evaluated_epoch ?? null,
    counts,
    targets: covered,
  };
}
