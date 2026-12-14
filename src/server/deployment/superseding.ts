// Superseding a deployment's jobs: every cycle applies the rule set of supersede.ts to the deployment's own running
// jobs, against its target revision. Its evaluation of an older revision is stopped at once and the target evaluated
// instead; a switch still waiting on its build or push, or whose own run is still in its build phase, started
// automatically or by a fleet run, is ended once the target's evaluation names another system; a Build is stopped once none of the systems it makes is still any
// deployment's target. Nothing is stopped with cancel_superseded off or while the deployment is pinned. A stopped Build
// is not started again here: the target's own build absence builds what is missing (absences.ts).

import { short_revision } from "../nixos/flake.ts";
import type { FlakeRevision, Job } from "../store.ts";
import {
  build_verdict, end_superseded, evaluation_verdict, settle_verdict, stop_building_switch, stop_superseded, superseded_reason, switch_verdict, type Settling,
  type Superseding,
} from "../supersede.ts";
import { is_switch_kind } from "./jobs.ts";
import type { DeploymentCore } from "./core.ts";
import { save_wait } from "./switch_wait.ts";
import { revision_driven, target_revision } from "./targets.ts";

export async function supersede_jobs(d: DeploymentCore): Promise<void> {
  const flake_id = d.settings.flake_id;
  if (!d.settings.cancel_superseded || d.pin() !== null || flake_id === null || !revision_driven(d)) return;
  const target = target_revision(d);
  if (target === null) return;
  const siblings = d.siblings();
  const s: Superseding = { store: d.store, flake_id, target, deployments: siblings.includes(d) ? siblings : [d, ...siblings] };
  const settling: Settling = { store: d.store, flake_id, max_delay: d.settings.max_supersede_delay, now: d.now(), noted: d.superseding_noted };

  const evaluating = d.store.running_job(d.id, ["eval"]);
  if (evaluating !== null && await settle_verdict(settling, evaluating, evaluation_verdict(s, evaluating), (by) => stop_superseded(d.store, d.agents, evaluating, by, d.now))) {
    d.store.forget_running_evaluation(evaluating.id);
    d.request_evaluation();
  }

  const waiting = d.evaluation().switch_wait;
  const switching = waiting === undefined ? null : d.store.job(waiting.job_id);
  if (switching?.state === "running") await settle_verdict(settling, switching, switch_verdict(s, d, switching), async (by) => end_wait(d, switching, by));
  // A switch whose own run is still in its build phase is stopped through its agent, which refuses once it has begun.
  const running = d.running_job();
  if (running !== null && is_switch_kind(running.kind) && running.id !== waiting?.job_id) {
    await settle_verdict(settling, running, switch_verdict(s, d, running), (by) => stop_building_switch(d.store, d.agents, running, by, d.now));
  }

  for (const job of d.store.all_running_jobs(d.id)) {
    // A held Build has no run yet to stop; it is judged once it runs.
    if (job.kind !== "build" || d.evaluation().held_build === job.id) continue;
    // A build of a system built once already keeps the earlier build's row, so the system its revision names stands in.
    const noted = d.store.system_builds_of_job(job.id).map((row) => row.out_path);
    const named = job.revision_id === null ? null : d.store.revision_system(job.revision_id, d.id);
    const paths = noted.length > 0 || named === null ? noted : [named];
    await settle_verdict(settling, job, build_verdict(s, job, paths, [d]), (by) => stop_superseded(d.store, d.agents, job, by, d.now));
  }
  const still = new Set(d.store.all_running_jobs(d.id).map((job) => job.id));
  for (const id of d.superseding_noted.keys()) if (!still.has(id)) d.superseding_noted.delete(id);
}

// Ends a switch still waiting on its build or push before its own run started; its build is judged on its own after,
// and runs on while another deployment still targets what it builds.
function end_wait(d: DeploymentCore, job: Job, by: FlakeRevision): boolean {
  save_wait(d, null);
  const reason = `${superseded_reason(by.commit)} before its build finished`;
  end_superseded(d.store, job, by, reason, d.now());
  d.store.add_event(d.id, d.now(), "info", `Switch #${job.id} ended: revision ${short_revision(by.commit)} names another system`);
  return true;
}
