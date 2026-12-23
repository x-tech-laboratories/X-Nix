// Prunes the history older than the retention: finished jobs, builds, events, fleet runs, abandoned flake revisions, and
// the builds of systems and cache entries of store paths no kept evaluation names,
// keeping the newest of each owner's kind whatever their age, every running job, every job something still names by id,
// such as a waiting switch, a cache's last Build all, a kept fleet run or a build, and every revision a kept job names.

// ── Imports ──────────────────────────────────────────────────────────────────

import type { PruneCounts, PruneLimits, Store } from "./store.ts";

// ── Shapes ───────────────────────────────────────────────────────────────────

// How often the history is pruned, and how long after the start the first pass runs.
const prune_interval_in_milliseconds = 6 * 3600 * 1000;
const first_prune_delay_in_milliseconds = 60 * 1000;

// What each owner keeps whatever its age: the newest jobs of each kind and builds of each target, and the newest events.
export const kept_per_kind = 20;
export const kept_events_per_owner = 100;
export const kept_fleet_runs = 20;

// Installs and media point at keys and store paths outside the database, and are few, so they are never pruned.
const lasting_kinds = ["install", "media"] as const;

// ── Pruning ──────────────────────────────────────────────────────────────────

// Prunes everything older than the retention in one transaction, answering how much went.
export function prune_history(store: Store, retention_in_seconds: number, now: number): PruneCounts {
  const limits: PruneLimits = {
    before_epoch: now - retention_in_seconds, kept_per_kind, kept_events_per_owner, kept_fleet_runs, lasting_kinds: [...lasting_kinds],
  };
  return store.transaction(() => {
    const fleet_runs = store.prune_fleet_runs(limits);
    const builds = store.prune_builds(limits);
    const kept_ids = new Set<number>();
    for (const document of store.referencing_documents()) collect_job_ids(document, kept_ids);
    const jobs = store.prune_jobs(limits, kept_ids);
    const revisions = store.prune_revisions(limits);
    const events = store.prune_events(limits);
    const store_paths = store.prune_store_paths(limits);
    const host_deployments = store.prune_host_deployments(limits);
    return { jobs, revisions, builds, events, fleet_runs, store_paths, host_deployments };
  });
}

// Clears the whole history at once, as an admin asks: every finished job and its output, build, event, finished fleet
// run and metric sample. Kept, as the prune keeps them, are running jobs, the jobs a reading, waiting switch or
// provisioned agent key still names, installs and media; settings, readings, accounts and the freeze are not history.
export function clear_history(store: Store, now: number): PruneCounts & { samples: number } {
  const limits: PruneLimits = {
    before_epoch: now + 1, kept_per_kind: 0, kept_events_per_owner: 0, kept_fleet_runs: 0, lasting_kinds: [...lasting_kinds],
  };
  return store.transaction(() => {
    const fleet_runs = store.prune_fleet_runs(limits);
    const builds = store.prune_builds(limits);
    const kept_ids = new Set<number>();
    for (const document of store.referencing_documents()) collect_job_ids(document, kept_ids);
    const jobs = store.prune_jobs(limits, kept_ids);
    const revisions = store.prune_revisions(limits);
    const events = store.prune_events(limits);
    const store_paths = store.prune_store_paths(limits);
    const host_deployments = store.prune_host_deployments(limits);
    const samples = store.clear_samples();
    return { jobs, revisions, builds, events, fleet_runs, store_paths, host_deployments, samples };
  });
}

// Prunes now and then on a timer, with null for a retention that keeps everything; answers a function that stops it.
export function keep_pruning(store: Store, retention_in_seconds: number | null, log: (message: string) => void, now = () => Math.floor(Date.now() / 1000)): () => void {
  if (retention_in_seconds === null) return () => {};
  const pass = () => {
    try {
      const counts = prune_history(store, retention_in_seconds, now());
      const total = counts.jobs + counts.revisions + counts.builds + counts.events + counts.fleet_runs;
      const revisions = counts.revisions === 0 ? "" : `, with ${counts.revisions} abandoned flake revisions`;
      if (total > 0) log(`Pruned ${counts.jobs} jobs, ${counts.builds} builds, ${counts.events} events and ${counts.fleet_runs} fleet runs past the retention${revisions}`);
    } catch (error) {
      log(`Could not prune the history: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  const first = setTimeout(pass, first_prune_delay_in_milliseconds);
  const timer = setInterval(pass, prune_interval_in_milliseconds);
  first.unref();
  timer.unref();
  return () => {
    clearTimeout(first);
    clearInterval(timer);
  };
}

// ── Helpers ──────────────────────────────────────────────────────────────────

// Adds every job id a stored document names: any number under a key naming a job, such as job_id, step_job_id,
// held_build, target_found_by, checked_by or stopped_jobs, however deeply it sits.
export function collect_job_ids(document: unknown, ids: Set<number>, names_job = false): void {
  if (typeof document === "number") {
    if (names_job && Number.isInteger(document)) ids.add(document);
    return;
  }
  if (Array.isArray(document)) {
    for (const item of document) collect_job_ids(item, ids, names_job);
    return;
  }
  if (typeof document !== "object" || document === null) return;
  for (const [key, value] of Object.entries(document)) collect_job_ids(value, ids, /job/.test(key) || key === "held_build" || key === "target_found_by" || key === "checked_by");
}
