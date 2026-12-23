// What several views show the same way: drift, waiting badges, actions with their confirmations, package diffs and jobs.

import { Badge, Chips, MonitorBadge, WordBadge } from "@x-tech-laboratories/x-app/web/react/badges";
import { confirm_dialog } from "@x-tech-laboratories/x-app/web/react/dialog";
import { EventsList } from "@x-tech-laboratories/x-app/web/react/events_list";
import { JobsTable as SharedJobsTable } from "@x-tech-laboratories/x-app/web/react/jobs";
import { Empty } from "@x-tech-laboratories/x-app/web/react/states";
import { DataTable } from "@x-tech-laboratories/x-app/web/react/table";
import { toast } from "@x-tech-laboratories/x-app/web/react/toasts";
import { describe_error } from "@x-tech-laboratories/x-app/web/errors";
import { size, size_change } from "@x-tech-laboratories/x-app/web/format";
import { link } from "@x-tech-laboratories/x-app/web/router";
import { useCallback, useRef, useState, type ReactNode } from "react";
import {
  api, changes, type ActionOutcome, type ActionView, type ClosureDiff, type Deployment, type DiffOutcome, type Job, type JobFor, type Message, type PackageChange,
} from "../api.ts";
import { Age } from "@x-tech-laboratories/x-app/web/react/time";

// An open page loads again whenever the server says something changed, and each minute for what it does not announce.
export const live = { watch: changes, refresh_in_milliseconds: 60_000 };

// ── Toasts ───────────────────────────────────────────────────────────────────

// Runs one piece of work at a time for a button: busy is true while it is in flight, to disable the button, and a second
// call that arrives before it ends (a double click) is dropped and answers undefined.
export function useBusy(): [busy: boolean, run: <Result>(work: () => Promise<Result>) => Promise<Result | undefined>] {
  const [busy, set_busy] = useState(false);
  const running = useRef(false);
  const run = useCallback(async <Result,>(work: () => Promise<Result>): Promise<Result | undefined> => {
    if (running.current) return undefined;
    running.current = true;
    set_busy(true);
    try {
      return await work();
    } finally {
      running.current = false;
      set_busy(false);
    }
  }, []);
  return [busy, run];
}

// Tells what an action started, with a link to follow its job when it has one.
export function job_toast(message: string, job_id: number | null): void {
  toast(message, { tone: "good", link: job_id === null ? null : { href: link(["jobs", String(job_id)]), text: "Follow it" } });
}

export function error_toast(error: unknown): void {
  toast(describe_error(error), { tone: "bad" });
}

// Tells an outcome's message as good news, with no job to follow.
export const good_toast = (outcome: { message: string }): void => job_toast(outcome.message, null);

// Tells an outcome's message as news, neither good nor bad.
export const plain_toast = (outcome: { message: string }): void => void toast(outcome.message);

// Posts to one of the server's action routes, tells what it started, or why it could not, then calls done; answers the
// outcome, or null when the call failed. `tell` replaces the toast that links to the started job.
export async function run_action<Outcome extends { message: string } = ActionOutcome>(
  path: string, options: { body?: unknown; done?: () => unknown; tell?: (outcome: Outcome) => void } = {},
): Promise<Outcome | null> {
  let outcome: Outcome | null = null;
  try {
    outcome = await api<Outcome>(path, "POST", options.body);
    (options.tell ?? ((told: Outcome) => job_toast(told.message, (told as Partial<ActionOutcome>).job_id ?? null)))(outcome);
  } catch (error) {
    error_toast(error);
  }
  await options.done?.();
  return outcome;
}

// Tells what is being read, posts to a refresh route, tells why it failed when it did, then calls done.
export async function refresh_action(path: string, intro: string, done: () => unknown): Promise<void> {
  toast(intro);
  await api(`${path}/refresh`, "POST").catch(error_toast);
  await done();
}

// ── Deployments ──────────────────────────────────────────────────────────────

// Whether the deployment runs what its flake describes, or a later revision, in words and a tone.
export function drift_state(deployment: Deployment): [text: string, tone: "good" | "warn" | "bad" | "none"] {
  if (deployment.evaluation.eval_error !== null) return deployment.evaluation.eval_unreachable ? ["Evaluation unreachable", "warn"] : ["Evaluation failed", "bad"];
  const up_to_date = deployment.reading?.up_to_date ?? null;
  if (up_to_date === null) return [deployment.evaluating ? "Evaluating" : "Not evaluated yet", "none"];
  // A host ahead of its target counts as in sync, and says so.
  if (up_to_date && deployment.reading?.ahead === true) return ["Ahead", "good"];
  return up_to_date ? ["In sync", "good"] : ["Drifting", "warn"];
}

// ── Fleet ────────────────────────────────────────────────────────────────────

// What the deployment waits on before it runs what its flake describes: a rebuild for drift, a sync for a fresh evaluation.
export function WaitingOn({ deployment }: { deployment: Deployment }) {
  const reading = deployment.reading;
  if (reading === null) return <MonitorBadge status={null} />;
  const badges: ReactNode[] = [];
  if (reading.status === "unavailable" && reading.current === null) badges.push(<WordBadge key="unreachable" word="offline" />);
  if (deployment.evaluation.eval_error !== null) badges.push(<Badge key="failed" tone="bad">Evaluation failed</Badge>);
  if (reading.up_to_date === false) badges.push(<Badge key="rebuild" tone="warn" title="The flake evaluates to another closure; a switch brings the host there">Rebuild</Badge>);
  if (deployment.sync_pending) badges.push(<Badge key="sync" tone="info" title="A fresh evaluation is running or due">Sync</Badge>);
  if (badges.length === 0 && reading.up_to_date === true) badges.push(<Badge key="nothing" tone="good">Nothing</Badge>);
  if (badges.length === 0) badges.push(<Badge key="unevaluated" tone="none">Not evaluated yet</Badge>);
  return <Chips inline>{badges}</Chips>;
}

export function TagChips({ tags }: { tags: string[] }) {
  if (tags.length === 0) return null;
  return <Chips inline>{tags.map((tag) => <Badge key={tag}>@{tag}</Badge>)}</Chips>;
}

// ── Parts ────────────────────────────────────────────────────────────────────

// A flake reference, linked to the declared flake's page when it names one.
export function FlakeLink({ flake_id, reference }: { flake_id: string | null; reference: string }) {
  if (flake_id === null) return <code>{reference}</code>;
  return <span><a href={link(["flakes", flake_id])}>{flake_id}</a> <code className="muted small">{reference}</code></span>;
}

// What the last cycle found, each with its level.
export function MessagesList({ messages }: { messages: Message[] }) {
  return <EventsList events={messages.map((message) => ({ level: message.level, message: message.text }))} empty="Not read yet." />;
}

// ── Actions ──────────────────────────────────────────────────────────────────

// The actions that change the running or the booted system, whose confirmation shows what they change.
const diffed_actions = new Set<string>(["switch", "boot", "test"]);

// A button that runs one of a deployment's or a host's actions, posted under actions_path, asking first where the action
// says to, then calls done; given compare, a path that diffs the closures, the confirmation of a switch shows the diff.
export function ActionButton({ action, name, actions_path, compare, done }: {
  action: Pick<ActionView, "label" | "refusal" | "confirm"> & { id: string }; name: string; actions_path: string; compare?: string; done: () => unknown;
}) {
  const [comparing, set_comparing] = useState(false);
  const [busy, guard] = useBusy();

  const run = async () => void (await guard(() => run_action(`${actions_path}/${action.id}`, { done })));

  // A switch's confirmation first compares the running closure with the flake's, so the dialog shows the diff.
  const confirm_with_diff = async (compare_path: string, confirm: string) => {
    set_comparing(true);
    let body: ReactNode;
    try {
      const outcome = await api<DiffOutcome>(compare_path, "POST", {});
      body = outcome.diff === null || !outcome.diff.built
        ? <p className="muted">{outcome.message ?? "Nothing to compare."}</p>
        : <DiffView diff={outcome.diff} />;
    } catch (error) {
      body = <p className="tone-bad">Could not compare the closures: {describe_error(error)}</p>;
    } finally {
      set_comparing(false);
    }
    confirm_dialog({ title: `${action.label} ${name}`, message: <><p>{confirm}</p>{body}</>, confirm_label: action.label, danger: true, wide: true, run });
  };

  return (
    <button
      className={action.id === "reboot" ? "danger" : action.id === "switch" ? "accent solid" : undefined}
      disabled={action.refusal !== null || comparing || busy}
      title={action.refusal ?? undefined}
      onClick={() => {
        if (action.confirm === null) void run();
        else if (compare !== undefined && diffed_actions.has(action.id)) void confirm_with_diff(compare, action.confirm);
        else confirm_dialog({ title: `${action.label} ${name}`, message: action.confirm, confirm_label: action.label, danger: true, run });
      }}
    >
      {action.label}
    </button>
  );
}

// ── Package diff ─────────────────────────────────────────────────────────────

function versions(list: string[]): string {
  return list.length === 0 ? "∅" : list.map((version) => version || "ε").join(", ");
}

type ChangeRow = [kind: string, tone: string, change: PackageChange];

// What a switch would change: counts, the closure's size before and after, every changed package, and nix-diff's account.
export function DiffView({ diff }: { diff: ClosureDiff }) {
  if (!diff.built) return <Empty title="The flake's closure is not built on the host yet." hint="Build it first to see what a switch changes; a switch builds it anyway." />;
  const rows: ChangeRow[] = [
    ...diff.changed.map((change): ChangeRow => ["changed", "info", change]),
    ...diff.added.map((change): ChangeRow => ["added", "good", change]),
    ...diff.removed.map((change): ChangeRow => ["removed", "bad", change]),
  ];
  const before = diff.closure_before_bytes;
  const after = diff.closure_after_bytes;
  const closure_change = before !== null && after !== null ? `Closure ${size(before)} → ${size(after)} (${after === before ? "no change" : size_change(after - before)})` : null;
  return (
    <div className="stack diff">
      <div className="change-summary">
        <Badge tone="info">{diff.changed.length} changed</Badge>
        <Badge tone="good">{diff.added.length} added</Badge>
        <Badge tone="bad">{diff.removed.length} removed</Badge>
        {diff.resized.length > 0 && <Badge>{diff.resized.length} resized</Badge>}
        {closure_change && <span className="muted small">{closure_change}</span>}
      </div>
      {rows.length > 0
        ? <DataTable<ChangeRow> caption="Package changes" rows={rows} row_key={([kind, , change]) => `${kind}:${change.name}`} columns={[
          { label: "Package", cell: ([, , change]) => <code>{change.name}</code> },
          { label: "Change", cell: ([kind, tone]) => <span className={`tone-${tone}`}>{kind}</span> },
          { label: "Versions", cell: ([, , change]) => `${versions(change.from)} → ${versions(change.to)}` },
          { label: "Size", class: "number", cell: ([, , change]) => size_change(change.size_delta_bytes) },
        ]} />
        : <p className="muted">No package changed version.</p>}
      {diff.derivation_diff && <details className="command"><summary>Derivation differences (nix-diff)</summary><pre className="output">{diff.derivation_diff}</pre></details>}
      {diff.note && <p className="muted small">{diff.note}</p>}
      {diff.error && <p className="tone-bad">{diff.error}</p>}
      <p className="muted small">
        Compared <Age epoch={diff.checked_epoch} />
        {diff.job_id !== null && <> in <a href={link(["jobs", String(diff.job_id)])}>diff #{diff.job_id}</a></>}
      </p>
    </div>
  );
}

// ── Wording ──────────────────────────────────────────────────────────────────

// A flake revision cut to fit a tile, keeping the -dirty mark.
export function short_revision(revision: string | null): string {
  if (!revision) return "—";
  const dash = revision.indexOf("-");
  return dash === -1 ? revision.slice(0, 8) : revision.slice(0, Math.min(dash, 8)) + revision.slice(dash);
}

// A kept revision's identity cut to fit a table: a commit as short_revision cuts it, and the narHash that names a
// revision of a flake with no commit with its hash's kind kept.
export function revision_label(commit: string): string {
  const hash = /^(sha\d+-)(.*)$/.exec(commit);
  return hash === null ? short_revision(commit) : `${hash[1]}${hash[2]!.slice(0, 8)}`;
}

// ── Jobs ─────────────────────────────────────────────────────────────────────

// The jobs a cache runs, whose owner is a cache rather than a deployment.
// A host's own collection is owned by "host:<name>", which is read first, so a "collect" job here is a cache's Collect now.
const cache_job_kinds = new Set<Job["kind"]>(["check", "build-target", "build-all", "push", "collect"]);

// The jobs the Provision page starts, whose owner is a host being installed or a configuration's media.
const provision_job_kinds = new Set<Job["kind"]>(["install", "media"]);

// The jobs only a flake runs: its update, and the Land that puts an update's candidate on its branch.
const flake_job_kinds = new Set<Job["kind"]>(["update", "land"]);

// The page a job's owner is shown on, by what the server says the job is for, else by its kind.
export function job_owner_link(job: Pick<Job, "kind" | "deployment_id"> & Partial<Pick<Job, "for">>): string {
  const owner = job.for?.kind;
  if (owner === "provision" || provision_job_kinds.has(job.kind)) return link(["provision"]);
  if (owner === "flake" || flake_job_kinds.has(job.kind)) return link(["flakes", job.deployment_id]);
  if (job.deployment_id.startsWith("host:")) return link(["hosts", job.deployment_id.slice("host:".length)]);
  return link([owner === "cache" || (owner === undefined && cache_job_kinds.has(job.kind)) ? "cache" : "deployments", job.deployment_id]);
}

// A job as far as naming what it is for goes: its owner's id and kind, and the target and owner the server adds.
type OwnedJob = Pick<Job, "kind" | "deployment_id"> & Partial<Pick<Job, "target" | "for">>;

const owner_words: Record<JobFor["kind"], string> = { deployment: "Deployment", cache: "Cache", flake: "Flake", host: "Host", provision: "Provision" };

// What a job is for: as the server names it, else told from its owner's id and its kind, named by that id.
export function job_owner(job: OwnedJob): JobFor {
  if (job.for !== undefined) return job.for;
  const id = job.deployment_id;
  if (provision_job_kinds.has(job.kind)) return { kind: "provision", name: id, target_deployment: null };
  if (id.startsWith("host:")) return { kind: "host", name: id.slice("host:".length), target_deployment: null };
  return { kind: flake_job_kinds.has(job.kind) ? "flake" : cache_job_kinds.has(job.kind) ? "cache" : "deployment", name: id, target_deployment: null };
}

// What a job is for as one line of text, such as "Cache main › web-1", which its column sorts and filters by.
export function job_owner_text(job: OwnedJob): string {
  const owner = job_owner(job);
  return `${owner_words[owner.kind]} ${owner.name}${job.target ? ` › ${job.target}` : ""}`;
}

// What a job is for: its owner's kind and name, linking to the owner's page, then the target it acts on, linking to the
// deployment whose configuration it is when the server names one.
export function JobOwner({ job }: { job: OwnedJob }) {
  const owner = job_owner(job);
  return <span className="job-owner">
    <span className="muted">{owner_words[owner.kind]}</span> <a href={job_owner_link(job)}>{owner.name}</a>
    {job.target && <> › <JobTarget job={job} /></>}
  </span>;
}

// The one target a job acts on, linking to the deployment whose configuration it is when the server names one.
export function JobTarget({ job }: { job: OwnedJob }) {
  const deployment = job_owner(job).target_deployment;
  if (!job.target) return null;
  return deployment === null ? <span>{job.target}</span> : <a href={link(["deployments", deployment.id])} title={deployment.name}>{job.target}</a>;
}

// A job history; on an owner's own page, where the owner goes without saying, only the target each job acts on.
export function JobsTable({ jobs, show_deployment }: { jobs: Job[]; show_deployment: boolean }) {
  const owner = show_deployment ? (job: Job) => <JobOwner job={job} />
    : jobs.some((job) => job.target) ? (job: Job) => (job.target ? <JobTarget job={job} /> : "—") : undefined;
  return <SharedJobsTable jobs={jobs} job_href={(job) => link(["jobs", String(job.id)])} owner={owner} />;
}
