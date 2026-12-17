// What X-Nix knows per store path: which hosts built each system (`system_builds`) and which caches hold it
// (`cache_entries`). Every build job that ends writes the builds of the store paths it reports; every check, build or
// push of a cache writes the entries of the targets its report names, present when the cache holds the whole closure and
// absent otherwise, and a check finding a target in its host's store notes it as built there. The reconciler reads them
// to find what is absent (see deployment/absences.ts and Cache.resolve_absences).

// ── Imports ──────────────────────────────────────────────────────────────────

import type { CacheSettings } from "./config.ts";
import { target_row, type Report } from "./nixos/attic.ts";
import type { Job, Store, SystemBuild } from "./store.ts";
import { is_store_path } from "../shared/operations.ts";

// ── Shapes ───────────────────────────────────────────────────────────────────

// How many failed attempts at building one store path on one host, or pushing it to one cache, are made before it waits
// for a newer revision or a person; each waits twice as long as the one before.
export const store_path_attempts = 3;

// What a cache waits before pushing a path again after a failed push, doubled with each failure.
export const push_retry_in_seconds = 900;

// ── Hosts ────────────────────────────────────────────────────────────────────

// The host a job ran on, by name: its agent's, or the server's own for a job the server ran.
export function job_host(job: Pick<Job, "agent">, own_host: string): string {
  return job.agent ?? own_host;
}

// ── Back-off ─────────────────────────────────────────────────────────────────

// Whether a failed attempt is tried again now: after `base` seconds, doubled with each failure, and not at all once
// store_path_attempts have failed.
export function retry_due(attempts: number, last_epoch: number, base: number, now: number): boolean {
  const at = retry_at(attempts, last_epoch, base);
  return at !== null && now >= at;
}

// When a failed build or push is tried again, or null once it has failed too often to be.
export function retry_at(attempts: number, last_epoch: number, base: number): number | null {
  if (attempts >= store_path_attempts) return null;
  return last_epoch + base * 2 ** Math.max(0, attempts - 1);
}

// Whether a build row is a build running now: its job still runs.
export function build_running(store: Store, row: SystemBuild): boolean {
  return row.state === "running" && row.job_id !== null && store.job(row.job_id)?.state === "running";
}

// The running build of a store path anywhere, so a path two deployments share is built once at a time.
export function running_build_of(store: Store, out_path: string): SystemBuild | null {
  return store.system_builds(out_path).find((row) => build_running(store, row)) ?? null;
}

// ── Writers ──────────────────────────────────────────────────────────────────

// Notes that a build job started building these store paths on its host.
export function note_builds_started(store: Store, job_id: number, host: string, paths: { out_path: string; drv_path?: string | null }[], now: number): void {
  for (const path of paths) if (is_store_path(path.out_path)) store.start_system_build(path.out_path, host, path.drv_path ?? null, job_id, now);
}

// Keeps how a finished build job ended for each store path it reports, then ends every build it was noted to run that it
// did not report. A job that reported no path ends them as it ended; one that reported others built something else, as a
// build that follows the branch's head does once the branch moved, so the paths it was noted for failed to build there.
export function note_builds_ended(store: Store, job: Job, host: string, built: { store_path: string | null; succeeded: boolean }[], now: number): void {
  const finished_epoch = job.finished_epoch ?? now;
  let reported = false;
  for (const entry of built) {
    if (entry.store_path === null || !is_store_path(entry.store_path)) continue;
    reported = true;
    store.finish_system_build(entry.store_path, host, {
      state: entry.succeeded ? "succeeded" : "failed", job_id: job.id, error: entry.succeeded ? null : job.error ?? "The build failed",
      started_epoch: job.started_epoch, finished_epoch,
    });
  }
  if (job.state === "succeeded" && reported) store.end_system_builds_of_job(job.id, "failed", "The build made another store path", finished_epoch);
  else store.end_system_builds_of_job(job.id, job.state === "succeeded" ? "succeeded" : "failed", job.error ?? "The build failed", finished_epoch);
}

// Writes what a cache's check, build or push reported of each target into the cache's entries, and notes each target
// found in its host's store as built there, and forgets the build of one found missing from it, so the cache does not
// push from a host that no longer holds the path. A target whose cache could not be asked is left as it was. A failed push
// counts as a failed attempt even when its report says what the cache lacks, so the next push waits out the back-off.
export function learn_from_report(store: Store, settings: CacheSettings, job: Job, host: string, report: Report, now: number): void {
  const push_failed = job.kind === "push" && job.state !== "succeeded";
  for (const [name, facts] of report.targets) {
    const path = facts.target;
    if (path === undefined || facts.error !== undefined) continue;
    if (facts.built === "1" && facts.local !== "0") {
      store.finish_system_build(path, host, { state: "succeeded", job_id: job.id, started_epoch: job.started_epoch, finished_epoch: now, learnt: true });
    } else if (facts.built === "0") {
      store.forget_succeeded_system_build(path, host);
    }
    if (facts.cache_error !== undefined) continue;
    const row = target_row(settings, name, facts, job.agent);
    if (row.pushed_ok) store.set_cache_entry(settings.id, path, "present", job.id, now);
    else if (push_failed) store.set_cache_entry(settings.id, path, "failed", job.id, now, job.error ?? "The push failed");
    else store.set_cache_entry(settings.id, path, "absent", job.id, now);
  }
  // A push its report did not settle failed, or ended without saying.
  for (const entry of store.cache_entries_of_job(job.id)) {
    if (entry.state !== "pushing") continue;
    if (job.state === "succeeded") store.set_cache_entry(settings.id, entry.out_path, "unknown", job.id, now);
    else store.set_cache_entry(settings.id, entry.out_path, "failed", job.id, now, job.error ?? "The push failed");
  }
}
