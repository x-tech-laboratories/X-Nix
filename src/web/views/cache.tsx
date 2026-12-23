// The Cache pages: every Attic cache as a card, and one cache with each target's build and push state, its server's
// storage and garbage collection, and its buttons.

import { Badge, sentence_case } from "@x-tech-laboratories/x-app/web/react/badges";
import { Donut, LineChart } from "@x-tech-laboratories/x-app/web/react/charts";
import { confirm_dialog } from "@x-tech-laboratories/x-app/web/react/dialog";
import { Card, Cards, Crumbs, Facts, PageHeading, Section, Stack, Tile, Tiles, type Fact } from "@x-tech-laboratories/x-app/web/react/layout";
import { Empty, Loaded, use_resource } from "@x-tech-laboratories/x-app/web/react/states";
import { DataTable } from "@x-tech-laboratories/x-app/web/react/table";
import { toast } from "@x-tech-laboratories/x-app/web/react/toasts";
import { age, bytes, duration } from "@x-tech-laboratories/x-app/web/format";
import { EventsList } from "@x-tech-laboratories/x-app/web/react/events_list";
import { link } from "@x-tech-laboratories/x-app/web/router";
import { Fragment } from "react";
import { api, type BuildAllOutcome, type Cache, type CacheActionId, type CacheEntryView, type CacheStorage, type EventRow, type Job, type Sample as HistorySample, type Status, type TargetRow } from "../api.ts";
import { ChartSummary, series_summary } from "./chart_text.tsx";
import { Age } from "@x-tech-laboratories/x-app/web/react/time";
import { StatusBadge, status_text } from "../ui.tsx";
import { load_samples, points_of } from "./charts.tsx";
import { FlakeLink, JobsTable, MessagesList, error_toast, live, revision_label, short_revision, run_action, useBusy } from "./shared.tsx";
import { short_store_path } from "./system.tsx";

const status_tones: Record<Status, string> = { online: "good", info: "good", unavailable: "warn", warning: "warn", failed: "bad" };

// ── List ─────────────────────────────────────────────────────────────────────

export function CachesView() {
  const caches = use_resource(() => api<Cache[]>("/api/caches"), [], live);
  return (
    <div className="page">
      <PageHeading title="Cache" subtitle="Whether each closure is built from the flake's latest revision and pushed to its Attic cache." />
      <Stack>
        <Loaded resource={caches}>
          {(found) => (found.length === 0
            ? <Empty title="No caches yet." hint="Name each building host, its flake, its targets and its Attic cache under caches in the config file." />
            : <Cards>{found.map((cache) => <CacheCard key={cache.id} cache={cache} />)}</Cards>)}
        </Loaded>
      </Stack>
    </div>
  );
}

function CacheCard({ cache }: { cache: Cache }) {
  const reading = cache.reading;
  const tone = reading === null ? "none" : status_tones[reading.status];
  const job = cache.running_job;
  return (
    <Card title={cache.name} badge={<StatusBadge status={reading?.status ?? null} />} subtitle={cache.host ?? "this server"} class_name={`tone-edge-${tone}`} href={link(["cache", cache.id])}>
      <dl>
        <dt>Built</dt><dd>{count(cache, (row) => row.built === true)}</dd>
        <dt>Pushed</dt><dd>{count(cache, (row) => row.pushed_ok)}</dd>
        <dt>Checked</dt><dd>{reading ? age(reading.checked_epoch) : "—"}</dd>
        {cache.server && <><dt>Server</dt><dd className={`tone-${status_tones[cache.server.status]}`}>{server_word(cache)}</dd></>}
        {job && <><dt>Running</dt><dd>{`${job.kind}${job.progress ? `: ${job.progress}` : ""}`}</dd></>}
      </dl>
    </Card>
  );
}

// ── One cache ────────────────────────────────────────────────────────────────

interface CachePage {
  cache: Cache;
  jobs: Job[];
  events: EventRow[];
  samples: HistorySample[];
  // Absent from a server older than cache entries per store path.
  entries: CacheEntryView[] | null;
}

// How many days the cache size chart covers.
const size_days = 30;

interface MissingPath {
  name: string;
  store_path: string;
}

export function CacheView({ id }: { id: string }) {
  const path = `/api/caches/${encodeURIComponent(id)}`;
  const page = use_resource(async (): Promise<CachePage> => {
    const [cache, jobs, events, samples, entries] = await Promise.all([
      api<Cache>(path),
      api<Job[]>(`/api/jobs?deployment=${encodeURIComponent(id)}&evaluations=1&limit=10`),
      api<EventRow[]>(`${path}/events`),
      load_samples(["cache_size_bytes"], size_days, id).catch((): HistorySample[] => []),
      api<CacheEntryView[]>(`${path}/entries?limit=50`).catch(() => null),
    ]);
    return { cache, jobs, events, samples, entries };
  }, [id], live);
  const cache = page.data?.cache ?? null;

  // One action at a time, so a double click never posts twice.
  const [busy, guard] = useBusy();

  const run_refresh = () => guard(async () => {
    toast("Checking every target…");
    await api(`${path}/refresh`, "POST").catch(error_toast);
    await page.reload(true);
  });

  const run_build_all = () => guard(async () => {
    await run_action(`${path}/build-all`, { done: () => page.reload(true) });
  });

  const run_collect = () => guard(async () => {
    await run_action(`${path}/collect`, { done: () => page.reload(true) });
  });

  const run_target = (name: string, action: CacheActionId) => guard(async () => {
    await run_action(`${path}/targets/${encodeURIComponent(name)}/${action}`, { done: () => page.reload(true) });
  });

  const pushed_note = (shown: Cache) => (shown.can_push ? " What it builds is pushed to the cache." : "");

  const targets_table = (shown: Cache, rows: TargetRow[]) => (
    <DataTable<TargetRow> caption="Tracked targets" rows={rows} row_key={(row) => row.name} columns={[
      { label: "Target", cell: (row) => <><strong className={`tone-${status_tones[row.status]}`}>{row.name}</strong><span className="visually-hidden"> ({status_text(row.status)})</span></> },
      { label: "Built", cell: (row) => (row.built === null ? "—" : row.built ? "Yes" : "No") },
      { label: "Pushed", cell: (row) => row.pushed },
      { label: "State", cell: (row) => row.summary },
      { label: "Store path", cell: (row) => (row.target ? <code className="small">{row.target}</code> : "—") },
      { label: "Actions", cell: (row) => {
        const refusals = shown.targets.find((target) => target.name === row.name)?.refusals;
        if (refusals === undefined) return null;
        return (
          <div className="row-actions">
            <button className="small" disabled={refusals.build !== null || busy} title={refusals.build ?? undefined} onClick={() => confirm_dialog({
              title: `Build ${row.name}`,
              message: `Build ${row.name} from the latest flake now?${pushed_note(shown)}`,
              confirm_label: "Build",
              danger: true,
              run: () => run_target(row.name, "build"),
            })} aria-label={`Build ${row.name}`}>Build</button>
            {shown.can_push && <button className="small" aria-label={`Push ${row.name}`} disabled={refusals.push !== null || busy} title={refusals.push ?? undefined} onClick={() => void run_target(row.name, "push")}>Push</button>}
          </div>
        );
      } },
    ]} />
  );

  return (
    <div className="page">
      <Crumbs items={[["Cache", link(["cache"])], [id, null]]} />
      <PageHeading
        title={<>{cache?.name ?? id} {cache && <StatusBadge status={cache.reading?.status ?? null} />}</>}
        actions={cache && <>
          <button disabled={cache.running_job !== null || busy} title={cache.running_job ? "A job is running" : undefined} onClick={() => void run_refresh()}>Check now</button>
          <button className="accent solid" disabled={cache.build_all_refusal !== null || busy} title={cache.build_all_refusal ?? undefined} onClick={() => confirm_dialog({
            title: `Build all of ${cache.name}`,
            message: `Evaluate every target in one pass and build each as soon as it is evaluated?${pushed_note(cache)}`,
            confirm_label: "Build all",
            danger: true,
            run: run_build_all,
          })}>Build all</button>
          {cache.gc_unit !== null && <button disabled={cache.collect_refusal !== null || busy} title={cache.collect_refusal ?? undefined} onClick={() => confirm_dialog({
            title: `Collect garbage of ${cache.name}`,
            message: `Start ${cache.gc_unit} now? The cache server deletes the paths its retention no longer keeps, and hosts build again whatever they fetched from them.`,
            confirm_label: "Collect now",
            danger: true,
            run: run_collect,
          })}>Collect now</button>}
        </>}
      />
      <Stack>
        <Loaded resource={page}>
          {({ cache: found, jobs, events, samples, entries }) => {
            const rows = found.reading?.rows ?? [];
            const missing: MissingPath[] = rows.flatMap((row) => row.missing.map((store_path) => ({ name: row.name, store_path })));
            return <>
              <CacheTiles cache={found} />
              <Section title="Findings"><MessagesList messages={found.reading?.messages ?? []} /></Section>
              {rows.length > 0 && (
                <div className="charts">
                  <TargetsDonut rows={rows} />
                  {found.server?.size_bytes != null && (
                    <>
                      <LineChart title={`Cache size, last ${size_days} days`} format={bytes} series={[{ label: "size", color: "var(--series-1)", points: points_of(samples, "cache_size_bytes") }]} />
                      <ChartSummary text={series_summary(`Cache size, last ${size_days} days`, points_of(samples, "cache_size_bytes"), bytes)} />
                    </>
                  )}
                </div>
              )}
              <Section title="Details"><Details cache={found} /></Section>
              {found.server && <Section title={<span>Cache server <StatusBadge status={found.server.status} /></span>}><ServerDetails cache={found} /></Section>}
              {found.server?.storage && <Section title="Storage"><StorageDetails storage={found.server.storage} /></Section>}
              <Section title="Tracked targets">{rows.length === 0 ? <Empty title="Not checked yet." /> : targets_table(found, rows)}</Section>
              {entries !== null && <Section title="Store paths">{entries.length === 0 ? <Empty title="No store path checked yet." /> : <EntriesTable entries={entries} />}</Section>}
              {found.reading?.build_all && <BuildAllSection outcome={found.reading.build_all} />}
              {missing.length > 0 && (
                <Section title="Paths not in the cache">
                  <DataTable<MissingPath> caption="Paths not in the cache" rows={missing} row_key={(item) => item.name} columns={[
                    { label: "Target", cell: (item) => item.name },
                    { label: "Store path", cell: (item) => <code>{item.store_path}</code> },
                  ]} />
                </Section>
              )}
              <Section title="Jobs" tools={<a href={link(["builds"], { owner: found.id })}>Build history</a>}>
                {jobs.length === 0 ? <Empty title="No jobs yet." /> : <JobsTable jobs={jobs} show_deployment={false} />}
              </Section>
              <Section title="Events">{events.length === 0 ? <Empty title="No events yet." /> : <EventsList events={events} />}</Section>
            </>;
          }}
        </Loaded>
      </Stack>
    </div>
  );
}

// ── Parts ────────────────────────────────────────────────────────────────────

const entry_tones = { present: "good", absent: "warn", pushing: "info", failed: "bad", unknown: "warn" } as const;

// What the cache holds per store path, the latest checked first, with the revisions whose evaluations name each.
function EntriesTable({ entries }: { entries: CacheEntryView[] }) {
  return (
    <DataTable<CacheEntryView> caption="Store paths" rows={entries} row_key={(entry) => entry.out_path} columns={[
      { label: "Store path", cell: (entry) => <><code title={entry.out_path}>{short_store_path(entry.out_path)}</code>{entry.name !== null && <span className="muted"> {entry.name}</span>}</>,
        text: (entry) => entry.out_path },
      { label: "Revisions", cell: (entry) => (entry.revisions.length === 0 ? <span className="muted">—</span> : <>{[...new Map(entry.revisions.map((revision) => [revision.id, revision])).values()].slice(0, 3).map((revision, index) => (
        <Fragment key={revision.id}>{index > 0 && ", "}<a href={link(["jobs"], { revision: String(revision.id) })} title={`${revision.commit}, for ${revision.deployment_id}`}><code>{revision_label(revision.commit)}</code></a></Fragment>
      ))}</>), text: (entry) => entry.revisions.map((revision) => revision.commit).join(" ") },
      { label: "State", cell: (entry) => <>
        <Badge tone={entry_tones[entry.state]} title={entry.error ?? undefined}>{entry.state}</Badge>
        {entry.attempts > 0 && entry.state !== "present" && <span className="muted"> {entry.attempts === 1 ? "1 failed push" : `${entry.attempts} failed pushes`}</span>}
      </>, text: (entry) => entry.state },
      { label: "Checked", cell: (entry) => <Age epoch={entry.checked_epoch} />, sort: (entry) => entry.checked_epoch },
      { label: "Job", cell: (entry) => (entry.job_id === null ? <span className="muted">—</span> : <a href={link(["jobs", String(entry.job_id)])}>#{entry.job_id}</a>), sort: (entry) => entry.job_id ?? 0 },
    ]} />
  );
}

function CacheTiles({ cache }: { cache: Cache }) {
  const reading = cache.reading;
  const rows = reading?.rows ?? [];
  const all = (good: (row: TargetRow) => boolean) => rows.length > 0 && rows.every(good);
  const edge = (good: (row: TargetRow) => boolean) => (rows.length === 0 || all(good) ? null : "tone-edge-warn");
  const missing = rows.reduce((sum, row) => sum + row.missing_count, 0);
  return (
    <Tiles>
      <Tile label="Built" value={count(cache, (row) => row.built === true)} class_name={edge((row) => row.built === true)} />
      <Tile label="Pushed" value={count(cache, (row) => row.pushed_ok)} class_name={edge((row) => row.pushed_ok)} />
      <Tile label="Missing paths" value={reading ? missing.toLocaleString() : "—"} class_name={missing > 0 ? "tone-edge-warn" : null} />
      <Tile label="Revision" value={short_revision(reading?.revision ?? null)} />
      <Tile label="Checked" value={reading ? age(reading.checked_epoch) : "—"} />
      {cache.server && <Tile label="Server" value={server_word(cache)} class_name={cache.server.status === "online" ? null : `tone-edge-${status_tones[cache.server.status]}`} />}
      {cache.server?.size_bytes != null && <Tile label="Cache size" value={bytes(cache.server.size_bytes)} />}
    </Tiles>
  );
}

// The cache server's state in a word or two.
// The tracked targets by how far each has got: pushed, built only, or not built from the latest revision.
function TargetsDonut({ rows }: { rows: TargetRow[] }) {
  const pushed = rows.filter((row) => row.pushed_ok).length;
  const parts = [
    { label: "Pushed", color: "var(--status-success)", value: pushed },
    { label: "Built, not pushed", color: "var(--series-2)", value: rows.filter((row) => !row.pushed_ok && row.built === true).length },
    { label: "Not built", color: "var(--status-warning)", value: rows.filter((row) => !row.pushed_ok && row.built === false).length },
    { label: "Not checked", color: "var(--text-tertiary)", value: rows.filter((row) => !row.pushed_ok && row.built === null).length },
  ];
  return <Donut title="Tracked targets" parts={parts} center={`${pushed} of ${rows.length}`} center_label="pushed" message="Not checked yet." />;
}

function server_word(cache: Cache): string {
  const server = cache.server;
  if (server === null) return "—";
  if (server.status !== "online") {
    if (server.healthy === false) return "Unhealthy";
    // A failed collection is what raised the status when every warning is about it.
    const gc = server.storage?.gc ?? null;
    const gc_failed = gc !== null && !gc.running && gc.started_epoch !== null && gc.result !== "" && gc.result !== "success";
    const endpoints_fine = server.messages.every((message) => message.level === "info" || message.text.startsWith("Garbage collection"));
    return gc_failed && endpoints_fine ? "Collection failed" : "Unreachable";
  }
  return server.healthy === true ? "Healthy" : "Answering";
}

// The cache server's disk, retention and last garbage collection.
function StorageDetails({ storage }: { storage: CacheStorage }) {
  const rows: Fact[] = [];
  if (storage.used_bytes !== null) {
    const share = storage.size_bytes ? ` (${Math.round((storage.used_bytes / storage.size_bytes) * 100)}%)` : "";
    rows.push(["Size", storage.size_bytes === null ? bytes(storage.used_bytes) : `${bytes(storage.used_bytes)} of ${bytes(storage.size_bytes)}${share}`]);
  }
  if (storage.retention !== null) rows.push(["Retention", storage.retention]);
  const gc = storage.gc;
  if (gc !== null) rows.push(["Garbage collection", <span><code>{gc.unit}</code> {collection_text(gc)}</span>]);
  return <>
    {storage.error !== null && <MessagesList messages={[{ level: "warning", text: storage.error }]} />}
    <Facts rows={rows} layout="rows" />
  </>;
}

// When the collection last ran, how long it took and how it ended, or that it is running now.
function collection_text(gc: NonNullable<CacheStorage["gc"]>) {
  if (gc.running) return <span>running{gc.started_epoch === null ? "" : <>, started <Age epoch={gc.started_epoch} /></>}</span>;
  if (gc.started_epoch === null) return <span className="muted">never run</span>;
  const failed = gc.result !== "" && gc.result !== "success";
  const took = gc.finished_epoch === null ? "" : `, took ${duration(Math.max(0, gc.finished_epoch - gc.started_epoch))}`;
  const ended = failed ? `failed: ${gc.result}${gc.exit_status ? `, status ${gc.exit_status}` : ""}` : "succeeded";
  return <span>last run <Age epoch={gc.started_epoch} />{took}, <span className={failed ? "tone-bad" : "tone-good"}>{ended}</span></span>;
}

interface Sample {
  name: string;
  value: number;
}

// What the cache server's own endpoints answered.
function ServerDetails({ cache }: { cache: Cache }) {
  const server = cache.server!;
  const rows: Fact[] = [];
  if (cache.server_urls.info !== null) rows.push(["Cache info", <code>{cache.server_urls.info}</code>]);
  for (const [key, value] of Object.entries(server.info ?? {})) rows.push([key, value]);
  if (cache.server_urls.health !== null) rows.push(["Health", <span><code>{cache.server_urls.health}</code>{` ${server.healthy === null ? "" : server.healthy ? "healthy" : "not healthy"}`}</span>]);
  if (cache.server_urls.metrics !== null) rows.push(["Metrics", <code>{cache.server_urls.metrics}</code>]);
  rows.push(["Last read", <Age epoch={server.checked_epoch} />]);
  return <>
    <MessagesList messages={server.messages} />
    <Facts rows={rows} layout="rows" />
    {server.metrics.length > 0 && (
      <DataTable<Sample> caption="Cache server metrics" rows={server.metrics} row_key={(sample) => sample.name} columns={[
        { label: "Metric", cell: (sample) => <code className="small">{sample.name}</code> },
        { label: "Value", cell: (sample) => (/_bytes(\{|$)/.test(sample.name) ? bytes(sample.value) : sample.value.toLocaleString()) },
      ]} />
    )}
  </>;
}

function Details({ cache }: { cache: Cache }) {
  const rows: Fact[] = [
    ["Builds on", cache.hosts.length === 0 ? "this server" : cache.hosts.join(", then ")],
    ["Flake", <FlakeLink flake_id={cache.flake_id} reference={cache.flake} />],
    ["Cache", <code>{cache.cache_url}</code>],
    ["Checked every", `${Math.round(cache.interval / 60)} minutes`],
    ["Daily Build all", cache.build_at === null ? "off" : <span>at {cache.build_at}, last slot <Age epoch={cache.scheduled_build} /></span>],
    ["Builds for", cache.deployments.length === 0 ? "no deployment names it" : (
      <span>{cache.deployments.map((deployment, index) => <Fragment key={deployment.id}>{index === 0 ? "" : ", "}<a href={link(["deployments", deployment.id])}>{deployment.name}</a></Fragment>)}</span>
    )],
  ];
  for (const target of cache.targets) {
    const where = target.build_link === null ? "not rooted" : `rooted at ${target.build_link}${target.kept_only_in_cache ? ", dropped once pushed" : ""}`;
    rows.push([target.name, <span><code>{target.installable}</code><span className="muted small"> {where}</span></span>]);
  }
  return <Facts rows={rows} layout="rows" />;
}

const build_all_words: Record<string, [text: string, tone: "good" | "bad" | "warn" | "none"]> = {
  ok: ["Built", "good"], present: ["Already in the cache", "good"], failed: ["Build failed", "bad"], push_failed: ["Push failed", "bad"], eval_failed: ["Evaluation failed", "bad"],
  not_reported: ["Not reported", "warn"], superseded: ["Superseded", "none"], stopped: ["Stopped", "warn"], not_started: ["Not started", "warn"],
};

type BuildAllResult = BuildAllOutcome["results"][number];

// How the last Build all ended for each target, each linking to its own Build.
function BuildAllSection({ outcome }: { outcome: BuildAllOutcome }) {
  return (
    <Section title={<span>Last build all <a className="small" href={link(["jobs", String(outcome.job_id)])}>job #{outcome.job_id}</a></span>}>
      <DataTable<BuildAllResult> caption="Last build all" rows={outcome.results} row_key={(result) => result.name} columns={[
        { label: "Target", cell: (result) => <strong>{result.name}</strong> },
        { label: "Result", cell: (result) => {
          const [text, tone] = build_all_words[result.result] ?? [sentence_case(result.result), "none"];
          return <Badge tone={tone}>{text}</Badge>;
        } },
        { label: "Took", cell: (result) => (result.seconds === null ? "—" : duration(result.seconds)) },
        { label: "Build", cell: (result) => (result.job_id == null ? "—" : <a href={link(["jobs", String(result.job_id)])}>job #{result.job_id}</a>) },
      ]} />
    </Section>
  );
}

// How many targets pass, out of all of them.
function count(cache: Cache, good: (row: TargetRow) => boolean): string {
  const rows = cache.reading?.rows ?? [];
  return rows.length === 0 ? "—" : `${rows.filter(good).length} / ${rows.length}`;
}
