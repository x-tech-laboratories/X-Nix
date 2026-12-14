// Host deployments (revisions step 4): every switch of a deployment's host that X-Nix runs is kept as a row of
// `host_deployments`, from the moment its job exists until it ends: switching, activated once its marker lines say the
// new system is active, then confirmed, rolled back or failed as its job ended. An automatic switch takes over the
// deployment's waiting row, which the switch absence (switch_absence.ts) keeps while it holds the switch. A switch an
// agent ran by itself in pull mode is added when it reports (pull_reports.ts).

import { switch_verdict } from "../nixos/switch.ts";
import { rolled_back_error, type JobKind } from "../store.ts";
import { command_marker_token } from "../../shared/operations.ts";
import type { DeploymentCore } from "./core.ts";

// The kinds of switch a host deployment records; a dry activation changes nothing on the host.
const recorded_kinds: JobKind[] = ["switch", "boot", "test"];

// Notes that a switch's job was made, to the system the deployment last evaluated, then settles it at once in case it
// has ended already, as one that could not start has.
export function begin_host_deployment(d: DeploymentCore, job_id: number, kind: JobKind, trigger: string, revision_id: number | null): void {
  if (!recorded_kinds.includes(kind)) return;
  const out_path = d.evaluation().target;
  const waiting = trigger === "automatic" ? d.store.waiting_host_deployment(d.id) : null;
  if (waiting !== null && waiting.out_path === out_path) {
    d.store.update_host_deployment(waiting.id, { state: "switching", job_id, kind, reason: null, revision_id: revision_id ?? waiting.revision_id });
  } else {
    d.store.add_host_deployment({
      deployment_id: d.id, revision_id, out_path, kind, trigger, state: "switching", job_id, reason: null, started_epoch: d.now(), available_epoch: null,
      activated_epoch: null, finished_epoch: null,
    });
  }
  settle_host_deployments(d);
}

// Moves each switch the deployment runs on as its job did: activated once its marker lines say so, and once the job
// ended, confirmed when it succeeded, rolled back when its watchdog rolled it back, and failed otherwise.
export function settle_host_deployments(d: DeploymentCore): void {
  for (const row of d.store.running_host_deployments(d.id)) {
    const job = row.job_id === null ? null : d.store.job(row.job_id);
    if (job === null) {
      d.store.update_host_deployment(row.id, { state: "failed", reason: "Its job is gone from the history", finished_epoch: d.now() });
      continue;
    }
    if (job.state === "running") {
      if (row.state === "switching" && switch_verdict(job.output, command_marker_token(job.command)).activated) {
        d.store.update_host_deployment(row.id, { state: "activated", activated_epoch: d.now() });
      }
      continue;
    }
    const finished_epoch = job.finished_epoch ?? d.now();
    if (job.state === "succeeded") {
      d.store.update_host_deployment(row.id, { state: "confirmed", activated_epoch: row.activated_epoch ?? finished_epoch, finished_epoch });
    } else {
      const rolled_back = job.error?.startsWith(rolled_back_error) ?? false;
      d.store.update_host_deployment(row.id, { state: rolled_back ? "rolled_back" : "failed", reason: job.error ?? "The switch failed", finished_epoch });
    }
  }
}
