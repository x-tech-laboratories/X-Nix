// The Flakes pages: every flake as a card, and one flake with its locked inputs, its Update and what names it.

import { Meters } from "@x-tech-laboratories/x-app/web/react/charts";
import { confirm_dialog } from "@x-tech-laboratories/x-app/web/react/dialog";
import { Card, Cards, Crumbs, Facts, PageHeading, Section, Stack, Tile, Tiles, type Fact } from "@x-tech-laboratories/x-app/web/react/layout";
import { Empty, Loaded, use_resource } from "@x-tech-laboratories/x-app/web/react/states";
import { DataTable } from "@x-tech-laboratories/x-app/web/react/table";
import { toast } from "@x-tech-laboratories/x-app/web/react/toasts";
import { age, duration, stamp, until } from "@x-tech-laboratories/x-app/web/format";
import { EventsList } from "@x-tech-laboratories/x-app/web/react/events_list";
import { link } from "@x-tech-laboratories/x-app/web/router";
import { Badge } from "@x-tech-laboratories/x-app/web/react/badges";
import { api, type EventRow, type Flake, type FlakeRevisionView, type HeadWatch, type InputHead, type Job, type LockedInput, type RevisionSource, type Status } from "../api.ts";
import { Age, use_now } from "@x-tech-laboratories/x-app/web/react/time";
import { StatusBadge } from "../ui.tsx";
import { RolloutTracker } from "./rollout.tsx";
import { JobsTable, MessagesList, error_toast, live, revision_label, short_revision, run_action, useBusy } from "./shared.tsx";

const status_tones: Record<Status, string> = { online: "good", info: "good", unavailable: "warn", warning: "warn", failed: "bad" };

// ── List ─────────────────────────────────────────────────────────────────────

export function FlakesView() {
  const flakes = use_resource(() => api<Flake[]>("/api/flakes"), [], live);
  return (
    <div className="page">
      <PageHeading title="Flakes" subtitle="Each flake's locked inputs and how old they are, and the update that moves them on for every deployment naming it." />
      <Stack>
        <Loaded resource={flakes}>
          {(found) => (found.length === 0
            ? <Empty title="No flakes yet." hint="Name each flake and how it is updated under flakes in the config file, then name its id in each deployment's flake." />
            : <Cards>{found.map((flake) => <FlakeCard key={flake.id} flake={flake} />)}</Cards>)}
        </Loaded>
      </Stack>
    </div>
  );
}

function FlakeCard({ flake }: { flake: Flake }) {
  const reading = flake.reading;
  const tone = reading === null ? "none" : status_tones[reading.status];
  const job = flake.running_job;
  return (
    <Card title={flake.name} badge={<StatusBadge status={reading?.status ?? null} />} subtitle={flake.url} class_name={`tone-edge-${tone}`} href={link(["flakes", flake.id])}>
      <dl>
        <dt>Revision</dt><dd>{short_revision(reading?.revision ?? null)}</dd>
        <dt>Oldest input</dt><dd>{reading?.inputs_last_modified_epoch ? age(reading.inputs_last_modified_epoch) : "—"}</dd>
        <dt>Updated</dt><dd>{last_update_word(flake)}</dd>
        <dt>Used by</dt><dd>{String(flake.deployments.length + flake.caches.length)}</dd>
        {job && <><dt>Running</dt><dd>{`${job.kind}${job.progress ? `: ${job.progress}` : ""}`}</dd></>}
      </dl>
    </Card>
  );
}

// ── One flake ────────────────────────────────────────────────────────────────

interface FlakePage {
  flake: Flake;
  jobs: Job[];
  events: EventRow[];
  revisions: FlakeRevisionView[];
}

export function FlakeView({ id }: { id: string }) {
  const path = `/api/flakes/${encodeURIComponent(id)}`;
  const page = use_resource(async (): Promise<FlakePage> => {
    const [flake, jobs, events, revisions] = await Promise.all([
      api<Flake>(path),
      api<Job[]>(`/api/jobs?deployment=${encodeURIComponent(id)}&evaluations=1&limit=10`),
      api<EventRow[]>(`${path}/events`),
      api<FlakeRevisionView[]>(`${path}/revisions?limit=20`),
    ]);
    return { flake, jobs, events, revisions };
  }, [id], live);
  const flake = page.data?.flake ?? null;

  // One action at a time, so a double click never posts twice.
  const [busy, guard] = useBusy();

  const run_refresh = () => guard(async () => {
    toast("Reading the flake…");
    await api(`${path}/refresh`, "POST").catch(error_toast);
    await page.reload(true);
  });

  const run_update = () => guard(async () => {
    await run_action(`${path}/update`, { done: () => page.reload(true) });
  });

  const ask_update = (shown: Flake) => {
    const where = shown.pushes_to === null ? "writes the lock in place" : `pushes a commit of the new lock to ${shown.pushes_to}`;
    confirm_dialog({
      title: `Update ${shown.name}`,
      message: `Update every input of ${shown.name}'s lock now? It ${where}, and every deployment naming the flake evaluates afresh.`,
      confirm_label: "Update",
      danger: true,
      run: run_update,
    });
  };

  return (
    <div className="page">
      <Crumbs items={[["Flakes", link(["flakes"])], [id, null]]} />
      <PageHeading
        title={<>{flake?.name ?? id} {flake && <StatusBadge status={flake.reading?.status ?? null} />}</>}
        actions={flake && <>
          <button disabled={flake.running_job !== null || busy} title={flake.running_job ? "An update is running" : undefined} onClick={() => void run_refresh()}>Read now</button>
          <button className="accent solid" disabled={flake.update_refusal !== null || busy} title={flake.update_refusal ?? undefined} onClick={() => ask_update(flake)}>Update</button>
        </>}
      />
      <Stack>
        <Loaded resource={page}>
          {({ flake: found, jobs, events, revisions }) => <>
            <FlakeTiles flake={found} />
            <Section title="Findings"><MessagesList messages={found.reading?.messages ?? []} /></Section>
            <Section title="Details"><Details flake={found} /></Section>
            <Section title="Revisions">{revisions.length === 0
              ? <Empty title="No revisions recorded yet." hint="Each commit a read, an update, the branch-head watch or a push finds is kept here once the flake is read." />
              : <RevisionsTable revisions={revisions} />}</Section>
            <Section title="Used by"><UsedBy flake={found} /></Section>
            <Section title="Jobs">{jobs.length === 0 ? <Empty title="No updates yet." /> : <JobsTable jobs={jobs} show_deployment={false} />}</Section>
            <Section title="Events">{events.length === 0 ? <Empty title="No events yet." /> : <EventsList events={events} />}</Section>
            <Section title="Locked inputs">{(found.reading?.inputs.length ?? 0) === 0 ? <Empty title="Not read yet." /> : <><InputAges flake={found} /><InputsTable flake={found} /></>}</Section>
          </>}
        </Loaded>
      </Stack>
    </div>
  );
}

// ── Parts ────────────────────────────────────────────────────────────────────

function FlakeTiles({ flake }: { flake: Flake }) {
  const reading = flake.reading;
  const failed = flake.last_update !== null && !flake.last_update.succeeded;
  return (
    <Tiles>
      <Tile label="Revision" value={short_revision(reading?.revision ?? null)} />
      <Tile label="Last changed" value={reading?.last_modified_epoch ? age(reading.last_modified_epoch) : "—"} />
      <Tile label="Oldest input" value={reading?.inputs_last_modified_epoch ? age(reading.inputs_last_modified_epoch) : "—"} class_name={is_stale(flake, reading?.inputs_last_modified_epoch ?? null) ? "tone-edge-warn" : null} />
      <Tile
        label="Last update"
        value={flake.last_update === null ? "—" : <a href={link(["jobs", String(flake.last_update.job_id)])} title={flake.last_update.summary}>{last_update_word(flake)}</a>}
        class_name={failed ? "tile-bad" : null}
      />
    </Tiles>
  );
}

// When the last update ended and whether it worked, in a few words.
function last_update_word(flake: Flake): string {
  const last = flake.last_update;
  if (last === null) return "—";
  return last.succeeded ? age(last.finished_epoch) : `Failed ${age(last.finished_epoch)}`;
}

// Whether an input last changed longer ago than the flake's max_input_age allows.
function is_stale(flake: Flake, epoch: number | null): boolean {
  return flake.max_input_age !== null && epoch !== null && Date.now() / 1000 - epoch > flake.max_input_age;
}

// How old each input is, against the max_input_age when the flake sets one, oldest first.
function InputAges({ flake }: { flake: Flake }) {
  const now = use_now().getTime() / 1000;
  const dated = flake.reading!.inputs.flatMap((input) => (input.last_modified_epoch === null ? [] : [{ ...input, last_modified_epoch: input.last_modified_epoch }])).sort((first, second) => first.last_modified_epoch - second.last_modified_epoch);
  const oldest = dated[0] === undefined ? 1 : now - dated[0].last_modified_epoch;
  // The limit sits three quarters along, so inputs past it still show how far past.
  const scale = flake.max_input_age === null ? oldest : Math.max(oldest, flake.max_input_age / 0.75);
  return (
    <Meters message="No input has a date." rows={dated.map((input) => {
      const stale = is_stale(flake, input.last_modified_epoch);
      return {
        label: input.name, href: null, value_text: age(input.last_modified_epoch), percent: Math.min(100, ((now - input.last_modified_epoch) / Math.max(1, scale)) * 100),
        color: stale ? "var(--status-warning)" : "var(--series-1)", marks: flake.max_input_age === null ? [] : [(flake.max_input_age / scale) * 100],
        title: stale ? "Older than the flake's max_input_age" : null,
      };
    })} />
  );
}

function InputsTable({ flake }: { flake: Flake }) {
  const heads = new Map(flake.input_heads.map((head) => [head.name, head]));
  return (
    <DataTable<LockedInput> caption="Locked inputs" rows={flake.reading!.inputs} row_key={(input) => input.name} columns={[
      { label: "Input", cell: (input) => <strong>{input.name}</strong> },
      { label: "Source", cell: (input) => (input.follows !== null ? <span className="muted">follows {input.follows}</span> : input.source ? <code>{input.source}</code> : "—") },
      { label: "Revision", cell: (input) => (input.revision ? <code>{short_revision(input.revision)}</code> : "—") },
      { label: "Last changed", cell: (input) => (input.last_modified_epoch === null ? "—" : (
        <span className={is_stale(flake, input.last_modified_epoch) ? "tone-warn" : undefined} title={stamp(input.last_modified_epoch)}>
          {age(input.last_modified_epoch)}{is_stale(flake, input.last_modified_epoch) && <span className="visually-hidden"> (older than max_input_age)</span>}
        </span>
      )) },
      { label: "Upstream", cell: (input) => <UpstreamHead head={heads.get(input.name) ?? null} /> },
    ]} />
  );
}

// The latest head seen on an input's branch: current, or how long ago it moved past the lock and when that is taken.
function UpstreamHead({ head }: { head: InputHead | null }) {
  if (head === null) return <span className="muted">—</span>;
  const via = head.via === "graphql" ? "GitHub" : "git ls-remote";
  const title = `${head.revision} from ${via}${head.committed_epoch === null ? "" : `, committed ${stamp(head.committed_epoch)}`}`;
  if (!head.moved) return <span title={title}>current</span>;
  const since = head.moved_epoch === null ? "" : ` ${age(head.moved_epoch)}`;
  if (head.held !== null) {
    const tone = head.held.state === "failed" ? "tone-bad" : "tone-warn";
    return <span className={tone} title={title}>moved{since} to <code>{short_revision(head.revision)}</code>; waiting for its cache: {head.held.reason}, taken {until(head.held.until_epoch)} at the latest</span>;
  }
  const taken = head.pace === "at_once" ? "updating at once" : head.pace === "by_hand" ? "updated by hand" : head.due_epoch === null ? "updated on schedule" : `updates ${until(head.due_epoch)}`;
  return <span className="tone-warn" title={title}>moved{since} to <code>{short_revision(head.revision)}</code>; {taken}</span>;
}

// How the server watches branch heads, in a few words.
function head_watch_words(watch: HeadWatch): string {
  if (watch.state === "off") return `off: ${watch.detail ?? "not running"}`;
  const polled = watch.polled_epoch === null ? "not yet" : age(watch.polled_epoch);
  const refused = watch.refused.length === 0 ? "" : `; ${watch.refused.join(", ")} asked with git ls-remote`;
  if (watch.state === "backing_off") return `backing off, last answered ${polled}: ${watch.detail ?? ""}`;
  return `every ${duration(watch.interval ?? 0)} through the GitHub App, last ${polled}${refused}${watch.detail === null ? "" : `; ${watch.detail}`}`;
}

const seen_by_words: Record<RevisionSource, string> = { read: "a read", update: "an update", head_watch: "the head watch", push: "a push" };

// The revisions X-Nix has seen, newest on the branch first, each with how many jobs work on it.
export function RevisionsTable({ revisions }: { revisions: FlakeRevisionView[] }) {
  return (
    <DataTable<FlakeRevisionView> caption="Revisions" rows={revisions} row_key={(revision) => String(revision.id)} columns={[
      { label: "Commit", cell: (revision) => <>
        <code title={revision.commit}>{revision_label(revision.commit)}</code>
        {revision.abandoned && <> <Badge tone="warn" title="A force push or a reset took this commit off the branch, so it is never newer than one still on it">Abandoned</Badge></>}
      </>, text: (revision) => revision.commit },
      { label: "Position", cell: (revision) => (revision.position === null ? <span className="muted" title="Not placed on the branch yet, such as a commit only an evaluation read">—</span> : String(revision.position)),
        sort: (revision) => revision.position ?? -Infinity },
      { label: "Committed", cell: (revision) => <Age epoch={revision.committed_epoch} />, sort: (revision) => revision.committed_epoch ?? 0 },
      { label: "Seen", cell: (revision) => <Age epoch={revision.seen_epoch} />, sort: (revision) => revision.seen_epoch },
      { label: "Seen by", cell: (revision) => (revision.seen_by_job_id === null ? seen_by_words[revision.seen_by]
        : <a href={link(["jobs", String(revision.seen_by_job_id)])}>{seen_by_words[revision.seen_by]}</a>), text: (revision) => seen_by_words[revision.seen_by] },
      { label: "Rollout", cell: (revision) => (revision.rollout === undefined ? <EvaluationCounts revision={revision} />
        : <RolloutTracker rollout={revision.rollout} compact />),
        sort: (revision) => revision.rollout?.switched.done ?? (revision.evaluations_succeeded + revision.evaluations_failed + revision.evaluations_running) },
      { label: "Jobs", cell: (revision) => (revision.job_count === 0 ? <span className="muted">none</span>
        : <a href={link(["jobs"], { revision: String(revision.id) })}>{revision.job_count === 1 ? "1 job" : `${revision.job_count} jobs`}</a>), sort: (revision) => revision.job_count },
    ]} />
  );
}

// How the deployments' evaluations of a revision stand, as counts of each state.
function EvaluationCounts({ revision }: { revision: FlakeRevisionView }) {
  const parts = [
    revision.evaluations_succeeded > 0 && <Badge key="succeeded" tone="good" title="Deployments whose evaluation of this revision succeeded">{revision.evaluations_succeeded} succeeded</Badge>,
    revision.evaluations_failed > 0 && <Badge key="failed" tone="bad" title="Deployments whose evaluation of this revision failed">{revision.evaluations_failed} failed</Badge>,
    revision.evaluations_running > 0 && <Badge key="running" tone="info" title="Deployments evaluating this revision now">{revision.evaluations_running} running</Badge>,
  ].filter(Boolean);
  return parts.length === 0 ? <span className="muted">none</span> : <>{parts.flatMap((part, index) => (index === 0 ? [part] : [" ", part]))}</>;
}

interface UsedEntry {
  id: string;
  name: string;
  kind: string;
  href: string;
}

function UsedBy({ flake }: { flake: Flake }) {
  if (flake.deployments.length + flake.caches.length === 0) return <Empty title="Nothing names this flake." hint="Name its id in a deployment's or a cache's flake." />;
  const entries: UsedEntry[] = [
    ...flake.deployments.map((deployment) => ({ id: deployment.id, name: deployment.name, kind: "Deployment", href: link(["deployments", deployment.id]) })),
    ...flake.caches.map((cache) => ({ id: cache.id, name: cache.name, kind: "Cache", href: link(["cache", cache.id]) })),
  ];
  return (
    <DataTable<UsedEntry> caption="Used by" rows={entries} row_key={(entry) => entry.href} columns={[
      { label: "Name", cell: (entry) => <a href={entry.href}>{entry.name}</a> },
      { label: "Kind", cell: (entry) => entry.kind },
    ]} />
  );
}

function Details({ flake }: { flake: Flake }) {
  const reading = flake.reading;
  const rows: Fact[] = [
    ["Reference", <code>{flake.url}</code>],
    ["Reads and updates on", flake.host ?? "this server"],
    ["Read every", duration(flake.interval)],
    ["Last read", <Age epoch={reading?.checked_epoch} />],
    ["Daily update", flake.update_at === null ? "off" : <span>at {flake.update_at}, last slot <Age epoch={flake.scheduled_update} /></span>],
    ["Moved inputs", flake.update_at !== null ? `updated at ${flake.update_at}` : flake.update_every === null ? "updated by hand" : `updated together every ${duration(flake.update_every)}`],
    ["Branch heads", head_watch_words(flake.head_watch)],
    ["Update", flake.update_refusal !== null && flake.running_job === null ? flake.update_refusal : flake.pushes_to === null ? "writes the lock in place" : <span>pushes to <code>{flake.pushes_to}</code></span>],
  ];
  if (flake.pushes_to !== null) rows.push(["Commit author", flake.commit_author], ["Commit message", <code>{flake.commit_message}</code>]);
  if (flake.max_input_age !== null) rows.push(["Input age limit", duration(flake.max_input_age)]);
  if (flake.last_update !== null) rows.push(["Last update changed", flake.last_update.summary]);
  if (reading?.metadata_error) rows.push(["Read error", <pre className="output">{reading.metadata_error}</pre>]);
  return <Facts rows={rows} layout="rows" />;
}
