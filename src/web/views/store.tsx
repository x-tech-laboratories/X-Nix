// The Store tab of a host's page: its Nix store and how it grew, its profiles' generations, and the collections that keep it in check.

import { BarChart, LineChart, type Limit } from "@x-tech-laboratories/x-app/web/react/charts";
import { Facts, Section, Tile, Tiles, type Fact } from "@x-tech-laboratories/x-app/web/react/layout";
import { Empty, Loaded, use_resource } from "@x-tech-laboratories/x-app/web/react/states";
import { DataTable } from "@x-tech-laboratories/x-app/web/react/table";
import { age, bytes, until } from "@x-tech-laboratories/x-app/web/format";
import { api, type Host, type Job, type Profile, type Sample } from "../api.ts";
import { ChartSummary, ChartTable, series_summary } from "./chart_text.tsx";
import { Age } from "@x-tech-laboratories/x-app/web/react/time";
import { load_samples, points_of } from "./charts.tsx";
import { JobsTable, MessagesList } from "./shared.tsx";

type Tone = "good" | "warn" | "bad" | "none";

// ── Tab ──────────────────────────────────────────────────────────────────────

// The collections run from here, or null for a store that is not watched.
export async function load_store(host: Host): Promise<Job[] | null> {
  if (host.gc === null) return null;
  return api<Job[]>(`/api/jobs?deployment=${encodeURIComponent(`host:${host.name}`)}&kind=collect&limit=10`);
}

export function StoreTab({ host, jobs }: { host: Host; jobs: Job[] | null }) {
  if (host.gc === null || jobs === null) return <Empty title="This store is not watched." hint="Its host sets gc to false." />;
  const store = host.reading?.store ?? null;
  return <>
    <StoreTiles host={host} />
    <Section title="Findings"><MessagesList messages={store?.messages ?? []} /></Section>
    <Section title={`Last ${history_days} days`}><History host={host} /></Section>
    <Section title="Details"><Details host={host} /></Section>
    <Section title="Profiles">{store === null || store.profiles.length === 0 ? <Empty title="No profiles read yet." /> : <ProfilesTable profiles={store.profiles} />}</Section>
    <Section title="Collections">{jobs.length === 0 ? <Empty title="No collections run from here yet." /> : <JobsTable jobs={jobs} show_deployment={false} />}</Section>
  </>;
}

// ── Parts ────────────────────────────────────────────────────────────────────

function StoreTiles({ host }: { host: Host }) {
  const store = host.reading?.store ?? null;
  const last = host.state.last_collection;
  const gc = host.gc!;
  const used_tone: Tone = store?.used_percent == null ? "none"
    : gc.threshold !== null && store.used_percent >= gc.threshold ? "bad"
      : gc.warning !== null && store.used_percent >= gc.warning ? "warn" : "none";
  const next_tone: Tone = store !== null && !scheduled(host) ? "warn" : "none";
  return (
    <Tiles>
      <Tile label="Last collection" value={last_collection_text(host)} class_name={tile_class(last_collection_tone(host))} />
      <Tile label="Last yield" value={last?.freed_bytes == null ? "—" : last.deleted === null ? bytes(last.freed_bytes) : `${bytes(last.freed_bytes)}, ${last.deleted.toLocaleString()} paths`} />
      <Tile label="Next collection" value={next_text(host)} class_name={tile_class(next_tone)} />
      <Tile label="Store used" value={store?.used_percent == null ? "—" : `${store.used_percent.toFixed(1)}%`} class_name={tile_class(used_tone)} />
      <Tile label="Store paths" value={store?.paths == null ? "—" : store.paths.toLocaleString()} />
      <Tile label="Generations" value={store?.generations ?? "—"} />
      <Tile label="GC roots" value={store?.roots == null ? "—" : store.roots.toLocaleString()} />
    </Tiles>
  );
}

// How many days the store's charts cover.
const history_days = 30;

// The store's use against where it warns and collects, its paths, and what each collection freed.
function History({ host }: { host: Host }) {
  const samples = use_resource(() => load_samples(["store_used_percent", "store_paths", "collection_freed_bytes"], history_days, `host:${host.name}`), [host.name]);
  return <Loaded resource={samples} lines={4}>{(found) => <HistoryCharts host={host} samples={found} />}</Loaded>;
}

function HistoryCharts({ host, samples }: { host: Host; samples: Sample[] }) {
  const gc = host.gc!;
  const limits: Limit[] = [];
  if (gc.warning !== null) limits.push({ label: "warns at", value: gc.warning, color: "var(--status-warning)" });
  if (gc.threshold !== null) limits.push({ label: "collects at", value: gc.threshold, color: "var(--status-danger)" });
  const freed = points_of(samples, "collection_freed_bytes").map(([epoch, value]) => ({ label: new Date(epoch * 1000).toLocaleString(), value, color: "var(--series-2)" }));
  return (
    <div className="charts">
      <LineChart title="Store used" format={(value) => `${Math.round(value)}%`} limits={limits} series={[
        { label: "used", color: "var(--series-1)", points: points_of(samples, "store_used_percent") },
      ]} />
      <LineChart title="Store paths" format={(value) => Math.round(value).toLocaleString()} series={[
        { label: "paths", color: "var(--series-3)", points: points_of(samples, "store_paths") },
      ]} />
      <BarChart title="Freed by each collection" format={bytes} bars={freed} />
      <ChartSummary text={series_summary("Store used", points_of(samples, "store_used_percent"), (value) => `${Math.round(value)}%`)} />
      <ChartSummary text={series_summary("Store paths", points_of(samples, "store_paths"), (value) => Math.round(value).toLocaleString())} />
      <ChartTable caption="Freed by each collection" head={["Collection", "Freed"]} rows={freed.map((bar) => [bar.label, bytes(bar.value)])} />
    </div>
  );
}

function ProfilesTable({ profiles }: { profiles: Profile[] }) {
  return (
    <DataTable<Profile> caption="Profiles" rows={profiles} row_key={(profile) => profile.path} columns={[
      { label: "Profile", cell: (profile) => <code>{profile.path}</code> },
      { label: "Current", cell: (profile) => profile.generation ?? "—" },
      { label: "Generations", cell: (profile) => profile.count },
      { label: "Oldest kept", cell: (profile) => (profile.oldest_epoch ? <Age epoch={profile.oldest_epoch} /> : "—") },
    ]} />
  );
}

function Details({ host }: { host: Host }) {
  const store = host.reading?.store ?? null;
  const last = host.state.last_collection;
  const gc = host.gc!;
  const rows: Fact[] = [
    ["Store", <code>{gc.store}</code>],
    ["Size", store?.size_bytes == null ? "—" : `${bytes(store.used_bytes ?? 0)} used of ${bytes(store.size_bytes)}, ${bytes(store.avail_bytes ?? 0)} free`],
    ["Unit", <code>{gc.unit}</code>],
    gc.collect_at !== null
      ? ["Schedule", `Daily at ${gc.collect_at}, by X-Nix`]
      : ["Timer", <span><code>{gc.timer}</code>{store === null ? "" : store.timer_active ? " (active)" : store.timer_loaded ? " (inactive)" : " (not installed)"}</span>],
    ["Collect Garbage runs", <code>{gc.command}</code>],
    ["Oldest generation", <Age epoch={store?.oldest_generation_epoch} />],
    ["Last read", <Age epoch={store?.checked_epoch} />],
  ];
  if (last?.error) rows.push(["Collection error", <pre className="output">{last.error}</pre>]);
  return <Facts rows={rows} layout="rows" />;
}

// ── Wording ──────────────────────────────────────────────────────────────────

function last_collection_text(host: Host): string {
  const last = host.state.last_collection;
  if (last === null) return host.reading?.store ? "Never seen" : "—";
  return last.succeeded ? age(last.epoch) : `Failed ${age(last.epoch)}`;
}

// Failed or stale reads badly.
export function last_collection_tone(host: Host): Tone {
  const last = host.state.last_collection;
  if (last === null) return host.reading?.store ? "warn" : "none";
  if (!last.succeeded) return "bad";
  return Date.now() / 1000 - last.epoch > host.gc!.max_age && !host.reading?.store?.collecting ? "bad" : "none";
}

function next_text(host: Host): string {
  const store = host.reading?.store ?? null;
  if (store === null) return "—";
  if (store.collecting) return "Collecting now";
  if (!scheduled(host)) return "Not scheduled";
  return store.next_epoch === null ? "—" : until(store.next_epoch);
}

// Whether something collects on a schedule: X-Nix each day, or else the timer.
function scheduled(host: Host): boolean {
  return host.gc?.collect_at != null || host.reading?.store?.timer_active === true;
}

// The store's fill in the color of where it stands against its warning and collection levels.
export function store_used_color(host: Host, used_percent: number): string {
  const gc = host.gc;
  if (gc?.threshold != null && used_percent >= gc.threshold) return "var(--status-danger)";
  if (gc?.warning != null && used_percent >= gc.warning) return "var(--status-warning)";
  return "var(--series-1)";
}

function tile_class(tone: Tone): string | null {
  return tone === "none" || tone === "good" ? null : `tone-edge-${tone}`;
}
