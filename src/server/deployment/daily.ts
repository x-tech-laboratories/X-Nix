// The deployment's daily jobs: build_at starts a Build once a day. Each kind remembers the slot it last handled in the
// evaluation's scheduled; a schedule seen for the first time starts at its next slot (see reading.ts).

import type { DeploymentSettings, TimeOfDay } from "../config.ts";
import { fleet_frozen } from "../fleet_freeze.ts";
import { latest_slot } from "../schedule.ts";
import type { ScheduledKind } from "../../shared/api_types.ts";
import type { DeploymentCore } from "./core.ts";
import { hold_build } from "./held_build.ts";
import { launch_guarded, operation_for, record_failed_launch } from "./jobs.ts";

export function schedule(settings: DeploymentSettings): [ScheduledKind, TimeOfDay][] {
  const entries: [ScheduledKind, TimeOfDay | null][] = [["build", settings.build_at]];
  return entries.filter((entry): entry is [ScheduledKind, TimeOfDay] => entry[1] !== null);
}

// The first daily job whose latest slot is newer than the one last handled.
export function scheduled_due(d: DeploymentCore): { kind: ScheduledKind; slot: number } | null {
  const handled = d.evaluation().scheduled;
  const now = d.now();
  for (const [kind, at] of schedule(d.settings)) {
    const slot = latest_slot(at, now);
    const last = handled[kind];
    if (last !== undefined && slot > last) return { kind, slot };
  }
  return null;
}

export async function launch_scheduled(d: DeploymentCore, kind: ScheduledKind, slot: number): Promise<void> {
  const frozen = fleet_frozen(d.store);
  if (frozen !== null) {
    const evaluation = d.evaluation();
    evaluation.scheduled = { ...evaluation.scheduled, [kind]: slot };
    d.store.save_evaluation(d.id, evaluation);
    d.store.add_event(d.id, d.now(), "info", `Scheduled ${kind} skipped: ${frozen}`);
    return;
  }
  const held = hold_build(d, "schedule");
  if (held !== null) {
    const evaluation = d.evaluation();
    evaluation.scheduled = { ...evaluation.scheduled, [kind]: slot };
    d.store.save_evaluation(d.id, evaluation);
    d.store.add_event(d.id, d.now(), "info", `Scheduled ${kind} waits: ${held.blocker}`);
    return;
  }
  const operation = operation_for(d, kind);
  const launched = await launch_guarded(d, kind, operation, "schedule", false);
  // A host that never answered started nothing, so a later cycle may try again.
  if (launched.unreachable) {
    d.store.add_event(d.id, d.now(), "warning", `Could not start the scheduled ${kind}: ${launched.error}`);
    return;
  }
  const evaluation = d.evaluation();
  evaluation.scheduled = { ...evaluation.scheduled, [kind]: slot };
  d.store.save_evaluation(d.id, evaluation);
  if (launched.job_id === null) record_failed_launch(d, kind, operation, "schedule", launched.error);
  else d.store.add_event(d.id, d.now(), "info", `Scheduled ${kind} started`);
}
