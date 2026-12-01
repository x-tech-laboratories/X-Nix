// X-Nix's page on X-App's base page: the overview, the flakes, the cache and the hosts, each flake, cache and host
// folding open under its row, the jobs and provisioning, and older addresses that open a page under another row.

// ── Imports ──────────────────────────────────────────────────────────────────

import type { App } from "@x-tech-laboratories/x-app/app/define";
import type { AppPages, AppSubpage } from "@x-tech-laboratories/x-app/app/web/app_page";
import { use_route } from "@x-tech-laboratories/x-app/web/react/shell";
import { use_resource } from "@x-tech-laboratories/x-app/web/react/states";

import { app } from "../app.ts";
import { api, type Cache, type Flake, type Host } from "./api.ts";
import { BuildsView } from "./views/builds.tsx";
import { CacheView, CachesView } from "./views/cache.tsx";
import { closure_title, ClosureView } from "./views/closure.tsx";
import { FlakesView, FlakeView } from "./views/flakes.tsx";
import { FleetRunView } from "./views/fleet.tsx";
import { DeploymentRedirect, host_tabs, HostsView, HostView, tab_labels, type HostTab } from "./views/hosts.tsx";
import { JobsView, JobView } from "./views/jobs.tsx";
import { data_sources } from "./dashboard_sources.ts";
import { default_dashboard } from "./default_dashboard.ts";
import { OverviewView } from "./views/overview.tsx";
import { ready_cards } from "./views/overview_cards.tsx";
import { ProvisionView } from "./views/provision.tsx";
import { general_sections } from "./views/settings.tsx";
import { live } from "./views/shared.tsx";

// ── Items ────────────────────────────────────────────────────────────────────

// Each flake, cache or host as a row under its page, loaded again as they change.
function use_rows<Item>(path: string, row: (item: Item) => AppSubpage): AppSubpage[] {
  const items = use_resource(() => api<Item[]>(path), [path], live);
  return (items.data ?? []).map(row);
}

const use_flake_rows = () => use_rows<Flake>("/api/flakes", (flake) => ({ id: flake.id, label: flake.name }));
const use_cache_rows = () => use_rows<Cache>("/api/caches", (cache) => ({ id: cache.id, label: cache.name }));
const use_host_rows = () => use_rows<Host>("/api/hosts", (host) => ({ id: host.name, label: host.display_name }));

// ── Views ────────────────────────────────────────────────────────────────────

// A host's page, one of its tabs, or a generation's closure, as the route and its query name them.
function HostPage({ parts }: { parts: string[] }) {
  const { query } = use_route();
  const [name, page] = parts;
  if (!name) return <HostsView />;
  if (page === "closure") return <ClosureView host_name={name} generation={query.get("generation")} which={query.get("which") === "target" ? "target" : "current"} />;
  return <HostView name={name} asked={host_tabs.includes(page as HostTab) ? (page as HostTab) : null} />;
}

function host_title(parts: string[]): string | null {
  const [name, page] = parts;
  if (!name) return null;
  if (page === "closure") {
    const query = new URLSearchParams(location.hash.split("?")[1] ?? "");
    return `${closure_title(query.get("generation"), query.get("which") === "target" ? "target" : "current")} · ${name}`;
  }
  return host_tabs.includes(page as HostTab) ? `${tab_labels[page as HostTab]} · ${name}` : name;
}

function JobsPage({ parts }: { parts: string[] }) {
  const { query } = use_route();
  const [id] = parts;
  return id && /^\d+$/.test(id) ? <JobView id={Number(id)} /> : <JobsView show_evaluations={query.get("evaluations") === "1"} />;
}

function BuildsPage() {
  const { query } = use_route();
  return <BuildsView owner={query.get("owner") ?? ""} target={query.get("target") ?? ""} />;
}

// ── Pages ────────────────────────────────────────────────────────────────────

export const nix_pages: AppPages & { app: App } = {
  app,
  brand_icon: "icon.svg",
  pages: [
    { id: "overview", label: "Overview", view: () => <OverviewView />, dashboard: { data_sources, ready_cards, initial: default_dashboard, place: "only" } },
    { id: "flakes", label: "Flakes", view: (parts) => (parts[0] ? <FlakeView id={parts[0]} /> : <FlakesView />), use_items: use_flake_rows, title: (parts) => (parts[0] ? `Flake · ${parts[0]}` : null) },
    { id: "cache", label: "Cache", view: (parts) => (parts[0] ? <CacheView id={parts[0]} /> : <CachesView />), use_items: use_cache_rows, title: (parts) => (parts[0] ? `Cache · ${parts[0]}` : null) },
    { id: "hosts", label: "Hosts", view: (parts) => <HostPage parts={parts} />, use_items: use_host_rows, title: host_title },
    { id: "jobs", label: "Jobs", view: (parts) => <JobsPage parts={parts} />, title: (parts) => (parts[0] && /^\d+$/.test(parts[0]) ? `Job ${parts[0]}` : null) },
    { id: "provision", label: "Provision", view: () => <ProvisionView /> },
    // Older addresses, whose pages now live under another row, which they light up.
    { id: "builds", label: "Builds", in_sidebar: false, active_as: "jobs", view: () => <BuildsPage /> },
    { id: "deployments", label: "Hosts", in_sidebar: false, active_as: "hosts", view: (parts) => (parts[0] ? <DeploymentRedirect id={parts[0]} page={parts[1]} /> : <HostsView />), title: (parts) => parts[0] ?? null },
    { id: "fleet", label: "Hosts", in_sidebar: false, active_as: "hosts", view: (parts) => (parts[0] && /^\d+$/.test(parts[0]) ? <FleetRunView id={Number(parts[0])} /> : <HostsView />), title: (parts) => (parts[0] ? `Fleet run ${parts[0]}` : null) },
    { id: "store", label: "Hosts", in_sidebar: false, active_as: "hosts", view: (parts) => <HostPage parts={parts[0] ? [parts[0], "store"] : []} />, title: (parts) => (parts[0] ? `${tab_labels.store} · ${parts[0]}` : null) },
    { id: "boot", label: "Hosts", in_sidebar: false, active_as: "hosts", view: (parts) => <HostPage parts={parts[0] ? [parts[0], "boot"] : []} />, title: (parts) => (parts[0] ? `${tab_labels.boot} · ${parts[0]}` : null) },
  ],
  default_page: "overview",
  general_settings: general_sections,
  role_text: { viewer: "Reads everything; changes nothing.", admin: "Also builds, deploys, reboots and manages users." },
};
