// The fleet runs: the table of them on the Hosts page, and one fleet run followed host by host.

import { StackedBarChart, type Stack as ChartStack } from "@x-tech-laboratories/x-app/web/react/charts";
import { confirm_dialog } from "@x-tech-laboratories/x-app/web/react/dialog";
import { Crumbs, Facts, PageHeading, Section, Stack } from "@x-tech-laboratories/x-app/web/react/layout";
import { Loaded, use_resource } from "@x-tech-laboratories/x-app/web/react/states";
import { DataTable, type TableColumn } from "@x-tech-laboratories/x-app/web/react/table";
import { link } from "@x-tech-laboratories/x-app/web/router";
import { api, type FleetActionId, type FleetHostState, type FleetOutcome, type FleetRun } from "../api.ts";
import { Age } from "@x-tech-laboratories/x-app/web/react/time";
import { FleetHostBadge, FleetRunBadge } from "../ui.tsx";
import { ChartTable, counted } from "./chart_text.tsx";
import { live, run_action, plain_toast } from "./shared.tsx";

export const action_labels: Record<FleetActionId, string> = { build: "Build", switch: "Rebuild and switch", reboot: "Reboot" };

type FleetHost = FleetRun["hosts"][number];

// ── Fleet runs ───────────────────────────────────────────────────────────────

function summary(run: FleetRun): string {
  const counts = new Map<string, number>();
  for (const host of run.hosts) counts.set(host.state, (counts.get(host.state) ?? 0) + 1);
  return [...counts].map(([state, number]) => `${number} ${state}`).join(", ");
}

export function RunsTable({ runs }: { runs: FleetRun[] }) {
  return (
    <DataTable<FleetRun> caption="Fleet runs" rows={runs} row_key={(run) => run.id} columns={[
      { label: "Run", cell: (run) => <a href={link(["fleet", String(run.id)])}>{run.action} #{run.id}</a> },
      { label: "State", cell: (run) => <FleetRunBadge state={run.state} /> },
      { label: "Hosts", cell: summary },
      { label: "Staged", cell: (run) => (run.staged ? `stage ${run.current_stage + 1} of ${run.stages.length}` : "no") },
      { label: "Started", cell: (run) => <Age epoch={run.started_epoch} /> },
    ]} />
  );
}

// ── One fleet run ────────────────────────────────────────────────────────────

export function FleetRunView({ id }: { id: number }) {
  const run = use_resource(() => api<FleetRun>(`/api/fleet/runs/${id}`), [id], live);

  const post = async (action: "stop" | "approve", body?: object) => {
    await run_action<FleetOutcome>(`/api/fleet/runs/${id}/${action}`, { body, done: () => run.reload(true), tell: plain_toast });
  };

  const shown = run.data;
  return (
    <div className="page">
      <Crumbs items={[["Hosts", link(["hosts"])], [`Run ${id}`, null]]} />
      <PageHeading title={`Fleet run ${id}`} actions={shown && shown.state === "running" && <>
        {!shown.stop_requested && shown.gate && !shown.gate.approved && <button className="accent solid" onClick={() => void post("approve")}>Approve next stage</button>}
        {!shown.stop_requested && <button className="danger" onClick={() => void post("stop")}>Stop</button>}
        {shown.hosts.some((host) => host.state === "running") && <button className="danger" onClick={() => confirm_dialog({
          title: `Stop fleet run ${id} and its jobs`,
          message: `Stop fleet run ${id} and the jobs still running in it? A switch stopped while it activates can leave its host part-way between systems.`,
          confirm_label: "Stop jobs",
          danger: true,
          run: () => post("stop", { jobs: true }),
        })}>Stop running jobs</button>}
      </>} />
      <Stack>
        <Loaded resource={run}>
          {(found) => <>
            <Facts rows={[
              ["Action", found.action === "update" ? "Update flake" : action_labels[found.action]],
              ["State", <FleetRunBadge state={found.state} />],
              ["Picked", found.selector],
              ["At once", found.parallel],
              ["Started by", found.started_by ?? "—"],
              ["Started", <Age epoch={found.started_epoch} />],
              ["Finished", <Age epoch={found.finished_epoch} />],
              ["Outcome", found.message ?? summary(found)],
            ]} />
            {found.staged && <StageChart run={found} />}
            <Section title="Hosts"><HostsTable run={found} /></Section>
          </>}
        </Loaded>
      </Stack>
    </div>
  );
}

const host_state_parts: [state: FleetHostState, color: string][] = [
  ["succeeded", "var(--status-success)"],
  ["failed", "var(--status-danger)"],
  ["running", "var(--accent)"],
  ["verifying", "var(--series-2)"],
  ["queued", "var(--border-hover)"],
  ["skipped", "var(--text-tertiary)"],
];

// One bar per stage, its hosts stacked by how far each has got.
function StageChart({ run }: { run: FleetRun }) {
  const stacks: ChartStack[] = run.stages.map((stage, index) => ({
    label: `${index + 1}: ${stage}`,
    parts: host_state_parts.map(([state, color]) => ({ label: state, color, value: run.hosts.filter((host) => host.stage === index && host.state === state).length })),
  }));
  return (
    <>
      <StackedBarChart title="Hosts by stage" stacks={stacks} legend={host_state_parts.map(([state, color]): [string, string] => [state, color])}
        format={(value) => `${Math.round(value)} hosts`} />
      <ChartTable caption="Hosts by stage" head={["Stage", "Hosts"]}
        rows={stacks.map((stack) => [stack.label, counted(stack.parts.map((part) => [part.label, part.value]))])} />
    </>
  );
}

function HostsTable({ run }: { run: FleetRun }) {
  const columns: TableColumn<FleetHost>[] = [
    { label: "Deployment", cell: (host) => <a href={link(["deployments", host.deployment_id])}>{host.name}</a> },
    ...(run.staged ? [{ label: "Stage", cell: (host: FleetHost) => `${host.stage + 1}: ${run.stages[host.stage] ?? ""}` }] : []),
    { label: "State", cell: (host) => <FleetHostBadge state={host.state} /> },
    { label: "Job", cell: (host) => (host.job_id === null ? "" : <a href={link(["jobs", String(host.job_id)])}>#{host.job_id}</a>) },
    { label: "Last word", cell: (host) => <span className="muted small">{host.message ?? ""}</span> },
  ];
  return <DataTable<FleetHost> caption="Hosts" rows={run.hosts} row_key={(host) => host.deployment_id} columns={columns} />;
}
