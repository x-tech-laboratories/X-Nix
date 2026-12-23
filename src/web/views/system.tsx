// The System tab of a host's page: the deployment it runs, with its drift, findings, pin, jobs, events and generations.

import { Badge, Chips } from "@x-tech-laboratories/x-app/web/react/badges";
import { BarChart } from "@x-tech-laboratories/x-app/web/react/charts";
import { CommitInput } from "@x-tech-laboratories/x-app/web/react/controls";
import { confirm_dialog } from "@x-tech-laboratories/x-app/web/react/dialog";
import { Facts, Section, Stack, Tile, Tiles, type Fact } from "@x-tech-laboratories/x-app/web/react/layout";
import { Empty, Loaded, use_resource } from "@x-tech-laboratories/x-app/web/react/states";
import { DataTable } from "@x-tech-laboratories/x-app/web/react/table";
import { toast } from "@x-tech-laboratories/x-app/web/react/toasts";
import { age, bytes, until } from "@x-tech-laboratories/x-app/web/format";
import { EventsList } from "@x-tech-laboratories/x-app/web/react/events_list";
import { link } from "@x-tech-laboratories/x-app/web/router";
import {
  api, type CacheEntry, type Deployment, type DeploymentEvaluations, type DeploymentTarget, type DiffOutcome, type EventRow, type Generation, type GenerationSize, type HostDeploymentView, type HostPlaceView, type Job, type RevisionEvaluationView, type SwitchAttemptsView, type SystemBuild,
} from "../api.ts";
import { ChartTable } from "./chart_text.tsx";
import { Age } from "@x-tech-laboratories/x-app/web/react/time";
import { DiffView, drift_state, error_toast, FlakeLink, JobsTable, MessagesList, TagChips, revision_label, run_action, good_toast, useBusy } from "./shared.tsx";

// ── Tab ──────────────────────────────────────────────────────────────────────

export interface SystemData {
  jobs: Job[];
  events: EventRow[];
  // Absent from a server older than evaluations per revision.
  evaluations?: DeploymentEvaluations | null;
  // Absent from a server older than builds and cache entries per store path.
  target?: DeploymentTarget | null;
  // Absent from a server older than host deployments per revision.
  deployments?: HostDeploymentView[] | null;
}

export async function load_system(deployment: Deployment): Promise<SystemData> {
  const id = encodeURIComponent(deployment.id);
  const [jobs, events, evaluations, target, deployments] = await Promise.all([
    api<Job[]>(`/api/jobs?deployment=${id}&evaluations=1&limit=10`),
    api<EventRow[]>(`/api/deployments/${id}/events`),
    api<DeploymentEvaluations>(`/api/deployments/${id}/evaluations?limit=10`).catch(() => null),
    api<DeploymentTarget>(`/api/deployments/${id}/target`).catch(() => null),
    api<HostDeploymentView[]>(`/api/deployments/${id}/deployments?limit=10`).catch(() => null),
  ]);
  return { jobs, events, evaluations, target, deployments };
}

export function SystemTab({ deployment, data, refresh }: { deployment: Deployment; data: SystemData; refresh: () => void }) {
  return <>
    <SystemTiles deployment={deployment} />
    <Section title="Findings"><MessagesList messages={deployment.reading?.messages ?? []} /></Section>
    <Section title="Details"><Details deployment={deployment} /></Section>
    <ChangesSection deployment={deployment} done={refresh} />
    <Section title="Pin"><PinForm deployment={deployment} done={refresh} /></Section>
    {data.target != null && data.target.revision !== null && <Section title="Target system"><TargetSection target={data.target} deployments={data.deployments ?? null} deployment_id={deployment.id} done={refresh} /></Section>}
    {data.evaluations != null && <Section title="Evaluations"><EvaluationsSection evaluations={data.evaluations} /></Section>}
    <Section title="Jobs">{data.jobs.length === 0 ? <Empty title="No jobs yet." /> : <JobsTable jobs={data.jobs} show_deployment={false} />}</Section>
    <Section title="Events">{data.events.length === 0 ? <Empty title="No events yet." /> : <EventsList events={data.events} />}</Section>
  </>;
}

// The generations, read from the host on demand rather than on every refresh of the page.
export function GenerationsSection({ deployment, refresh }: { deployment: Deployment; refresh: () => void }) {
  const generations = use_resource(async () => {
    const answer = await api<{ generations: Generation[] }>(`/api/deployments/${encodeURIComponent(deployment.id)}/generations`);
    return answer.generations;
  }, [deployment.id]);
  const done = () => {
    refresh();
    generations.reload(true);
  };
  return (
    <Section title="Generations" tools={<button onClick={() => generations.reload()}>Read again</button>}>
      <Stack>
        <Loaded resource={generations}>{(found) => <>
          <GenerationSizes deployment={deployment} generations={found} />
          <GenerationsTable deployment={deployment} generations={found} done={done} />
        </>}</Loaded>
      </Stack>
    </Section>
  );
}

// Each generation's closure size, oldest first, the running one in the accent; read after the list, as sizing takes longer.
function GenerationSizes({ deployment, generations }: { deployment: Deployment; generations: Generation[] }) {
  const sizes = use_resource(async () => {
    const answer = await api<{ sizes: GenerationSize[] }>(`/api/deployments/${encodeURIComponent(deployment.id)}/generations/sizes`);
    return answer.sizes;
  }, [deployment.id, generations.length]);
  const current = generations.find((generation) => generation.current)?.generation ?? null;
  return (
    <Loaded resource={sizes} lines={3}>
      {(found) => (
        <>
          <BarChart title="Closure size by generation" format={bytes} bars={[...found].reverse().map((size) => ({
            label: `Generation ${size.generation}`, value: size.closure_size_bytes, color: size.generation === current ? "var(--accent)" : "var(--series-3)",
          }))} />
          <ChartTable caption="Closure size by generation" head={["Generation", "Closure size"]}
            rows={found.map((size) => [`${size.generation}${size.generation === current ? " (running)" : ""}`, bytes(size.closure_size_bytes)])} />
        </>
      )}
    </Loaded>
  );
}

// ── Parts ────────────────────────────────────────────────────────────────────

// A NixOS version's release, such as 26.11 of 26.11.20261108.4c1a2f3; the whole version is in the findings.
function release_of(version: string): string {
  return /^\d+\.\d+/.exec(version)?.[0] ?? version;
}

// The system's state at a glance; what it is configured to do is under Details.
function SystemTiles({ deployment }: { deployment: Deployment }) {
  const reading = deployment.reading;
  const [drift, tone] = drift_state(deployment);
  return (
    <Tiles>
      <Tile label="Flake" value={drift} class_name={tone === "bad" ? "tile-bad" : null} />
      <Tile label="Reboot" value={reading?.reboot_required === true ? "Needed" : reading?.reboot_required === false ? "Not needed" : "—"} />
      <Tile label="Generation" value={String(reading?.generation ?? "—")} />
      <Tile label="Last switch" value={reading?.switched_epoch ? age(reading.switched_epoch) : "—"} />
      <Tile label="NixOS" value={reading?.version ? release_of(reading.version) : "—"} />
    </Tiles>
  );
}

// The commit or tag the deployment is fixed at, saved once the field is left or Enter is pressed, with buttons to follow the head or go back to the settings.
function PinForm({ deployment, done }: { deployment: Deployment; done: () => void }) {
  const [saving, guard] = useBusy();
  const send = (body: { pin?: string | null; reset?: boolean }) => guard(async () => {
    await run_action(`/api/deployments/${encodeURIComponent(deployment.id)}/pin`, { body, done, tell: good_toast });
  });
  const where = deployment.pin_overridden ? "set here" : "from the settings";
  return (
    <Stack>
      <p>
        {deployment.pin === null
          ? `Following the branch head of ${deployment.flake} (${where}).`
          : <span>Evaluating, building and switching <code>{deployment.pin}</code>{` of ${deployment.flake} (${where}).`}</span>}
      </p>
      <div className="toolbar">
        <label className="field">
          <span className="field-label">Commit or tag</span>
          <CommitInput type="text" className="filter" placeholder="commit hash or tag" aria-label="Pin" value={deployment.pin ?? ""} on_commit={(event) => {
            const typed = event.currentTarget.value.trim();
            if (typed !== (deployment.pin ?? "")) void send({ pin: typed === "" ? null : typed });
          }} />
        </label>
        <button type="button" disabled={deployment.pin === null || saving} onClick={() => void send({ pin: null })}>Follow the branch head</button>
        {deployment.pin_overridden && (
          <button type="button" disabled={saving} onClick={() => void send({ reset: true })}>
            {deployment.configured_pin === null ? "Use the settings (head)" : `Use the settings (${deployment.configured_pin})`}
          </button>
        )}
      </div>
    </Stack>
  );
}

function Details({ deployment }: { deployment: Deployment }) {
  const reading = deployment.reading;
  const evaluation = deployment.evaluation;
  const code = (text: string | null | undefined) => (text ? <code>{text}</code> : "—");
  const rows: Fact[] = [
    ["Deployment", deployment.name === deployment.id ? deployment.id : <span>{deployment.name} <code className="muted small">{deployment.id}</code></span>],
    ["Flake", <FlakeLink flake_id={deployment.flake_id} reference={deployment.flake} />],
    ["Configuration", deployment.configuration ?? reading?.hostname ?? "the host's own name"],
    ["Tags", deployment.tags.length === 0 ? "—" : <TagChips tags={deployment.tags} />],
    ["Running closure", code(reading?.current), "path"],
    ["Flake closure", code(evaluation.target), "path"],
  ];
  // A declared flake followed at its head shows its revision and inputs on its own page.
  if (deployment.flake_id === null || deployment.pin !== null) {
    rows.push(
      ["Flake revision", code(evaluation.flake_revision)],
      ["Flake last changed", <Age epoch={evaluation.flake_last_modified_epoch} />],
      ["Oldest input", <span>{evaluation.oldest_input ?? "—"} (<Age epoch={evaluation.inputs_last_modified_epoch} />)</span>],
    );
  }
  rows.push(
    ["Last evaluated", <span>
      {deployment.evaluating ? "evaluating now" : <Age epoch={evaluation.evaluated_epoch} />}
      {deployment.evaluated_by !== null && <> by the <a href={link(["cache", deployment.evaluated_by])}>{deployment.evaluated_by}</a> cache's check</>}
    </span>],
    ["Last read", <Age epoch={reading?.checked_epoch} />],
  );
  if (deployment.agents.eval !== deployment.host) rows.push(["Evaluates on", deployment.agents.eval ?? "this server"]);
  rows.push(["Builds on", `${deployment.agents.build ?? "this server"} now; ${direct_on_text[deployment.direct_on]}`]);
  if (deployment.agents.switch !== deployment.host) rows.push(["Switches from", deployment.agents.switch ?? "this server"]);
  const build_at = deployment.schedule.build;
  if (build_at !== null) rows.push(["Daily build", <span>at {build_at}, last slot <Age epoch={evaluation.scheduled.build} /></span>]);
  if (deployment.auto_switch) rows.push(["Automatic switch", "on"]);
  if (deployment.cache_id !== null) rows.push(["Built by", <a href={link(["cache", deployment.cache_id])}>the {deployment.cache_id} cache</a>]);
  rows.push(["Switch safety", safety_text(deployment)]);
  if (reading?.current) rows.push(["Closure browser", <a href={closure_link(deployment)}>Browse the running closure</a>]);
  if (evaluation.eval_error) rows.push(["Evaluation error", <pre className="output">{evaluation.eval_error}</pre>]);
  if (evaluation.metadata_error) rows.push(["Metadata error", <pre className="output">{evaluation.metadata_error}</pre>]);
  return <Facts rows={rows} layout="rows" />;
}

// What guards a switch, in one line.
// Where a build or switch builds, as direct_on says.
const direct_on_text: Record<Deployment["direct_on"], string> = {
  ranked: "the first connected host of its cache, else of its build agents",
  server: "this server",
  host: "the host itself",
};

function safety_text(deployment: Deployment): string {
  const safety = deployment.safety;
  const parts: string[] = [];
  if (safety.pre_switch_checks.length > 0) parts.push(`${safety.pre_switch_checks.length} pre-switch check${safety.pre_switch_checks.length === 1 ? "" : "s"}`);
  const health = safety.health_commands.length + safety.health_urls.length;
  if (health > 0) parts.push(`${health} health check${health === 1 ? "" : "s"} every ${safety.health_period}s for up to ${safety.health_timeout}s`);
  if (safety.magic_rollback) parts.push(`rolled back unless confirmed within ${safety.confirm_timeout}s of an activation that takes up to ${safety.activation_timeout}s`);
  if (safety.inhibit_sleep) parts.push("the host is kept awake while it switches");
  if (safety.close_nix_lock_holders) parts.push("what holds the Nix store database open is stopped once the activation waits a minute for it");
  return parts.length === 0 ? "none; the switch runs alone" : parts.join("; ");
}

// ── What a switch changes ────────────────────────────────────────────────────

// The last package diff, when it compares the running closure with the flake's current one.
function ChangesSection({ deployment, done }: { deployment: Deployment; done: () => void }) {
  const current = deployment.reading?.current ?? null;
  const target = deployment.evaluation.target;
  const [comparing, guard] = useBusy();
  if (current === null || target === null || current === target) return null;
  const diff = deployment.evaluation.last_diff;
  const compare = () => guard(async () => {
    toast("Comparing the running closure with the flake's…");
    try {
      const outcome = await api<DiffOutcome>(`/api/deployments/${encodeURIComponent(deployment.id)}/diff`, "POST", { force: true });
      if (outcome.message !== null) toast(outcome.message);
    } catch (error) {
      error_toast(error);
    }
    done();
  });
  const fresh = diff !== null && diff.from === current && diff.to === target;
  return (
    <Section title="What a switch changes" tools={<button disabled={comparing} onClick={() => void compare()}>{fresh ? "Compare again" : "Compare now"}</button>}>
      {fresh ? <DiffView diff={diff} /> : <Empty title="Not compared yet." hint="Compare the running closure with the flake's, or a Build on the host compares them once it ends." />}
    </Section>
  );
}

// A link to the closure browser of the deployment's host.
function closure_link(deployment: Deployment, values: Record<string, number> = {}): string {
  return link(deployment.host_name === null ? ["deployments", deployment.id, "closure"] : ["hosts", deployment.host_name, "closure"], values);
}

// ── Generations ──────────────────────────────────────────────────────────────

function GenerationsTable({ deployment, generations, done }: { deployment: Deployment; generations: Generation[]; done: () => void }) {
  if (generations.length === 0) return <Empty title="No generations read." />;
  const roll_back = (generation: Generation) => confirm_dialog({
    title: `Roll back to generation ${generation.generation}`,
    message: `Activate generation ${generation.generation} and boot it from now on? The rollback is kept in the job history.`,
    confirm_label: "Roll back",
    danger: true,
    run: async () => {
      await run_action(`/api/deployments/${encodeURIComponent(deployment.id)}/rollback`, { body: { generation: generation.generation }, done });
    },
  });
  return (
    <DataTable<Generation> caption="Generations" rows={generations} row_key={(generation) => generation.generation} columns={[
      { label: "Generation", class: "number", cell: (generation) => String(generation.generation) },
      { label: "Created", cell: (generation) => (generation.created_epoch ? <Age epoch={generation.created_epoch} /> : "—") },
      { label: "Version", cell: (generation) => generation.version ?? "—" },
      { label: "State", cell: (generation) => (
        <Chips>
          {generation.current && <Badge tone="good">running</Badge>}
          {generation.booted && <Badge tone="info">booted</Badge>}
          {generation.profile && <Badge>default</Badge>}
        </Chips>
      ) },
      { label: "Actions", class: "actions-cell", cell: (generation) => (
        <span className="row-actions">
          <a className="button" href={closure_link(deployment, { generation: generation.generation })}>Closure</a>
          {!(generation.current && generation.profile) && <button className="danger" aria-label={`Roll back to generation ${generation.generation}`} onClick={() => roll_back(generation)}>Roll back</button>}
        </span>
      ) },
    ]} />
  );
}

// ── Evaluations ──────────────────────────────────────────────────────────────

const evaluation_tones = { running: "info", succeeded: "good", failed: "bad" } as const;

// A store path as its hash's first characters and its name, such as "bbbbbbbb…-nixos-system-host-26.11".
export function short_store_path(path: string | null): string {
  if (path === null) return "—";
  const name = path.replace(/^\/nix\/store\//, "");
  const dash = name.indexOf("-");
  return dash < 0 ? name : `${name.slice(0, 8)}…${name.slice(dash)}`;
}

// The revision the deployment targets and its evaluations of each revision, latest first.
export function EvaluationsSection({ evaluations }: { evaluations: DeploymentEvaluations }) {
  const target = evaluations.target;
  const current = evaluations.operation_hash;
  const how = evaluations.mode === "revision"
    ? "Evaluated once per revision, as soon as the revision is recorded; a failed one is retried a few times, backing off."
    : "Its revisions are found only by evaluating, so it evaluates every eval_interval.";
  return (
    <Stack>
      <p className="muted">
        {target === null ? "No target revision recorded yet. " : <>Target revision <code title={target.commit}>{revision_label(target.commit)}</code>. </>}
        {how}
      </p>
      {evaluations.evaluations.length === 0 ? <Empty title="No evaluations per revision yet." /> : (
        <DataTable<RevisionEvaluationView> caption="Evaluations" rows={evaluations.evaluations} row_key={(row) => String(row.id)} columns={[
          { label: "Revision", cell: (row) => <>
            <code title={row.commit}>{revision_label(row.commit)}</code>
            {target !== null && row.revision_id === target.id && row.operation_hash === current && <> <Badge tone="info" title="The revision this deployment should run">Target</Badge></>}
          </>, text: (row) => row.commit },
          { label: "State", cell: (row) => <>
            <Badge tone={evaluation_tones[row.state]} title={row.error ?? undefined}>{row.state}</Badge>
            {row.attempts > 0 && row.state === "failed" && <span className="muted"> {row.attempts === 1 ? "1 attempt" : `${row.attempts} attempts`}</span>}
            {row.operation_hash !== current && <span className="muted" title="Evaluated with settings that have changed since"> earlier settings</span>}
          </>, text: (row) => row.state },
          { label: "System", cell: (row) => (row.out_path === null ? <span className="muted">—</span> : <code title={row.out_path}>{short_store_path(row.out_path)}</code>),
            text: (row) => row.out_path ?? "" },
          { label: "Age", cell: (row) => <Age epoch={row.finished_epoch ?? row.started_epoch} />, sort: (row) => row.finished_epoch ?? row.started_epoch },
          { label: "Job", cell: (row) => (row.job_id === null ? <span className="muted">—</span> : <a href={link(["jobs", String(row.job_id)])}>#{row.job_id}</a>),
            sort: (row) => row.job_id ?? 0 },
        ]} />
      )}
    </Stack>
  );
}

const build_tones: Record<SystemBuild["state"], "good" | "bad" | "info"> = { succeeded: "good", failed: "bad", running: "info" };

const entry_tones: Record<CacheEntry["state"], "good" | "bad" | "info" | "warn"> = { present: "good", absent: "warn", pushing: "info", failed: "bad", unknown: "warn" };

// The target revision's system: where it is built, which caches hold it, what X-Nix does about it next, where the host
// stands against it, and the switches of the host.
export function TargetSection({ target, deployments = null, deployment_id = null, done = () => {} }: {
  target: DeploymentTarget; deployments?: HostDeploymentView[] | null; deployment_id?: string | null; done?: () => void;
}) {
  const evaluation = target.evaluation;
  const out_path = evaluation?.state === "succeeded" ? evaluation.out_path : null;
  const note = target.absence.note === "" ? "" : `${target.absence.note.charAt(0).toLowerCase()}${target.absence.note.slice(1)}`;
  return (
    <Stack>
      <p className="muted">
        {target.revision !== null && <>Revision <code title={target.revision.commit}>{revision_label(target.revision.commit)}</code></>}
        {out_path !== null ? <> builds <code title={out_path}>{short_store_path(out_path)}</code>{note !== "" && `: ${note}`}.</> : <>{note !== "" && `: ${note}`}.</>}
      </p>
      {target.host !== undefined && <HostLine host={target.host} />}
      {target.host?.attempts != null && <AttemptsLine attempts={target.host.attempts} deployment_id={deployment_id} done={done} />}
      {out_path !== null && (target.builds.length === 0 ? <Empty title="Not built on any host yet." /> : (
        <DataTable<SystemBuild> caption="Builds" rows={target.builds} row_key={(row) => row.builder_host} columns={[
          { label: "Host", cell: (row) => <>{row.builder_host}{target.build_hosts.includes(row.builder_host) && <span className="muted"> builds here</span>}</>, text: (row) => row.builder_host },
          { label: "State", cell: (row) => <>
            <Badge tone={build_tones[row.state]} title={row.error ?? undefined}>{row.state}</Badge>
            {row.attempts > 0 && row.state === "failed" && <span className="muted"> {row.attempts === 1 ? "1 attempt" : `${row.attempts} attempts`}</span>}
          </>, text: (row) => row.state },
          { label: "Age", cell: (row) => <Age epoch={row.finished_epoch ?? row.started_epoch} />, sort: (row) => row.finished_epoch ?? row.started_epoch },
          { label: "Job", cell: (row) => (row.job_id === null ? <span className="muted">—</span> : <a href={link(["jobs", String(row.job_id)])}>#{row.job_id}</a>), sort: (row) => row.job_id ?? 0 },
        ]} />
      ))}
      {out_path !== null && target.caches.length > 0 && (
        <DataTable<DeploymentTarget["caches"][number]> caption="Caches" rows={target.caches} row_key={(row) => row.cache_id} columns={[
          { label: "Cache", cell: (row) => <a href={link(["cache", row.cache_id])}>{row.name}</a>, text: (row) => row.name },
          { label: "Entry", cell: (row) => (row.entry === null ? <span className="muted">not checked</span>
            : <Badge tone={entry_tones[row.entry.state]} title={row.entry.error ?? undefined}>{row.entry.state}</Badge>), text: (row) => row.entry?.state ?? "" },
          { label: "Checked", cell: (row) => (row.entry === null ? <span className="muted">—</span> : <Age epoch={row.entry.checked_epoch} />), sort: (row) => row.entry?.checked_epoch ?? 0 },
          { label: "Job", cell: (row) => (row.entry?.job_id == null ? <span className="muted">—</span> : <a href={link(["jobs", String(row.entry.job_id)])}>#{row.entry.job_id}</a>),
            sort: (row) => row.entry?.job_id ?? 0 },
        ]} />
      )}
      {deployments !== null && deployments.length > 0 && <HostDeploymentsTable rows={deployments} />}
    </Stack>
  );
}

// Where the host stands against the target revision, and what its automatic switch does about it.
function HostLine({ host }: { host: HostPlaceView }) {
  const at = host.at === null ? null : <code title={host.at.commit}>{revision_label(host.at.commit)}</code>;
  const place = host.relation === "target" ? <>The host runs this revision's system.</>
    : host.relation === "behind" ? <>The host is {at === null ? "behind the target" : <>at revision {at}, behind the target</>}.</>
      : host.relation === "ahead" ? <>The host is at revision {at}, ahead of the target, which counts as in sync; it is never switched back.</>
        : host.relation === "unknown" ? <>The host runs a system no revision of the flake names{at !== null && <> ({at} is not on the branch)</>}.</>
          : <>Where the host stands is not known yet.</>;
  const absence = host.switch;
  const what = absence.state === "switching" ? <>Switching now{absence.job_id !== null && <>, <a href={link(["jobs", String(absence.job_id)])}>job #{absence.job_id}</a></>}.</>
    : absence.state === "due" ? <>Its automatic switch starts now.</>
      : absence.state === "held" ? <>Its automatic switch {absence.note.startsWith("waits") ? absence.note : <>is held: {absence.note}</>}.</>
        : !host.auto_switch && host.relation !== "target" && host.relation !== "ahead" ? <>It switches only when asked.</> : null;
  return <p>{place}{what !== null && <> {what}</>}</p>;
}

const attempt_endings: Partial<Record<HostDeploymentView["state"], string>> = { failed: "failed", rolled_back: "rolled back", confirmed: "was switched away from by hand" };

// Forgets the automatic switch's attempts at the target's system, lifting its lock.
export async function clear_attempts(deployment_id: string, done: () => void): Promise<void> {
  await run_action(`/api/deployments/${encodeURIComponent(deployment_id)}/switch-attempts/clear`, { body: {}, done, tell: good_toast });
}

// The automatic switch's attempts at the target's system, and once they locked it, the button that clears them.
function AttemptsLine({ attempts, deployment_id, done }: { attempts: SwitchAttemptsView; deployment_id: string | null; done: () => void }) {
  const [clearing, guard] = useBusy();
  const job = attempts.last_job_id === null ? <>the last</> : <>the last, <a href={link(["jobs", String(attempts.last_job_id)])}>job #{attempts.last_job_id}</a>,</>;
  return (
    <div className="toolbar">
      <p>
        <Badge tone={attempts.locked ? "bad" : "warn"}>{attempts.locked ? "Locked" : "Retrying"}</Badge>{" "}
        {attempts.count} of {attempts.limit} automatic attempts at this system; {job} {attempt_endings[attempts.last_state] ?? attempts.last_state}
        {attempts.last_reason !== null && <>: {attempts.last_reason}</>}.
        {attempts.locked ? <> No automatic switch to it until it is cleared, the host is switched by hand, or a revision gives another system.</>
          : attempts.retry_epoch !== null && <> Tried again {until(attempts.retry_epoch)}.</>}
      </p>
      {attempts.locked && deployment_id !== null && (
        <button type="button" title="Forget the attempts, so X-Nix switches the host to this system automatically again" disabled={clearing} onClick={() => void guard(() => clear_attempts(deployment_id, done))}>Clear</button>
      )}
    </div>
  );
}

const deployment_tones: Record<HostDeploymentView["state"], "good" | "bad" | "info" | "warn"> = {
  waiting: "warn", switching: "info", activated: "info", confirmed: "good", rolled_back: "bad", failed: "bad",
};

// The switches of the host, the latest first: the one held, those running and those that ended.
function HostDeploymentsTable({ rows }: { rows: HostDeploymentView[] }) {
  return (
    <DataTable<HostDeploymentView> caption="Deployments" rows={rows} row_key={(row) => String(row.id)} columns={[
      { label: "Revision", cell: (row) => (row.commit === null ? <span className="muted">—</span> : <code title={row.commit}>{revision_label(row.commit)}</code>), text: (row) => row.commit ?? "" },
      { label: "State", cell: (row) => <Badge tone={deployment_tones[row.state]} title={row.reason ?? undefined}>{row.state.replace("_", " ")}</Badge>, text: (row) => row.state },
      { label: "Started by", cell: (row) => <>{row.trigger}{row.kind !== "switch" && <span className="muted"> {row.kind}</span>}</>, text: (row) => row.trigger },
      { label: "Age", cell: (row) => <Age epoch={row.finished_epoch ?? row.started_epoch} />, sort: (row) => row.finished_epoch ?? row.started_epoch },
      { label: "Job", cell: (row) => (row.job_id === null ? <span className="muted">—</span> : <a href={link(["jobs", String(row.job_id)])}>#{row.job_id}</a>), sort: (row) => row.job_id ?? 0 },
      { label: "Why", cell: (row) => (row.reason === null ? <span className="muted">—</span> : <span>{row.reason}</span>), text: (row) => row.reason ?? "" },
    ]} />
  );
}
