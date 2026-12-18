// A Build that waits for its host, kept in the evaluation's held_build. While another system builds on the build host
// (see build_gate.ts), a Build is kept as a job with no run and its id held; each cycle polls it, and once the host is
// free it starts the run, building what the deployment builds by then, and clears held_build. Stopping it before then
// fails the job and clears held_build (Deployment.stop_before_start).

import { new_run_id, start_run, track_wake, fail_unstarted } from "../runs.ts";
import type { Job } from "../store.ts";
import { with_marker_token } from "../../shared/operations.ts";
import { build_host_gate, deployment_waiter } from "./build_gate.ts";
import type { DeploymentCore } from "./core.ts";
import { deployment_build_operation, launched_revision, note_build_started } from "./jobs.ts";

// Keeps a Build as a job without a run while another system builds on its host, answering null when it can start now.
export function hold_build(d: DeploymentCore, trigger: string): { job_id: number; blocker: string } | null {
  const agent = d.agent_for("build");
  const host = d.host_name(agent);
  const blocker = build_host_gate.blocker(d.store, host, d.agents.own_host, deployment_waiter(d, d.settings.job_poll));
  if (blocker === null) return null;
  const job_id = d.store.create_job({
    deployment_id: d.id, kind: "build", command: JSON.stringify(deployment_build_operation(d)), agent, run_id: null, trigger, started_epoch: d.now(),
    revision_id: launched_revision(d, "build"),
  });
  d.store.set_progress(job_id, `Waiting to build on ${host}: ${blocker}`);
  const evaluation = d.evaluation();
  evaluation.held_build = job_id;
  d.store.save_evaluation(d.id, evaluation);
  return { job_id, blocker };
}

// Starts a held Build's run once nothing else builds on its host, building what the deployment builds by then.
export async function advance_held_build(d: DeploymentCore, job: Job): Promise<void> {
  const host = d.host_name(job.agent);
  const blocker = build_host_gate.blocker(d.store, host, d.agents.own_host, deployment_waiter(d, d.settings.job_poll));
  if (blocker !== null) return d.store.set_progress(job.id, `Waiting to build on ${host}: ${blocker}`);
  const operation = with_marker_token(deployment_build_operation(d));
  const run_id = new_run_id(d.id, "build", d.now());
  let waking: Promise<void> | null;
  try {
    ({ waking } = await build_host_gate.hold(host, () => start_run(d.agents, job.agent, run_id, operation)));
  } catch (error) {
    release_held_build(d);
    fail_unstarted(d.store, d.now, d.id, job.id, "build", (error as Error).message);
    return;
  }
  release_held_build(d);
  d.store.set_command(job.id, JSON.stringify(operation));
  // It builds what the deployment last evaluated by now, so it works on that revision.
  d.store.set_job_revision(job.id, launched_revision(d, "build"));
  d.store.set_run_id(job.id, run_id);
  note_build_started(d, job.id, job.agent);
  d.store.set_progress(job.id, `Building on ${host}`);
  d.store.add_event(d.id, d.now(), "info", `${job.trigger === "schedule" ? "Scheduled build" : "Build"} started`);
  if (waking !== null) {
    track_wake(d.store, job.id, host, waking, d.now, (error) => d.store.add_event(d.id, d.now(), "error", `Could not start the build: ${error}`));
  }
}

export function release_held_build(d: DeploymentCore): void {
  const evaluation = d.evaluation();
  delete evaluation.held_build;
  d.store.save_evaluation(d.id, evaluation);
}
