// The data sets of `dashboard_data` with how each is loaded from the server, for the Overview's dashboards.

import type { DataSource } from "@x-tech-laboratories/x-app/web/react/dashboard";
import { api, type BuildsAnswer, type Cache, type Deployment, type Flake, type Job, type Sample } from "./api.ts";
import {
  build_row, builds_set, cache_history_set, cache_row, caches_set, deployment_row, deployments_set, flake_row, flakes_set, history_rows, host_row, hosts_set,
  job_row, jobs_set, store_history_set, store_metrics,
} from "./dashboard_data.ts";
import { host_presence, host_rows } from "./views/hosts.tsx";
import { needs_attention } from "./views/overview_cards.tsx";

// The earliest moment to ask the server for, in its seconds; everything it keeps when a card sets no period.
function since_in_seconds(since: number | null): number {
  return since === null ? 1 : Math.max(1, Math.floor(since / 1000));
}

function load_samples(metrics: readonly string[], since: number | null): Promise<Sample[]> {
  return api<Sample[]>(`/api/samples?${new URLSearchParams({ metrics: metrics.join(","), since: String(since_in_seconds(since)) })}`);
}

export const data_sources: DataSource[] = [
  { ...hosts_set, load: async () => (await host_rows()).map((row) => host_row(row.host, row.deployment, needs_attention(row), host_presence(row.host))) },
  { ...deployments_set, load: async () => (await api<Deployment[]>("/api/deployments")).map(deployment_row) },
  { ...flakes_set, load: async () => (await api<Flake[]>("/api/flakes")).map((flake) => flake_row(flake, Date.now() / 1000)) },
  { ...caches_set, load: async () => (await api<Cache[]>("/api/caches")).map(cache_row) },
  { ...jobs_set, load: async ({ since }) => (await api<Job[]>(`/api/jobs?since=${since_in_seconds(since)}&limit=5000`)).map(job_row) },
  { ...builds_set, load: async () => (await api<BuildsAnswer>("/api/builds?limit=500")).builds.map(build_row) },
  { ...store_history_set, load: async ({ since }) => history_rows(await load_samples(store_metrics, since), "host") },
  { ...cache_history_set, load: async ({ since }) => history_rows(await load_samples(["cache_size_bytes"], since), "cache") },
];
