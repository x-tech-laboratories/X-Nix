// Unified rollout progress for a flake revision across its five stages:
// Recorded -> Evaluated (N/N) -> Built (N/N) -> Cached (N/N) -> Switched (N/N),
// with direct click-through targets for whatever is currently running, failed or held.

import type {
  DeploymentTarget, FlakeRevision, FlakeRollout, HostDeployment, RevisionEvaluation, RevisionRollout, RevisionSource, RolloutStage, RolloutStageState,
} from "../shared/api_types.ts";
import { build_hosts, held_by_cache, serving_caches } from "./deployment/absences.ts";
import type { Deployment } from "./deployment.ts";
import type { Poller } from "./poller.ts";
import type { Store } from "./store.ts";

const seen_by_label: Record<RevisionSource, string> = {
  read: "a flake read",
  update: "an update",
  head_watch: "the branch-head watch",
  push: "a push webhook",
};

interface ClickTarget {
  job_id: number | null;
  href_kind: RolloutStage["href_kind"];
  href_id: string | null;
}

const no_target: ClickTarget = { job_id: null, href_kind: null, href_id: null };

function host_target(d: Deployment): ClickTarget {
  return { job_id: null, href_kind: "host", href_id: d.host_name(d.settings.host) };
}

function job_target(job_id: number | null, fallback_kind: "host" | "cache" | "flake", fallback_id: string): ClickTarget {
  return job_id !== null
    ? { job_id, href_kind: "job", href_id: String(job_id) }
    : { job_id: null, href_kind: fallback_kind, href_id: fallback_id };
}

function stage_state(done: number, total: number, running: number, failed: number, held: number): RolloutStageState {
  if (total === 0) return "skipped";
  if (done >= total) return "done";
  if (running > 0) return "running";
  if (failed > 0) return "failed";
  if (held > 0) return "blocked";
  return "waiting";
}

function skipped_stage(note: string, target: ClickTarget = no_target): RolloutStage {
  return { done: 0, total: 0, running: 0, failed: 0, held: 0, state: "skipped", note, ...target };
}

function summarize_counts(label: string, done: number, total: number, running: number, failed: number, held: number, detail: string | null): string {
  const parts: string[] = [];
  if (running > 0) parts.push(`${running} running`);
  if (failed > 0) parts.push(`${failed} failed`);
  if (held > 0) parts.push(`${held} held`);
  const base = `${done}/${total} ${label}`;
  const with_counts = parts.length === 0 ? base : `${base} (${parts.join(", ")})`;
  return detail === null ? with_counts : `${with_counts}: ${detail}`;
}

// Picks the most relevant evaluation of a revision for a deployment (succeeded beats older retries).
function best_evaluation(rows: readonly RevisionEvaluation[], deployment_id: string): RevisionEvaluation | null {
  const mine = rows.filter((row) => row.deployment_id === deployment_id);
  return mine.find((row) => row.state === "succeeded") ?? mine[0] ?? null;
}

// Computes the five-stage rollout progress of one flake revision across the deployments following its flake.
export function revision_rollout(
  revision: FlakeRevision,
  deployments: readonly Deployment[],
  store: Store,
  targets?: ReadonlyMap<string, DeploymentTarget>,
): RevisionRollout {
  const target_of = (deployment: Deployment): DeploymentTarget => targets?.get(deployment.id) ?? deployment.target();
  const recorded: RolloutStage = {
    done: 1,
    total: 1,
    running: 0,
    failed: 0,
    held: revision.abandoned ? 1 : 0,
    state: revision.abandoned ? "blocked" : "done",
    note: revision.abandoned ? "Abandoned by a force push or reset" : `Recorded via ${seen_by_label[revision.seen_by]}`,
    ...job_target(revision.seen_by_job_id, "flake", revision.flake_id),
  };

  if (deployments.length === 0) {
    const empty = skipped_stage("No deployments use this flake", { job_id: null, href_kind: "flake", href_id: revision.flake_id });
    return { recorded, evaluated: empty, built: empty, cached: skipped_stage("No serving caches"), switched: empty };
  }

  const eval_rows = store.evaluations_for_revision(revision.id);
  const eval_by_deployment = new Map<string, RevisionEvaluation | null>();
  for (const d of deployments) eval_by_deployment.set(d.id, best_evaluation(eval_rows, d.id));

  // ── Evaluated ──────────────────────────────────────────────────────────────
  let eval_done = 0;
  let eval_running = 0;
  let eval_failed = 0;
  let eval_detail: string | null = null;
  let eval_running_target: ClickTarget | null = null;
  let eval_failed_target: ClickTarget | null = null;
  let eval_waiting_target: ClickTarget | null = null;
  let eval_done_target: ClickTarget | null = null;

  for (const d of deployments) {
    const ev = eval_by_deployment.get(d.id) ?? null;
    const host = d.host_name(d.settings.host);
    if (ev?.state === "succeeded") {
      eval_done += 1;
      eval_done_target ??= job_target(ev.job_id, "host", host);
    } else if (ev?.state === "running") {
      eval_running += 1;
      eval_running_target ??= job_target(ev.job_id, "host", host);
    } else if (ev?.state === "failed") {
      eval_failed += 1;
      eval_failed_target ??= job_target(ev.job_id, "host", host);
      eval_detail ??= ev.error;
    } else {
      eval_waiting_target ??= host_target(d);
    }
  }

  const evaluated_target = eval_running_target ?? eval_failed_target ?? eval_waiting_target ?? eval_done_target ?? no_target;
  const evaluated: RolloutStage = {
    done: eval_done,
    total: deployments.length,
    running: eval_running,
    failed: eval_failed,
    held: 0,
    state: stage_state(eval_done, deployments.length, eval_running, eval_failed, 0),
    note: summarize_counts("evaluated", eval_done, deployments.length, eval_running, eval_failed, 0, eval_detail),
    ...evaluated_target,
  };

  // ── Built ──────────────────────────────────────────────────────────────────
  let built_done = 0;
  let built_running = 0;
  let built_failed = 0;
  let built_held = 0;
  let built_detail: string | null = null;
  let built_running_target: ClickTarget | null = null;
  let built_failed_target: ClickTarget | null = null;
  let built_held_target: ClickTarget | null = null;
  let built_waiting_target: ClickTarget | null = null;
  let built_done_target: ClickTarget | null = null;

  for (const d of deployments) {
    const ev = eval_by_deployment.get(d.id) ?? null;
    const host = d.host_name(d.settings.host);
    if (ev?.state !== "succeeded" || ev.out_path === null) {
      built_waiting_target ??= host_target(d);
      continue;
    }
    const out_path = ev.out_path;
    const builds = store.system_builds(out_path);
    const hosts = build_hosts(d);
    const succeeded = builds.find((b) => b.state === "succeeded" && hosts.includes(b.builder_host)) ?? null;
    const cached_entry = held_by_cache(d, out_path);
    if (succeeded !== null || cached_entry !== null || d.reading()?.current === out_path) {
      built_done += 1;
      built_done_target ??= job_target(succeeded?.job_id ?? cached_entry?.job_id ?? null, "host", host);
      continue;
    }
    const running_build = builds.find((b) => b.state === "running") ?? null;
    if (running_build !== null) {
      built_running += 1;
      built_running_target ??= job_target(running_build.job_id, "host", host);
      continue;
    }
    const failed_build = builds.find((b) => b.state === "failed" && hosts.includes(b.builder_host))
      ?? builds.find((b) => b.state === "failed")
      ?? null;
    if (failed_build !== null) {
      built_failed += 1;
      built_failed_target ??= job_target(failed_build.job_id, "host", host);
      built_detail ??= failed_build.error;
      continue;
    }
    const target = target_of(d);
    if (target.revision?.id === revision.id && target.absence.kind === "none" && target.absence.note.length > 0) {
      built_held += 1;
      built_held_target ??= host_target(d);
      built_detail ??= target.absence.note;
    } else {
      built_waiting_target ??= host_target(d);
    }
  }

  const built_target = built_running_target ?? built_failed_target ?? built_held_target ?? built_waiting_target ?? built_done_target ?? no_target;
  const built: RolloutStage = {
    done: built_done,
    total: deployments.length,
    running: built_running,
    failed: built_failed,
    held: built_held,
    state: stage_state(built_done, deployments.length, built_running, built_failed, built_held),
    note: summarize_counts("built", built_done, deployments.length, built_running, built_failed, built_held, built_detail),
    ...built_target,
  };

  // ── Cached ─────────────────────────────────────────────────────────────────
  const cache_pairs: { cache_id: string; deployment: Deployment }[] = [];
  for (const d of deployments) {
    for (const cache of serving_caches(d)) cache_pairs.push({ cache_id: cache.id, deployment: d });
  }

  let cached: RolloutStage;
  if (cache_pairs.length === 0) {
    cached = skipped_stage("No serving caches");
  } else {
    let cache_done = 0;
    let cache_running = 0;
    let cache_failed = 0;
    let cache_detail: string | null = null;
    let cache_running_target: ClickTarget | null = null;
    let cache_failed_target: ClickTarget | null = null;
    let cache_waiting_target: ClickTarget | null = null;
    let cache_done_target: ClickTarget | null = null;

    for (const { cache_id, deployment } of cache_pairs) {
      const ev = eval_by_deployment.get(deployment.id) ?? null;
      if (ev?.state !== "succeeded" || ev.out_path === null) {
        cache_waiting_target ??= { job_id: null, href_kind: "cache", href_id: cache_id };
        continue;
      }
      const entry = store.cache_entry(cache_id, ev.out_path);
      if (entry?.state === "present") {
        cache_done += 1;
        cache_done_target ??= { job_id: entry.job_id, href_kind: "cache", href_id: cache_id };
      } else if (entry?.state === "pushing") {
        cache_running += 1;
        cache_running_target ??= job_target(entry.job_id, "cache", cache_id);
      } else if (entry?.state === "failed") {
        cache_failed += 1;
        cache_failed_target ??= job_target(entry.job_id, "cache", cache_id);
        cache_detail ??= entry.error;
      } else {
        cache_waiting_target ??= { job_id: null, href_kind: "cache", href_id: cache_id };
      }
    }

    const cached_target = cache_running_target ?? cache_failed_target ?? cache_waiting_target ?? cache_done_target ?? no_target;
    cached = {
      done: cache_done,
      total: cache_pairs.length,
      running: cache_running,
      failed: cache_failed,
      held: 0,
      state: stage_state(cache_done, cache_pairs.length, cache_running, cache_failed, 0),
      note: summarize_counts("cached", cache_done, cache_pairs.length, cache_running, cache_failed, 0, cache_detail),
      ...cached_target,
    };
  }

  // ── Switched ───────────────────────────────────────────────────────────────
  const host_rows = store.host_deployments_for_revision(revision.id);
  const host_rows_by_deployment = new Map<string, HostDeployment[]>();
  for (const row of host_rows) {
    const list = host_rows_by_deployment.get(row.deployment_id);
    if (list === undefined) host_rows_by_deployment.set(row.deployment_id, [row]);
    else list.push(row);
  }

  let switch_done = 0;
  let switch_running = 0;
  let switch_failed = 0;
  let switch_held = 0;
  let switch_detail: string | null = null;
  let switch_running_target: ClickTarget | null = null;
  let switch_failed_target: ClickTarget | null = null;
  let switch_held_target: ClickTarget | null = null;
  let switch_waiting_target: ClickTarget | null = null;
  let switch_done_target: ClickTarget | null = null;

  for (const d of deployments) {
    const ev = eval_by_deployment.get(d.id) ?? null;
    const host = d.host_name(d.settings.host);
    const rows = host_rows_by_deployment.get(d.id) ?? [];
    const confirmed = rows.find((row) => row.state === "confirmed") ?? null;
    if ((ev?.state === "succeeded" && ev.out_path !== null && d.reading()?.current === ev.out_path) || confirmed !== null) {
      switch_done += 1;
      switch_done_target ??= { job_id: confirmed?.job_id ?? null, href_kind: "host", href_id: host };
      continue;
    }

    const target = target_of(d);
    const targeting_this = target.revision?.id === revision.id;
    const active = rows.find((row) => row.state === "switching" || row.state === "activated") ?? null;
    if (active !== null || (targeting_this && target.host?.switch.state === "switching")) {
      switch_running += 1;
      const job_id = active?.job_id ?? target.host?.switch.job_id ?? null;
      switch_running_target ??= job_target(job_id, "host", host);
      continue;
    }

    const latest = rows[0] ?? null;
    if (latest?.state === "failed" || latest?.state === "rolled_back") {
      switch_failed += 1;
      switch_failed_target ??= job_target(latest.job_id, "host", host);
      switch_detail ??= latest.reason;
      continue;
    }

    if (targeting_this && target.host?.switch.state === "held") {
      switch_held += 1;
      switch_held_target ??= host_target(d);
      switch_detail ??= target.host.switch.note;
      continue;
    }

    if (latest?.state === "waiting") {
      switch_held += 1;
      switch_held_target ??= host_target(d);
      switch_detail ??= latest.reason;
      continue;
    }

    switch_waiting_target ??= host_target(d);
  }

  const switched_target = switch_running_target ?? switch_failed_target ?? switch_held_target ?? switch_waiting_target ?? switch_done_target ?? no_target;
  const switched: RolloutStage = {
    done: switch_done,
    total: deployments.length,
    running: switch_running,
    failed: switch_failed,
    held: switch_held,
    state: stage_state(switch_done, deployments.length, switch_running, switch_failed, switch_held),
    note: summarize_counts("switched", switch_done, deployments.length, switch_running, switch_failed, switch_held, switch_detail),
    ...switched_target,
  };

  return { recorded, evaluated, built, cached, switched };
}

// Builds a DeploymentTarget cache once for a set of deployments.
export function deployment_targets(deployments: readonly Deployment[]): Map<string, DeploymentTarget> {
  const targets = new Map<string, DeploymentTarget>();
  for (const d of deployments) targets.set(d.id, d.target());
  return targets;
}

// The latest revision rollout for every declared flake that has at least one recorded revision.
export function flake_rollouts(poller: Poller, store: Store): FlakeRollout[] {
  const all_deployments = [...poller.deployments.values()];
  const result: FlakeRollout[] = [];
  for (const flake of poller.flakes.values()) {
    const revision = store.latest_revision(flake.id) ?? store.revisions(flake.id, 1)[0] ?? null;
    if (revision === null) continue;
    const deployments = all_deployments.filter((d) => d.settings.flake_id === flake.id);
    const targets = deployment_targets(deployments);
    result.push({
      flake_id: flake.id,
      flake_name: flake.settings.name,
      revision,
      rollout: revision_rollout(revision, deployments, store, targets),
    });
  }
  return result;
}
