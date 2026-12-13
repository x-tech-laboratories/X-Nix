// A host with the deployment it runs, as the Hosts pages, the overview's cards and the page table see it, kept apart
// from the Hosts views so the overview and the page titles need not load them.

import { agent_presence, type AgentPresence } from "../shared/agent_presence.ts";
import { api, type Deployment, type Host, type Status } from "./api.ts";

export type HostTab = "system" | "store" | "boot" | "machine";

export const host_tabs: HostTab[] = ["system", "store", "boot", "machine"];

export const tab_labels: Record<HostTab, string> = { system: "System", store: "Store", boot: "Boot", machine: "Machine" };

const status_severity: Record<Status, number> = { online: 0, info: 1, unavailable: 2, warning: 3, failed: 4 };

// A host and the deployment it runs, if any.
export interface Row {
  host: Host;
  deployment: Deployment | null;
}

// The worse of the host's own status and its deployment's.
export function row_status({ host, deployment }: Row): Status | null {
  const statuses = [host.reading?.status, deployment?.reading?.status].filter((status): status is Status => status !== undefined);
  return statuses.length === 0 ? null : statuses.reduce((worst, status) => (status_severity[status] > status_severity[worst] ? status : worst));
}

// Whether the host's agent is connected, redialling after it went away, asleep until woken, or offline.
export function host_presence(host: Host, now = Math.floor(Date.now() / 1000)): AgentPresence {
  return agent_presence({ own: host.own, connected: host.agent !== null, gone_epoch: host.agent_gone_epoch, wakes: host.wake !== null, wake_failed: host.wake_failed }, now);
}

// Every host with the deployment it runs.
export async function host_rows(): Promise<Row[]> {
  const [hosts, deployments] = await Promise.all([api<Host[]>("/api/hosts"), api<Deployment[]>("/api/deployments")]);
  const by_host = new Map(deployments.flatMap((deployment) => (deployment.host_name === null ? [] : [[deployment.host_name, deployment] as const])));
  return hosts.map((host) => ({ host, deployment: by_host.get(host.name) ?? null }));
}
