// The build absence of a deployment's target revision (revisions step 3). Once the target revision's evaluation names a
// system, the system must be built where the deployment builds (direct_on, as today) unless a cache serving the
// deployment already holds it. When neither is so, the deployment starts a Build there at once, named "revision", as
// its own job: with a building cache that Build is the cache's build, which also pushes. It waits, saying why, while:
//
//   - the system is being built anywhere, so a store path two deployments share is built once at a time;
//   - another system builds on its build host (build_gate.ts), the deployment runs another job, or its evaluation is due;
//   - the fleet is frozen;
//   - the last attempts failed: each is retried after retry_interval, doubled each time, and after store_path_attempts
//     the system waits for a newer revision or a person.
//
// A host whose running system is the target, and which builds its own system, counts as having built it. Pushing to
// the caches is the cache's own absence (Cache.resolve_absences).

import type { Cache } from "../cache.ts";
import { fleet_frozen } from "../fleet_freeze.ts";
import { short_revision } from "../nixos/flake.ts";
import { retry_due, running_build_of, store_path_attempts } from "../store_paths.ts";
import type { CacheEntry, SystemBuild } from "../store.ts";
import type { DeploymentTarget, RevisionEvaluation } from "../../shared/api_types.ts";
import { build_host_gate, deployment_waiter } from "./build_gate.ts";
import type { DeploymentCore } from "./core.ts";
import { sync_pending } from "./evaluation.ts";
import { launch_guarded, operation_for, record_failed_launch } from "./jobs.ts";
import { revision_driven, target_evaluation, target_revision } from "./targets.ts";

// ── Reads ────────────────────────────────────────────────────────────────────

// The target revision's successful evaluation, with the system it names, once the stored evaluation has taken it as
// its target; null for a deployment that does not evaluate per revision, or whose target is not evaluated yet.
export function target_system(d: DeploymentCore): (RevisionEvaluation & { out_path: string }) | null {
  if (!revision_driven(d)) return null;
  const row = target_evaluation(d);
  if (row?.state !== "succeeded" || row.out_path === null || d.evaluation().target !== row.out_path) return null;
  return row as RevisionEvaluation & { out_path: string };
}

// The caches that hold the deployment's system for it: those listing its configuration among their targets, named by
// its cache, or else serving its cache_url.
export function serving_caches(d: DeploymentCore): Cache[] {
  const name = d.attribute();
  if (name === null) return [];
  const url = d.settings.cache_url?.replace(/\/+$/, "") ?? null;
  return d.caches.filter((cache) => cache.settings.configurations.includes(name)
    && (d.settings.cache_id !== null ? cache.id === d.settings.cache_id : url !== null && cache.settings.cache_url.replace(/\/+$/, "") === url));
}

// The hosts the deployment builds on, by name, most preferred first.
export function build_hosts(d: DeploymentCore): string[] {
  const ranked = d.direct_agents();
  // No host at all is the server's own, as the agent pool picks it.
  return [...new Set((ranked.length === 0 ? [null] : ranked).map((host) => d.host_name(host)))];
}

// The successful build of the system on one of the deployment's build hosts, or null.
export function built_where(d: DeploymentCore, out_path: string): SystemBuild | null {
  const hosts = build_hosts(d);
  return d.store.system_builds(out_path).find((row) => row.state === "succeeded" && hosts.includes(row.builder_host)) ?? null;
}

// The entry of a serving cache that holds the system, or null.
export function held_by_cache(d: DeploymentCore, out_path: string): CacheEntry | null {
  for (const cache of serving_caches(d)) {
    const entry = d.store.cache_entry(cache.id, out_path);
    if (entry?.state === "present") return entry;
  }
  return null;
}

// ── The absence ──────────────────────────────────────────────────────────────

type Absence = { due: true; out_path: string; host: string; row: RevisionEvaluation } | { due: false; note: string };

// Whether the target's system must be built now, and where; or what makes it not absent, or what it waits on.
// `learn` keeps a host running the target as having built it, and the deployment as waiting for its build host, which
// a page's view leaves out.
export function build_absence(d: DeploymentCore, learn = true): Absence {
  const row = target_system(d);
  if (row === null) return { due: false, note: "The target revision has no evaluated system yet" };
  const out_path = row.out_path;
  const built = built_where(d, out_path);
  if (built !== null) return { due: false, note: `Built on ${built.builder_host}` };
  const held = held_by_cache(d, out_path);
  if (held !== null) return { due: false, note: `Held by the ${held.cache_id} cache` };
  // The host already runs the system, and builds its own: it has built it.
  const switch_host = d.host_name(d.agent_for("switch"));
  if (d.reading()?.current === out_path && build_hosts(d).includes(switch_host)) {
    if (learn) d.store.finish_system_build(out_path, switch_host, { state: "succeeded", job_id: null, started_epoch: d.now(), finished_epoch: d.now(), learnt: true });
    return { due: false, note: `Running on ${switch_host}` };
  }
  const running = running_build_of(d.store, out_path);
  if (running !== null) return { due: false, note: `Being built on ${running.builder_host} by job #${running.job_id}` };
  const host = d.host_name(d.agent_for("build"));
  const failed = d.store.system_build(out_path, host);
  if (failed?.state === "failed" && !retry_due(failed.attempts, failed.finished_epoch ?? failed.started_epoch, d.settings.retry_interval, d.now())) {
    const note = failed.attempts >= store_path_attempts
      ? `Its build on ${host} failed ${failed.attempts} times; it waits for a revision with another system or a Build`
      : `Its build on ${host} failed; tried again after the back-off`;
    return { due: false, note };
  }
  const frozen = fleet_frozen(d.store);
  if (frozen !== null) return { due: false, note: `Not built while ${frozen}` };
  const job = d.running_job();
  if (job !== null) return { due: false, note: `Waits for job #${job.id} (${job.kind}) to end` };
  if (sync_pending(d)) return { due: false, note: "Waits for the evaluation" };
  const blocker = build_host_gate.blocker(d.store, host, d.agents.own_host, deployment_waiter(d, d.settings.interval, learn));
  if (blocker !== null) return { due: false, note: `Waits to build on ${host}: ${blocker}` };
  return { due: true, out_path, host, row };
}

// Starts the Build the target's system lacks, naming its evaluation as the parent; answers whether it started one.
export async function resolve_build_absence(d: DeploymentCore): Promise<boolean> {
  const absence = build_absence(d);
  if (!absence.due) return false;
  const operation = operation_for(d, "build");
  const launched = await launch_guarded(d, "build", operation, "revision", false, absence.row.job_id);
  // A host that never answered started nothing, so a later cycle tries again.
  if (launched.unreachable) return false;
  const revision = d.store.revision(absence.row.revision_id);
  if (launched.job_id === null) {
    record_failed_launch(d, "build", operation, "revision", launched.error, absence.row.job_id);
    d.store.finish_system_build(absence.out_path, absence.host, { state: "failed", job_id: null, error: launched.error, started_epoch: d.now(), finished_epoch: d.now() });
    return false;
  }
  d.store.add_event(d.id, d.now(), "info", `Build of revision ${short_revision(revision?.commit ?? null)} started on ${absence.host}: its system is not built there and no cache holds it`);
  return true;
}

// ── View ─────────────────────────────────────────────────────────────────────

// Names joined as a sentence says them: "Main", "Main or Spare", "Main, Spare or Backup".
function listed(names: string[]): string {
  return names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} or ${names.at(-1)}`;
}

// What the deployment's target revision has come to, as its page shows it.
export function target_view(d: DeploymentCore): DeploymentTarget {
  const revision = target_revision(d);
  const evaluation = target_evaluation(d);
  const out_path = evaluation?.state === "succeeded" ? evaluation.out_path : null;
  const caches = serving_caches(d).map((cache) => ({ cache_id: cache.id, name: cache.settings.name, entry: out_path === null ? null : d.store.cache_entry(cache.id, out_path) }));
  const absence = build_absence(d, false);
  const missing = caches.filter((cache) => cache.entry?.state !== "present");
  return {
    revision, evaluation, build_hosts: build_hosts(d), builds: out_path === null ? [] : d.store.system_builds(out_path), caches,
    absence: absence.due ? { kind: "build", note: `To be built on ${absence.host}` }
      : out_path !== null && missing.length > 0 ? { kind: "push", note: `${absence.note}, not yet in ${listed(missing.map((cache) => cache.name))}` }
        : { kind: "none", note: absence.note },
  };
}
