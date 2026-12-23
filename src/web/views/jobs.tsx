// The Jobs pages: every update, build, switch, reboot, collection, cache build and push, and one job with its whole output.
// The Builds tab beside the list is builds.tsx.

import { Badge, StateBadge, type Tone } from "@x-tech-laboratories/x-app/web/react/badges";
import { confirm_dialog } from "@x-tech-laboratories/x-app/web/react/dialog";
import { JobBadge, JobDetails, StopJobButton } from "@x-tech-laboratories/x-app/web/react/jobs";
import { Crumbs, PageHeading, Section, Stack, Tabs, Tile, Tiles, type Fact } from "@x-tech-laboratories/x-app/web/react/layout";
import { ProgressBar } from "@x-tech-laboratories/x-app/web/react/progress";
import { Empty, Loaded, use_resource } from "@x-tech-laboratories/x-app/web/react/states";
import { DataTable } from "@x-tech-laboratories/x-app/web/react/table";
import { Age, use_now } from "@x-tech-laboratories/x-app/web/react/time";
import { duration } from "@x-tech-laboratories/x-app/web/format";
import { link } from "@x-tech-laboratories/x-app/web/router";
import { useMemo, useState } from "react";
import { plan_tree, type PlannedPath, type PlannedState, type PlanRow } from "../../shared/build_plan.ts";
import { api, type BuildProgress, type FlakeRevision, type JobLink, type JobWithOutput, type ListedJob } from "../api.ts";
import { JobOwner, job_owner_text, live, revision_label, run_action, plain_toast } from "./shared.tsx";

// The tabs over the job history: every job, or the finished builds with what they made.
export function JobsTabs({ active }: { active: "jobs" | "builds" }) {
  return <Tabs label="Jobs" active={active} items={[{ id: "jobs", label: "All jobs", href: link(["jobs"]) }, { id: "builds", label: "Builds", href: link(["builds"]) }]} />;
}

// ── List ─────────────────────────────────────────────────────────────────────

// Every job, evaluations and checks among them, or with a revision only the jobs that work on it; each with the jobs it
// descends from, so it always shows under the job that started it.
export function JobsView({ revision = null }: { revision?: number | null }) {
  const query = revision !== null ? `&revision=${revision}` : "&evaluations=1";
  const jobs = use_resource(() => api<ListedJob[]>(`/api/jobs?limit=200&parents=1${query}`), [query], live);
  return (
    <div className="page">
      <PageHeading title="Jobs" subtitle={revision !== null ? <>
        The jobs of revision {revision}: its evaluations, checks, builds, switches and the update that made it, newest first.{" "}
        <a href={link(["jobs"])}>Show every job</a>
      </> : <>
        Every evaluation, update, check, build, switch, reboot, collection, cache build and push, install and media build, newest first.
      </>} />
      <JobsTabs active="jobs" />
      <Section title="History">
        <Stack>
          <Loaded resource={jobs}>
            {(found) => (found.length === 0
              ? <Empty title="No jobs yet." hint="Updates, builds, switches, reboots, collections, cache builds and pushes show here with their output." />
              : <JobsTree jobs={found} />)}
          </Loaded>
        </Stack>
      </Section>
    </div>
  );
}

// ── Chains ───────────────────────────────────────────────────────────────────

// A job of the list with the jobs it started that the list also holds.
export interface JobNode {
  job: ListedJob;
  children: JobNode[];
}

// The jobs as trees of what started what: a job whose parent the list holds sits under it, oldest child first, and
// every other job heads a tree, newest activity first: a tree comes where its newest job would, so a chain started long
// ago by a job the list holds only for context still shows among the jobs it led to.
export function job_tree(jobs: ListedJob[]): JobNode[] {
  const nodes = new Map(jobs.map((job) => [job.id, { job, children: [] } as JobNode]));
  const roots: JobNode[] = [];
  for (const job of jobs) {
    const node = nodes.get(job.id)!;
    const parent = job.parent_job_id === null ? undefined : nodes.get(job.parent_job_id);
    if (parent === undefined) roots.push(node);
    else parent.children.push(node);
  }
  for (const node of nodes.values()) node.children.sort((first, second) => first.job.id - second.job.id);
  const newest = (node: JobNode): number => Math.max(node.job.id, ...node.children.map(newest));
  return roots.map((node) => ({ node, newest: newest(node) })).sort((first, second) => second.newest - first.newest).map(({ node }) => node);
}

// The job history as trees of what started what, each chain open at first. A job listed only because one below it
// descends from it, such as a check while checks are hidden, is dimmed; a job whose parent is not on the page at all
// links to it.
function JobsTree({ jobs }: { jobs: ListedJob[] }) {
  const rows = useMemo(() => job_tree(jobs), [jobs]);
  const shown = useMemo(() => new Set(jobs.map((job) => job.id)), [jobs]);
  const [expanded, set_expanded] = useState<string[] | true>(true);
  return (
    <DataTable<JobNode> caption="Jobs" rows={rows} row_key={(row) => String(row.job.id)} get_children={(row) => (row.children.length > 0 ? row.children : undefined)}
      expanded={expanded} on_expanded_change={set_expanded}
      row_style={({ job }) => (job.context ? { opacity: 0.6 } : undefined)}
      row_title={({ job }) => (job.context ? "Shown because a job below it descends from it" : undefined)} columns={[
        { label: "Job", cell: ({ job }) => <>
          <a href={link(["jobs", String(job.id)])}>{job.kind}</a>
          {job.parent_job_id !== null && !shown.has(job.parent_job_id) && <> <a className="muted small" href={link(["jobs", String(job.parent_job_id)])}>from job {job.parent_job_id}</a></>}
        </>, text: ({ job }) => job.kind },
        { label: "ID", cell: ({ job }) => <a href={link(["jobs", String(job.id)])}>{job.id}</a>, text: ({ job }) => String(job.id), sort: ({ job }) => job.id },
        { label: "For", cell: ({ job }) => <JobOwner job={job} />, text: ({ job }) => job_owner_text(job) },
        { label: "State", cell: ({ job }) => <JobBadge state={job.state} />, text: ({ job }) => job.state },
        { label: "Started", cell: ({ job }) => <Age epoch={job.started_epoch} />, sort: ({ job }) => job.started_epoch },
        { label: "By", cell: ({ job }) => job.trigger },
        { label: "Last line", cell: ({ job }) => <span className="muted small">{job.error ?? job.progress ?? ""}</span>, text: ({ job }) => job.error ?? job.progress ?? "" },
      ]} />
  );
}

// ── One job ──────────────────────────────────────────────────────────────────

// Loads a job, asking only for the output that follows what was loaded before when there was some, and adds it on.
export function job_loader(id: number): (fresh?: boolean) => Promise<JobWithOutput> {
  let known: JobWithOutput | null = null;
  return async (fresh = false) => {
    const query = known === null || fresh ? "" : `?from=${known.output_length}&cuts=${known.output_cuts}`;
    const loaded = await api<JobWithOutput>(`/api/jobs/${id}${query}`);
    if (loaded.output_from === 0) known = loaded;
    // Output that continues what another load, finished meanwhile, no longer has is fetched whole instead.
    else if (known === null || known.output_cuts !== loaded.output_cuts || known.output.length < loaded.output_from) known = await api<JobWithOutput>(`/api/jobs/${id}`);
    else known = { ...loaded, output: known.output.slice(0, loaded.output_from) + loaded.output, output_from: 0 };
    return known;
  };
}

export function JobView({ id }: { id: number }) {
  // A finished job's output no longer changes, so its page stops fetching it again; a running one's page fetches only
  // the output added since, rather than all of it on every change.
  const [finished, set_finished] = useState(false);
  const load = useMemo(() => job_loader(id), [id]);
  const job = use_resource(() => load(), [id], finished ? {} : live);
  // Set during render, as React does for state that follows a value, rather than in an effect that renders twice.
  const state = job.data?.state;
  if (state !== undefined && finished !== (state !== "running")) set_finished(state !== "running");

  const stop = async () => {
    await run_action(`/api/jobs/${id}/stop`, { done: () => job.reload(true), tell: plain_toast });
  };

  const force_start = () => confirm_dialog({
    title: `Force start job ${id}`,
    message: `Start job ${id} now? Every other evaluation, update, check, build and push on ${job.data?.agent ?? "this server"} is frozen until it ends, then resumes.`,
    confirm_label: "Force start",
    run: async () => {
      await run_action(`/api/jobs/${id}/force-start`, { done: () => job.reload(true), tell: plain_toast });
    },
  });
  // A held Build and a switch waiting to build say so in their progress until they start.
  const waiting = state === "running" && (job.data?.progress ?? "").startsWith("Waiting to build on");

  return (
    <div className="page">
      <Crumbs items={[["Jobs", link(["jobs"])], [`Job ${id}`, null]]} />
      <PageHeading title={`Job ${id}`} actions={state === "running" && <>
        {waiting && <button className="accent" onClick={force_start}>Force start</button>}
        <StopJobButton job_id={id} stop={stop} message={job.data?.kind === "switch"
          ? `Stop job ${id}? A switch stopped while it activates can leave ${job.data.deployment_id} part-way between systems.`
          : `Stop job ${id}? Its processes on ${job.data?.agent ?? "this server"} are ended, and the job fails as stopped.`} />
      </>} />
      <Stack>
        <Loaded resource={job}>
          {(found) => {
            const operation = operation_text(found.command);
            const progress = live_progress(found.live);
            return (
              <JobDetails job={found} owner={<JobOwner job={found} />}
                facts={[
                  ["Runs on", found.agent ?? "this server"],
                  ...(waiting ? [["Waiting", <WaitingFact progress={found.progress ?? ""} />] as Fact] : []),
                  ...(found.parent_job_id === null ? [] : [["Started after", <a href={link(["jobs", String(found.parent_job_id)])}>job {found.parent_job_id}</a>] as Fact]),
                  ...(found.revision === null ? [] : [["Revision", <RevisionFact revision={found.revision} />] as Fact]),
                  ...(found.superseded_by == null ? [] : [["Superseded by", <RevisionFact revision={found.superseded_by} />] as Fact]),
                  ...(found.frozen_by === null ? [] : [["Frozen for", <a href={link(["jobs", String(found.frozen_by)])}>job {found.frozen_by}</a>] as Fact]),
                ]}
                command={operation === null ? undefined : { title: "Operation", text: operation }}>
                {found.children.length > 0 && <Section title="Led to"><ChildJobs jobs={found.children} /></Section>}
                {progress && <LiveProgress progress={progress} running={found.state === "running"} />}
              </JobDetails>
            );
          }}
        </Loaded>
      </Stack>
    </div>
  );
}

// Why a job has not started yet, as its progress says, with the job it waits for linked.
function WaitingFact({ progress }: { progress: string }) {
  const blocking = /job #(\d+)/.exec(progress);
  if (blocking === null) return <span>{progress}</span>;
  const [label, id = ""] = blocking;
  const at = blocking.index;
  return <span>{progress.slice(0, at)}<a href={link(["jobs", id])}>{label}</a>{progress.slice(at + label.length)}</span>;
}

// The flake revision a job works on: its commit, linking to the flake, and to the revision's other jobs.
function RevisionFact({ revision }: { revision: FlakeRevision }) {
  return <span>
    <code title={revision.commit}>{revision_label(revision.commit)}</code> of <a href={link(["flakes", revision.flake_id])}>{revision.flake_id}</a>
    {revision.position !== null && <span className="muted small"> position {revision.position}</span>}
    {revision.abandoned && <> <Badge tone="warn" title="A force push or a reset took this commit off the flake's branch">Abandoned</Badge></>}
    {" "}<a className="small" href={link(["jobs"], { revision: String(revision.id) })}>every job of this revision</a>
  </span>;
}

// The jobs one job started, each with its owner and how it went.
function ChildJobs({ jobs }: { jobs: JobLink[] }) {
  return (
    <ul className="activities">
      {jobs.map((job) => (
        <li key={job.id}>
          <JobBadge state={job.state} /><a href={link(["jobs", String(job.id)])}>{job.kind} #{job.id}</a>
          <span className="muted small">for <JobOwner job={job} />, {job.trigger}, <Age epoch={job.started_epoch} /></span>
        </li>
      ))}
    </ul>
  );
}

// ── Build progress ───────────────────────────────────────────────────────────

// Nix's activity type for building one derivation.
const build_activity_type = 105;

// What a build has built and downloaded, and, when nix listed its plan, every derivation in it as a tree.
function LiveProgress({ progress, running }: { progress: BuildProgress; running: boolean }) {
  const planned = progress.planned ?? {};
  return <>
    <Section title="Progress"><ProgressView progress={progress} running={running} /></Section>
    {Object.keys(planned).length > 0 && <Section title="Derivations"><PlanTable planned={planned} running={running} /></Section>}
  </>;
}

// What a build has built and downloaded, and what it is building and downloading now.
function ProgressView({ progress, running }: { progress: BuildProgress; running: boolean }) {
  const activities = Object.values(progress.activities);
  const building = activities.filter((activity) => activity.type === build_activity_type);
  const downloading = activities.filter((activity) => activity.type !== build_activity_type);
  const of = (expected: number | null) => (expected === null ? "" : ` of ${expected}`);
  const built = Math.max(0, progress.builds_done - progress.builds_failed);
  return (
    <Stack tight>
      {running && <ProgressBar label="Built" value={progress.builds_expected === null ? null : built} max={progress.builds_expected ?? undefined} detail={`${built}${of(progress.builds_expected)} built`} />}
      <Tiles>
        <Tile label="Built" value={`${built}${of(progress.builds_expected)}`} />
        <Tile label="Building" value={String(building.length)} />
        <Tile label="Failed" value={String(progress.builds_failed)} class_name={progress.builds_failed > 0 ? "tile-bad" : null} />
        <Tile label="Downloaded" value={`${progress.downloads_done}${of(progress.downloads_expected)}`} />
        <Tile label="Downloading" value={String(downloading.length)} />
      </Tiles>
      {running && activities.length > 0 && (
        <ul className="activities">
          {building.map((activity, index) => (
            <li key={`build-${index}`}><Badge tone="info">Building</Badge><code>{activity.name}</code>{activity.phase && <span className="muted small">{activity.phase}</span>}</li>
          ))}
          {downloading.map((activity, index) => <li key={`download-${index}`}><Badge tone="info">Downloading</Badge><code>{activity.name}</code></li>)}
        </ul>
      )}
    </Stack>
  );
}

// ── Derivations ──────────────────────────────────────────────────────────────

const planned_labels: Record<PlannedState, [text: string, tone: Tone]> = {
  waiting: ["Waiting", "none"], building: ["Building", "info"], built: ["Built", "good"], failed: ["Failed", "bad"],
  "dependency-failed": ["Dependency failed", "warn"], fetching: ["Fetching", "info"], fetched: ["Fetched", "good"], stopped: ["Stopped", "none"],
};

// Past this many planned paths, the tree opens only its top rows at first.
const opened_plan_size = 200;

// Every derivation the build plans to build, each under one that needs it, with the paths it fetches, and how each went.
function PlanTable({ planned, running }: { planned: Record<string, PlannedPath>; running: boolean }) {
  const rows = useMemo(() => plan_tree(planned), [planned]);
  const [expanded, set_expanded] = useState<string[] | true>(() => (Object.keys(planned).length > opened_plan_size ? [] : true));
  // A running build's unfinished paths count their time to now, read again every few seconds.
  const now = use_now(running ? 5000 : 60_000).getTime() / 1000;
  return (
    <DataTable<PlanRow> caption="Derivations" rows={rows} row_key={(row) => row.path} get_children={(row) => row.children}
      expanded={expanded} on_expanded_change={set_expanded} fill_last_column columns={[
        { label: "Derivation", cell: (row) => (row.planned === null ? <strong>{row.name}</strong> : <code className="small path" title={row.path}>{row.name}</code>) },
        { label: "Status", cell: (row) => <PlanStatus row={row} running={running} /> },
        { label: "Took", cell: (row) => {
          const started = row.planned?.started_epoch ?? null;
          if (started === null) return "";
          const finished = row.planned!.finished_epoch ?? (running ? now : null);
          return finished === null ? "" : duration(Math.max(0, Math.round(finished - started)));
        } },
        { label: "Needed by", cell: (row) => (row.needed_by > 1 ? <span className="muted small" title="Shown once, under the first that needs it">{row.needed_by} derivations</span> : "") },
      ]} />
  );
}

function PlanStatus({ row, running }: { row: PlanRow; running: boolean }) {
  if (row.planned === null) {
    const done = row.children.filter((child) => child.planned?.state === "fetched").length;
    return <span className="muted small">{done} of {row.children.length} fetched</span>;
  }
  const { state, phase, kind } = row.planned;
  // A path still waiting once the build has ended was never reached.
  if (state === "waiting" && !running) return <Badge tone="none">{kind === "build" ? "Not built" : "Not fetched"}</Badge>;
  return <><StateBadge labels={planned_labels} state={state} />{phase &&<span className="muted small"> {phase}</span>}</>;
}

// A job's live build progress, or null when it has none or its JSON is cut short.
function live_progress(text: string | null): BuildProgress | null {
  if (!text) return null;
  try {
    return JSON.parse(text) as BuildProgress;
  } catch {
    return null;
  }
}

// A job's operation laid out to read, or null for a job from before operations, whose command is a line of its own.
function operation_text(command: string): string | null {
  try {
    const value: unknown = JSON.parse(command);
    return typeof value === "object" && value !== null ? JSON.stringify(value, null, 2) : null;
  } catch {
    // A command that is not an operation's JSON is shown as it is.
    return null;
  }
}
