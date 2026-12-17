// What X-Nix offers a dashboard's cards: the hosts, deployments, flakes and caches as they are now, the jobs and builds
// that ran, and the store and cache readings kept over time, each as plain rows with named fields a card filters,
// groups and measures.

import type { DataField, DataRow, DataSet } from "@x-tech-laboratories/x-app/dashboard";
import { duration, size } from "@x-tech-laboratories/x-app/web/format";
import type { BuildRecord, Cache, Deployment, Flake, Host, Job, Sample, Status } from "./api.ts";
import type { AgentPresence } from "../shared/agent_presence.ts";

// ── Shared values ────────────────────────────────────────────────────────────

const status_names = ["OK", "Warning", "Unreachable", "Failed", "Not read yet"] as const;

const status_colors: Record<string, string> = {
  OK: "var(--status-success)",
  Warning: "var(--status-warning)",
  Unreachable: "var(--series-2)",
  Failed: "var(--status-danger)",
  "Not read yet": "var(--text-tertiary)",
};

export function status_name(status: Status | null): string {
  if (status === null) return "Not read yet";
  return { online: "OK", info: "OK", warning: "Warning", unavailable: "Unreachable", failed: "Failed" }[status];
}

const status_severity: Record<Status, number> = { online: 0, info: 1, unavailable: 2, warning: 3, failed: 4 };

// The worse of a host's own status and its deployment's.
export function worse_status(host: Host, deployment: Deployment | null): Status | null {
  const statuses = [host.reading?.status, deployment?.reading?.status].filter((status): status is Status => status !== undefined);
  return statuses.length === 0 ? null : statuses.reduce((worst, status) => (status_severity[status] > status_severity[worst] ? status : worst));
}

const sync_names = ["In sync", "Drifting", "Evaluation failed", "Evaluation unreachable", "Not evaluated yet"] as const;

const sync_colors: Record<string, string> = {
  "In sync": "var(--status-success)",
  Drifting: "var(--status-warning)",
  "Evaluation failed": "var(--status-danger)",
  "Evaluation unreachable": "var(--status-warning)",
  "Not evaluated yet": "var(--text-tertiary)",
};

// Whether a deployment runs what its flake describes.
export function sync_name(deployment: Deployment): (typeof sync_names)[number] {
  if (deployment.evaluation.eval_error !== null) return deployment.evaluation.eval_unreachable ? "Evaluation unreachable" : "Evaluation failed";
  const up_to_date = deployment.reading?.up_to_date ?? null;
  if (up_to_date === null) return "Not evaluated yet";
  return up_to_date ? "In sync" : "Drifting";
}

const reboot_colors: Record<string, string> = { Booted: "var(--status-success)", "Reboot needed": "var(--status-warning)", "Not read yet": "var(--text-tertiary)" };

function reboot_name(required: boolean | null | undefined): string {
  if (required === null || required === undefined) return "Not read yet";
  return required ? "Reboot needed" : "Booted";
}

const outcome_colors: Record<string, string> = {
  succeeded: "var(--status-success)", failed: "var(--status-danger)", running: "var(--accent)", stopped: "var(--text-tertiary)", superseded: "var(--border-hover)",
};

const percent = (value: number): string => `${Math.round(value)}%`;
const whole = (value: number): string => Math.round(value).toLocaleString();
const days = (value: number): string => `${Math.round(value)} d`;

const status_field: DataField = { id: "status", label: "Status", kind: "text", order: status_names, colors: status_colors };
const sync_field: DataField = { id: "sync", label: "In sync", kind: "text", order: sync_names, colors: sync_colors };
const reboot_field: DataField = { id: "reboot", label: "Reboot", kind: "text", order: ["Booted", "Reboot needed", "Not read yet"], colors: reboot_colors };

const day_in_seconds = 86400;

const agent_names = ["Connected", "Reconnecting", "Asleep", "Offline", "This server"] as const;

const agent_colors: Record<string, string> = {
  Connected: "var(--status-success)",
  Reconnecting: "var(--status-info)",
  Asleep: "var(--text-tertiary)",
  Offline: "var(--status-warning)",
  "This server": "var(--series-1)",
};

// ── Hosts ────────────────────────────────────────────────────────────────────

export const hosts_set: DataSet = {
  id: "hosts",
  label: "Hosts",
  fields: [
    { id: "name", label: "Host", kind: "text" },
    status_field,
    { id: "agent", label: "Agent", kind: "text", order: agent_names, colors: agent_colors },
    { ...sync_field, order: [...sync_names, "No deployment"] },
    reboot_field,
    { id: "attention", label: "Needs attention", kind: "text", order: ["Needs attention", "Fine"], colors: { "Needs attention": "var(--status-warning)", Fine: "var(--status-success)" } },
    { id: "version", label: "NixOS version", kind: "text" },
    { id: "store_used_percent", label: "Store used", kind: "number", format: percent },
    { id: "store_used_bytes", label: "Store used size", kind: "number", format: size },
    { id: "store_size_bytes", label: "Store disk size", kind: "number", format: size },
    { id: "store_paths", label: "Store paths", kind: "number", format: whole },
    { id: "generations", label: "Generations", kind: "number", format: whole },
  ],
};

// A host's agent as the Agents donut names it, from how it is present now.
export function agent_name(presence: AgentPresence): (typeof agent_names)[number] {
  const names: Record<AgentPresence, (typeof agent_names)[number]> = { connected: "Connected", reconnecting: "Reconnecting", asleep: "Asleep", offline: "Offline", server: "This server" };
  return names[presence];
}

export function host_row(host: Host, deployment: Deployment | null, needs_attention: boolean, presence: AgentPresence): DataRow {
  const store = host.reading?.store ?? null;
  return {
    name: host.display_name,
    status: status_name(worse_status(host, deployment)),
    agent: agent_name(presence),
    sync: deployment === null ? "No deployment" : sync_name(deployment),
    reboot: reboot_name(deployment?.reading?.reboot_required ?? host.system?.reboot_required),
    attention: needs_attention ? "Needs attention" : "Fine",
    version: host.system?.version ?? null,
    store_used_percent: store?.used_percent ?? null,
    store_used_bytes: store?.used_bytes ?? null,
    store_size_bytes: store?.size_bytes ?? null,
    store_paths: store?.paths ?? null,
    generations: store?.generations ?? null,
  };
}

// ── Deployments ──────────────────────────────────────────────────────────────

export const deployments_set: DataSet = {
  id: "deployments",
  label: "Deployments",
  fields: [
    { id: "name", label: "Deployment", kind: "text" },
    { id: "host", label: "Host", kind: "text" },
    { id: "flake", label: "Flake", kind: "text" },
    status_field,
    sync_field,
    reboot_field,
    { id: "pin", label: "Pinned", kind: "text", order: ["Pinned", "Not pinned"] },
    { id: "generation", label: "Generation", kind: "number", format: whole },
    { id: "switched", label: "Last switched", kind: "time", clock: "seconds" },
    { id: "drifting_since", label: "Drifting since", kind: "time", clock: "seconds" },
  ],
};

export function deployment_row(deployment: Deployment): DataRow {
  return {
    name: deployment.name,
    host: deployment.host_name,
    flake: deployment.flake_id ?? deployment.flake,
    status: status_name(deployment.reading?.status ?? null),
    sync: sync_name(deployment),
    reboot: reboot_name(deployment.reading?.reboot_required),
    pin: deployment.pin === null ? "Not pinned" : "Pinned",
    generation: deployment.reading?.generation ?? null,
    switched: deployment.reading?.switched_epoch ?? null,
    drifting_since: deployment.evaluation.drift_since_epoch,
  };
}

// ── Flakes ───────────────────────────────────────────────────────────────────

const input_names = ["Needs update", "Up to date", "No age limit", "Not read yet"] as const;

export const flakes_set: DataSet = {
  id: "flakes",
  label: "Flakes",
  fields: [
    { id: "name", label: "Flake", kind: "text" },
    status_field,
    { id: "inputs_state", label: "Inputs", kind: "text", order: input_names, colors: { "Needs update": "var(--status-warning)", "Up to date": "var(--status-success)", "No age limit": "var(--series-3)", "Not read yet": "var(--text-tertiary)" } },
    { id: "last_update", label: "Last update", kind: "text", order: ["Succeeded", "Failed", "Never"], colors: { Succeeded: "var(--status-success)", Failed: "var(--status-danger)", Never: "var(--text-tertiary)" } },
    { id: "oldest_input_days", label: "Oldest input age", kind: "number", format: days },
    { id: "inputs", label: "Inputs count", kind: "number", format: whole },
    { id: "deployments", label: "Deployments", kind: "number", format: whole },
    { id: "caches", label: "Caches", kind: "number", format: whole },
    { id: "changed", label: "Last changed", kind: "time", clock: "seconds" },
  ],
};

// Whether a flake's oldest input is older than the age the flake allows.
export function inputs_state(flake: Flake, now_in_seconds: number): (typeof input_names)[number] {
  const oldest = flake.reading?.inputs_last_modified_epoch ?? null;
  if (flake.reading === null || oldest === null) return "Not read yet";
  if (flake.max_input_age === null) return "No age limit";
  return now_in_seconds - oldest > flake.max_input_age ? "Needs update" : "Up to date";
}

export function flake_row(flake: Flake, now_in_seconds: number): DataRow {
  const oldest = flake.reading?.inputs_last_modified_epoch ?? null;
  return {
    name: flake.name,
    status: status_name(flake.reading?.status ?? null),
    inputs_state: inputs_state(flake, now_in_seconds),
    last_update: flake.last_update === null ? "Never" : flake.last_update.succeeded ? "Succeeded" : "Failed",
    oldest_input_days: oldest === null ? null : (now_in_seconds - oldest) / day_in_seconds,
    inputs: flake.reading?.inputs.length ?? null,
    deployments: flake.deployments.length,
    caches: flake.caches.length,
    changed: flake.reading?.last_modified_epoch ?? null,
  };
}

// ── Caches ───────────────────────────────────────────────────────────────────

export const caches_set: DataSet = {
  id: "caches",
  label: "Caches",
  fields: [
    { id: "name", label: "Cache", kind: "text" },
    status_field,
    { id: "server", label: "Server", kind: "text", order: ["Healthy", "Unhealthy", "Not read yet"], colors: { Healthy: "var(--status-success)", Unhealthy: "var(--status-danger)", "Not read yet": "var(--text-tertiary)" } },
    { id: "targets", label: "Targets", kind: "number", format: whole },
    { id: "built", label: "Targets built", kind: "number", format: whole },
    { id: "missing_paths", label: "Paths missing", kind: "number", format: whole },
    { id: "size_bytes", label: "Size", kind: "number", format: size },
  ],
};

export function cache_row(cache: Cache): DataRow {
  const rows = cache.reading?.rows ?? null;
  const healthy = cache.server?.healthy ?? null;
  return {
    name: cache.name,
    status: status_name(cache.reading?.status ?? null),
    server: healthy === null ? "Not read yet" : healthy ? "Healthy" : "Unhealthy",
    targets: cache.targets.length,
    built: rows === null ? null : rows.filter((row) => row.built === true).length,
    missing_paths: rows === null ? null : rows.reduce((sum, row) => sum + row.missing_count, 0),
    size_bytes: cache.server?.size_bytes ?? null,
  };
}

// ── Jobs and builds ──────────────────────────────────────────────────────────

export const jobs_set: DataSet = {
  id: "jobs",
  label: "Jobs",
  time_field: "started",
  fields: [
    { id: "owner", label: "Owner", kind: "text" },
    { id: "kind", label: "Kind", kind: "text" },
    { id: "state", label: "Outcome", kind: "text", order: ["succeeded", "failed", "running", "stopped", "superseded"], colors: outcome_colors },
    { id: "trigger", label: "Started by", kind: "text" },
    { id: "agent", label: "Ran on", kind: "text" },
    { id: "started", label: "Started", kind: "time", clock: "seconds" },
    { id: "seconds", label: "Time taken", kind: "number", format: duration },
  ],
};

export function job_row(job: Job): DataRow {
  return {
    owner: job.deployment_id,
    kind: job.kind,
    state: job.state,
    trigger: job.trigger,
    agent: job.agent,
    started: job.started_epoch,
    seconds: job.finished_epoch === null ? null : job.finished_epoch - job.started_epoch,
  };
}

export const builds_set: DataSet = {
  id: "builds",
  label: "Builds",
  time_field: "started",
  fields: [
    { id: "owner", label: "Owner", kind: "text" },
    { id: "target", label: "Target", kind: "text" },
    { id: "outcome", label: "Outcome", kind: "text", order: ["succeeded", "failed"], colors: outcome_colors },
    { id: "agent", label: "Built on", kind: "text" },
    { id: "started", label: "Started", kind: "time", clock: "seconds" },
    { id: "seconds", label: "Time taken", kind: "number", format: duration },
  ],
};

export function build_row(build: BuildRecord): DataRow {
  return {
    owner: build.owner_id,
    target: build.target,
    outcome: build.succeeded ? "succeeded" : "failed",
    agent: build.agent,
    started: build.started_epoch,
    seconds: build.finished_epoch - build.started_epoch,
  };
}

// ── Readings over time ───────────────────────────────────────────────────────

export const store_history_set: DataSet = {
  id: "store_history",
  label: "Store history",
  time_field: "time",
  fields: [
    { id: "host", label: "Host", kind: "text" },
    { id: "time", label: "Time", kind: "time", clock: "seconds" },
    { id: "store_used_percent", label: "Store used", kind: "number", format: percent },
    { id: "store_used_bytes", label: "Store used size", kind: "number", format: size },
    { id: "store_paths", label: "Store paths", kind: "number", format: whole },
    { id: "collection_freed_bytes", label: "Freed by collection", kind: "number", format: size },
  ],
};

export const cache_history_set: DataSet = {
  id: "cache_history",
  label: "Cache history",
  time_field: "time",
  fields: [
    { id: "cache", label: "Cache", kind: "text" },
    { id: "time", label: "Time", kind: "time", clock: "seconds" },
    { id: "cache_size_bytes", label: "Size", kind: "number", format: size },
  ],
};

export const store_metrics = ["store_used_percent", "store_used_bytes", "store_paths", "collection_freed_bytes"] as const;

const host_prefix = "host:";

// The samples as one row per owner and moment, a field for each metric read then; hosts go by their name.
export function history_rows(samples: readonly Sample[], owner_field: "host" | "cache"): DataRow[] {
  const rows = new Map<string, Record<string, string | number | null>>();
  for (const sample of samples) {
    const key = `${sample.owner_id}\n${sample.epoch}`;
    const owner = sample.owner_id.startsWith(host_prefix) ? sample.owner_id.slice(host_prefix.length) : sample.owner_id;
    const row = rows.get(key) ?? { [owner_field]: owner, time: sample.epoch };
    row[sample.metric] = sample.value;
    rows.set(key, row);
  }
  return [...rows.values()];
}
