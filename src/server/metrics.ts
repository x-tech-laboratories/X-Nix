// What a monitoring system scrapes: X-Nix's state in Prometheus' text format at /api/metrics, and whether the server is
// ready to serve at /api/ready. Both read what the cycles last found and the store's history; neither asks a host anything.
// Counts of jobs and rollbacks cover the history the server keeps, so they drop when old history is pruned, which
// Prometheus' rate() takes as a reset.

// ── Imports ──────────────────────────────────────────────────────────────────

import type { MetricFamily, Sample } from "@x-tech-laboratories/x-app/server/prometheus";

import { agent_gone_epoch, type Hub } from "./agents/hub.ts";
import type { Poller } from "./poller.ts";
import type { Store } from "./store.ts";
import { coverage_entry, drift_entry, type CoverageState, type DriftState } from "./summaries.ts";

// ── Settings ─────────────────────────────────────────────────────────────────

const drift_states: DriftState[] = ["in_sync", "drifted", "evaluating", "eval_failed", "unavailable", "unknown"];
const coverage_states: CoverageState[] = ["pushed", "partly_pushed", "not_built", "eval_failed", "unchecked"];
const fleet_run_states = ["running", "succeeded", "failed", "stopped"];

// The readiness check lets the poller go this many of its shortest intervals without a cycle, plus the slack below for a
// cycle that waits long on a host, before it calls the server not ready.
const missed_intervals = 3;
const tick_slack_in_seconds = 300;

// ── Metrics ──────────────────────────────────────────────────────────────────

export interface MetricsWorld {
  store: Store;
  poller: Poller;
  hub?: Hub;
}

const gauge = (name: string, help: string, samples: Sample[]): MetricFamily => ({ name: `x_nix_${name}`, help, type: "gauge", samples });

export function metric_families(world: MetricsWorld): MetricFamily[] {
  const { store, poller, hub } = world;
  const drift = [...poller.deployments.values()].map(drift_entry);
  const coverage = [...poller.caches.values()].map(coverage_entry);
  const hosts = hub?.declared_hosts() ?? [];
  const jobs = store.job_totals();
  const finished = jobs.filter((row) => row.state !== "running");
  const running = new Map<string, number>();
  for (const row of jobs) if (row.state === "running") running.set(row.kind, row.count);
  const fleet_runs = new Map(store.fleet_run_totals().map((row) => [row.state, row.count]));
  const polls = poller.last_polls();
  const tick = poller.last_tick_epoch();
  return [
    gauge("deployment_drift", "1 for the drift state each deployment is in, 0 for the others.", drift.flatMap((entry) =>
      drift_states.map((state) => ({ labels: { deployment: entry.id, host: entry.host ?? "", state }, value: entry.state === state ? 1 : 0 })))),
    gauge("deployment_drift_since_timestamp_seconds", "Since when each drifting deployment's host has run another system than its flake's.",
      drift.filter((entry) => entry.drift_since_epoch !== null).map((entry) => ({ labels: { deployment: entry.id, host: entry.host ?? "" }, value: entry.drift_since_epoch! }))),
    gauge("deployment_reboot_required", "1 when X-Nix found that the deployment's host needs a reboot.",
      drift.filter((entry) => entry.reboot_required !== null).map((entry) => ({ labels: { deployment: entry.id, host: entry.host ?? "" }, value: entry.reboot_required ? 1 : 0 }))),
    gauge("cache_targets", "How many of each cache's targets are in each coverage state.", coverage.flatMap((entry) =>
      coverage_states.map((state) => ({ labels: { cache: entry.id, state }, value: entry.counts[state] })))),
    gauge("agent_connected", "1 while the host's agent is connected, 0 while it is gone.",
      hosts.map((host) => ({ labels: { host }, value: hub!.status(host) === null ? 0 : 1 }))),
    gauge("agent_gone_since_timestamp_seconds", "Since when each absent agent has been gone, or since the server started for one not seen since.",
      hosts.flatMap((host) => {
        const gone = agent_gone_epoch(hub!, host);
        return gone === null ? [] : [{ labels: { host }, value: gone }];
      })),
    gauge("agents", "How many declared agents are connected and gone.", hub === undefined ? [] : [
      { labels: { state: "connected" }, value: hosts.filter((host) => hub.status(host) !== null).length },
      { labels: { state: "gone" }, value: hosts.filter((host) => hub.status(host) === null).length },
    ]),
    gauge("jobs_running", "How many jobs of each kind are running.", [...running].map(([kind, count]) => ({ labels: { kind }, value: count }))),
    {
      name: "x_nix_job_duration_seconds", type: "summary",
      help: "Finished jobs in the kept history by kind and outcome: how many (_count) and how long they took together (_sum).",
      samples: finished.flatMap((row) => [
        { suffix: "_sum", labels: { kind: row.kind, outcome: row.state }, value: row.seconds },
        { suffix: "_count", labels: { kind: row.kind, outcome: row.state }, value: row.count },
      ]),
    },
    gauge("rollbacks", "Rollbacks in the kept history by deployment: started by someone (manual) or by a guarded switch's checks (automatic), and whether they worked.",
      store.rollback_totals().map((row) => ({ labels: { deployment: row.owner_id, how: row.how, outcome: row.state }, value: row.count }))),
    gauge("fleet_runs", "How many kept fleet runs are in each state.", fleet_run_states.map((state) => ({ labels: { state }, value: fleet_runs.get(state) ?? 0 }))),
    gauge("fleet_frozen", "1 while an admin has frozen every automatic switch, scheduled Build, Build all and flake update.", [{ labels: {}, value: store.fleet_freeze() === null ? 0 : 1 }]),
    gauge("last_successful_poll_timestamp_seconds", "When each host's, flake's, deployment's and cache's last cycle ended without an error.",
      polls.filter((poll) => poll.epoch !== null).map((poll) => ({ labels: { owner: poll.id, kind: poll.kind }, value: poll.epoch! }))),
    gauge("poller_last_tick_timestamp_seconds", "When the poller last began a cycle.", tick === null ? [] : [{ value: tick }]),
  ];
}

// ── Readiness ────────────────────────────────────────────────────────────────

export interface Readiness {
  ready: boolean;
  // What is wrong, empty when ready.
  problems: string[];
  last_tick_epoch: number | null;
}

// Ready when the store answers and the poller has begun a cycle recently enough for its shortest interval.
export function readiness(world: MetricsWorld, now: number): Readiness {
  const problems: string[] = [];
  try {
    world.store.check();
  } catch (error) {
    problems.push(`The store cannot be read: ${error instanceof Error ? error.message : String(error)}`);
  }
  const tick = world.poller.last_tick_epoch();
  const shortest = world.poller.shortest_interval();
  if (shortest !== null) {
    const allowed = missed_intervals * shortest + tick_slack_in_seconds;
    if (tick === null) problems.push("The poller has not begun a cycle yet");
    else if (now - tick > allowed) problems.push(`The poller has begun no cycle for ${now - tick} s, more than the ${allowed} s allowed`);
  }
  return { ready: problems.length === 0, problems, last_tick_epoch: tick };
}
