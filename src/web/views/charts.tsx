// The charts several pages share: a timeline of each owner's jobs and the samples kept over time.

import { Timeline, type TimelineRow } from "@x-tech-laboratories/x-app/web/react/charts";
import { duration } from "@x-tech-laboratories/x-app/web/format";
import { api, type Job, type JobState, type Metric, type Sample } from "../api.ts";
import { job_owner_link } from "./shared.tsx";
import { ChartTable, counted } from "./chart_text.tsx";

export const day_in_seconds = 86400;

// The spans the job charts can cover, each cut into hours or days.
export type Period = "day" | "week";

export const periods: Record<Period, { label: string; seconds: number; bucket: "hour" | "day" }> = {
  day: { label: "Last 24 hours", seconds: day_in_seconds, bucket: "hour" },
  week: { label: "Last 7 days", seconds: 7 * day_in_seconds, bucket: "day" },
};

function now_seconds(): number {
  return Math.floor(Date.now() / 1000);
}

// ── Loading ──────────────────────────────────────────────────────────────────

// Every job started in the period, newest first.
export function load_recent_jobs(period: Period): Promise<Job[]> {
  return api<Job[]>(`/api/jobs?since=${now_seconds() - periods[period].seconds}&limit=5000`);
}

// The samples of these metrics, everyone's or one owner's, from the last few days.
export function load_samples(metrics: Metric[], days: number, owner: string | null = null): Promise<Sample[]> {
  const search = new URLSearchParams({ metrics: metrics.join(","), since: String(now_seconds() - days * day_in_seconds) });
  if (owner !== null) search.set("owner", owner);
  return api<Sample[]>(`/api/samples?${search}`);
}

// One owner's readings of one metric as chart points.
export function points_of(samples: Sample[], metric: Metric, owner: string | null = null): [epoch: number, value: number][] {
  return samples.filter((sample) => sample.metric === metric && (owner === null || sample.owner_id === owner)).map((sample) => [sample.epoch, sample.value]);
}

// ── Outcomes ─────────────────────────────────────────────────────────────────

export const outcome_parts: [state: JobState, label: string, color: string][] = [
  ["succeeded", "succeeded", "var(--status-success)"],
  ["failed", "failed", "var(--status-danger)"],
  ["running", "running", "var(--accent)"],
  // Neither is a failure, so both are grey, one darker than the other to tell them apart.
  ["stopped", "stopped", "var(--text-tertiary)"],
  ["superseded", "superseded", "var(--border-hover)"],
];

const outcome_legend = outcome_parts.map(([, label, color]): [string, string] => [label, color]);

function outcome_color(state: JobState): string {
  return outcome_parts.find(([candidate]) => candidate === state)![2];
}

// ── Timeline ─────────────────────────────────────────────────────────────────

// One lane per deployment, host, cache or flake, each job a span in its outcome's color.
export function JobTimeline({ jobs, period }: { jobs: Job[]; period: Period }) {
  const now = now_seconds();
  const from = now - periods[period].seconds;
  const by_owner = new Map<string, [Job, ...Job[]]>();
  for (const job of jobs) {
    const owned = by_owner.get(job.deployment_id);
    if (owned === undefined) by_owner.set(job.deployment_id, [job]);
    else owned.push(job);
  }
  const rows: TimelineRow[] = [...by_owner].sort(([first], [second]) => first.localeCompare(second)).map(([owner, owned]) => ({
    label: owner,
    href: job_owner_link(owned[0]),
    marks: owned.map((job) => {
      const end = job.finished_epoch ?? now;
      return { start: job.started_epoch, end, color: outcome_color(job.state), title: `${job.kind} #${job.id} ${job.state}, took ${duration(Math.max(0, end - job.started_epoch))}` };
    }),
  }));
  return (
    <>
      <Timeline title="Jobs by owner" rows={rows} from={from} to={now} legend={outcome_legend} message="No jobs in this period." />
      <ChartTable caption={`Jobs by owner, ${periods[period].label.toLowerCase()}`} head={["Owner", "Jobs"]}
        rows={[...by_owner].map(([owner, owned]) => [owner, counted(outcome_parts.map(([state, label]) => [label, owned.filter((job) => job.state === state).length]))])} />
    </>
  );
}
