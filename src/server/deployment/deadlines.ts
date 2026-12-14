// When a deployment next has something to do that no event announces: a hold that ends at a known time. Each cycle the
// poller sets the deployment's idle timer to the earliest of these, or to its `interval` (the probe's slow resync, which
// finds a running system changed by hand) when that is sooner, so a chain held only by time moves on when the time
// comes rather than at the next probe:
//
//   - the waiting automatic switch's auto_switch_after runs out, counted from when its system became available;
//   - the next maintenance window opens, while the waiting switch is held outside them;
//   - the waiting switch tries its system again after an automatic switch to it failed or was undone, retry_interval
//     doubled after each attempt, until it latches (switch_retries.ts);
//   - an earlier fleet stage's soak at the waiting switch's revision runs out (auto_switch_staged); what else an
//     earlier stage changes (its switch, its failure) is an event (events.ts);
//   - a failed evaluation of the target revision is tried again;
//   - a failed build of the target's system on the deployment's build host is tried again;
//   - the next slot of a daily job (build_at) comes round.

import { latest_slot } from "../schedule.ts";
import { retry_at } from "../store_paths.ts";
import { in_window, next_opening_epoch } from "../windows.ts";
import { target_system } from "./absences.ts";
import type { DeploymentCore } from "./core.ts";
import { schedule } from "./daily.ts";
import { switch_attempts } from "./switch_retries.ts";
import { evaluation_attempts, revision_driven, target_evaluation } from "./targets.ts";

// The earliest moment after now at which a hold on the deployment ends, or null when none is known.
export function next_deadline(d: DeploymentCore): number | null {
  const now = d.now();
  const deadlines: number[] = [];
  const waiting = d.settings.auto_switch ? d.store.waiting_host_deployment(d.id) : null;
  if (waiting !== null && waiting.available_epoch !== null) deadlines.push(waiting.available_epoch + d.settings.auto_switch_after);
  if (waiting !== null && !in_window(d.settings.auto_switch_windows, now, d.settings.time_zone)) {
    const opening = next_opening_epoch(d.settings.auto_switch_windows, now, d.settings.time_zone);
    if (opening !== null) deadlines.push(opening);
  }
  const retry = waiting?.out_path == null ? null : switch_attempts(d, d.evaluation(), waiting.out_path).retry_epoch;
  if (retry != null) deadlines.push(retry);
  const soaked = waiting === null ? null : d.auto_switch_hold(d.evaluation().flake_revision ?? null)?.until_epoch;
  if (soaked != null) deadlines.push(soaked);
  if (revision_driven(d)) {
    const row = target_evaluation(d);
    if (row?.state === "failed" && row.attempts < evaluation_attempts) {
      deadlines.push((row.finished_epoch ?? row.started_epoch) + d.settings.retry_interval * 2 ** Math.max(0, row.attempts - 1));
    }
    const system = target_system(d);
    const failed = system === null ? null : d.store.system_build(system.out_path, d.host_name(d.agent_for("build")));
    if (failed?.state === "failed") {
      const at = retry_at(failed.attempts, failed.finished_epoch ?? failed.started_epoch, d.settings.retry_interval);
      if (at !== null) deadlines.push(at);
    }
  }
  for (const [, at] of schedule(d.settings)) deadlines.push(latest_slot(at, now + 86_400));
  const coming = deadlines.filter((at) => at > now);
  return coming.length === 0 ? null : Math.min(...coming);
}
