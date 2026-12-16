// The cards X-Nix draws itself for a dashboard: the hosts that need attention and why, the map of which flakes build
// which caches and hosts, the jobs running now, how each owner's latest job went, and each owner's jobs on a timeline.

import { Badge, Chips } from "@x-tech-laboratories/x-app/web/react/badges";
import { Donut } from "@x-tech-laboratories/x-app/web/react/charts";
import { Segmented } from "@x-tech-laboratories/x-app/web/react/controls";
import type { ReadyCardKind } from "@x-tech-laboratories/x-app/web/react/dashboard";
import { use_pref } from "@x-tech-laboratories/x-app/web/react/prefs";
import { Empty, Loaded, use_resource } from "@x-tech-laboratories/x-app/web/react/states";
import { DataTable } from "@x-tech-laboratories/x-app/web/react/table";
import { one_of } from "@x-tech-laboratories/x-app/web/prefs";
import { link } from "@x-tech-laboratories/x-app/web/router";
import { api, type Job, type Status } from "../api.ts";
import { StatusBadge } from "../ui.tsx";
import { JobTimeline, load_recent_jobs, outcome_parts, periods, type Period } from "./charts.tsx";
import { host_presence, host_rows, row_status, type Row } from "../host_rows.ts";
import { MapCard } from "./map.tsx";
import { RolloutsCard } from "./rollout.tsx";
import { drift_state, JobsTable, live } from "./shared.tsx";
import { last_collection_tone } from "./store.tsx";

// ── Needs attention ──────────────────────────────────────────────────────────

// The statuses that put a host on the attention list even when no reason below names why; its page says.
const troubled = new Set<Status>(["unavailable", "warning", "failed"]);

// Only an agent that has missed its redials and cannot be woken needs attention.
function agent_offline(host: Row["host"]): boolean {
  return host_presence(host) === "offline";
}

function agent_away(host: Row["host"]): boolean {
  return !host.own && host.agent === null;
}

// What is wrong with a host and its deployment, each in a word or two with a tone.
export function reasons({ host, deployment }: Row): [text: string, tone: "warn" | "bad"][] {
  const found: [string, "warn" | "bad"][] = [];
  if (agent_offline(host)) found.push(["Agent offline", "warn"]);
  if (deployment !== null) {
    const [drift, tone] = drift_state(deployment);
    if (tone === "warn" || tone === "bad") found.push([drift, tone]);
    if (deployment.reading?.reboot_required === true) found.push(["Reboot needed", "warn"]);
  }
  // A host whose agent is away may not have had a collection read, which says nothing about its store.
  const store = host.gc === null || agent_away(host) ? "none" : last_collection_tone(host);
  if (store === "warn" || store === "bad") found.push(["Garbage collection", store]);
  return found;
}

export function needs_attention(row: Row): boolean {
  return reasons(row).length > 0 || troubled.has(row_status(row) ?? "online");
}

function AttentionCard() {
  const rows = use_resource(host_rows, [], live);
  return (
    <Loaded resource={rows}>
      {(found) => {
        if (found.length === 0) return <Empty title="No hosts yet." hint="Name each NixOS host and its flake under deployments in the config file." />;
        const attention = found.filter(needs_attention);
        if (attention.length === 0) return <Empty title="Nothing needs attention." />;
        return (
          <DataTable<Row> caption="Needs attention" rows={attention} row_key={({ host }) => host.name} columns={[
            { label: "Host", cell: ({ host }) => <a href={link(["hosts", host.name])}>{host.display_name}</a> },
            { label: "Status", cell: (row) => <StatusBadge status={row_status(row)} /> },
            { label: "Why", cell: (row) => <Chips inline>{reasons(row).map(([text, tone]) => <Badge key={text} tone={tone}>{text}</Badge>)}</Chips> },
          ]} />
        );
      }}
    </Loaded>
  );
}

// ── Jobs ─────────────────────────────────────────────────────────────────────

function load_latest_jobs(): Promise<Job[]> {
  return api<Job[]>("/api/jobs?limit=500");
}

function RunningCard() {
  const latest = use_resource(load_latest_jobs, [], live);
  return (
    <Loaded resource={latest}>
      {(jobs) => {
        const running = jobs.filter((job) => job.state === "running");
        return running.length === 0 ? <Empty title="Nothing is running." /> : <JobsTable jobs={running} show_deployment />;
      }}
    </Loaded>
  );
}

// The newest job of each deployment, host, cache and flake, by how it went.
function latest_job_states(jobs: readonly Job[]): Job["state"][] {
  const latest = new Map<string, Job>();
  for (const job of jobs) if (!latest.has(job.deployment_id)) latest.set(job.deployment_id, job);
  return [...latest.values()].map((job) => job.state);
}

function LatestJobsCard() {
  const latest = use_resource(load_latest_jobs, [], live);
  return (
    <Loaded resource={latest}>
      {(jobs) => {
        const states = latest_job_states(jobs);
        const running = jobs.filter((job) => job.state === "running").length;
        const parts = outcome_parts.map(([state, label, color]) => ({ label, color, value: states.filter((found) => found === state).length }));
        return <Donut title="Latest job of each" parts={parts} center={String(running)} center_label="running" message="No jobs yet." />;
      }}
    </Loaded>
  );
}

function TimelineCard() {
  const [period, set_period] = use_pref<Period>("x-nix.overview.period", "week", one_of("day", "week"));
  const recent = use_resource(() => load_recent_jobs(period), [period], live);
  return (
    <>
      <Segmented<Period> label="Period" value={period} on_change={set_period}
        choices={(Object.keys(periods) as Period[]).map((value) => ({ value, label: periods[value].label }))} />
      <Loaded resource={recent}>{(jobs) => <JobTimeline jobs={jobs} period={period} />}</Loaded>
    </>
  );
}

// ── Kinds ────────────────────────────────────────────────────────────────────

export const ready_cards: ReadyCardKind[] = [
  { name: "rollouts", label: "Revision rollouts", render: () => <RolloutsCard />, default_size: { w: 12, h: 6 } },
  { name: "attention", label: "Needs attention", render: () => <AttentionCard />, default_size: { w: 6, h: 7 } },
  { name: "running", label: "Running now", render: () => <RunningCard />, default_size: { w: 6, h: 7 } },
  { name: "latest_jobs", label: "Latest job of each", render: () => <LatestJobsCard />, default_size: { w: 3, h: 6 } },
  { name: "timeline", label: "Jobs by owner", render: () => <TimelineCard />, default_size: { w: 12, h: 8 } },
  { name: "map", label: "What builds what", render: () => <MapCard />, default_size: { w: 12, h: 10 } },
];
