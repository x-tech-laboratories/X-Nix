// The automatic switch's attempts at one system (D.1.17), which replace running it once per system. An automatic switch
// to the target's system that failed or rolled back, magic rollback included, is an attempt; so is one that succeeded
// when the host has since been switched away from that system by hand, as the switch absence only counts while the host
// does not run it. A switch a newer revision superseded is none. X-Nix tries again after retry_interval, doubling after
// each attempt as builds do (store_paths.ts), counted from the later of the attempt's end and when the absence found the
// host off the system again (its waiting row). After the third attempt the switch latches: no automatic switch to that
// system until its target changes to another system, a person or a fleet run switches the host, or someone clears the
// attempts on the page.
//
// The attempts are read from host_deployments: the automatic rows to the system after a starting row. That start moves
// to the last row when the target's system changes or someone clears the attempts (Evaluation.switch_attempts_from),
// and past any switch a person or a fleet run started.

import { retry_at, store_path_attempts } from "../store_paths.ts";
import type { HostDeployment } from "../store.ts";
import type { Evaluation, SwitchAttemptsView } from "../../shared/api_types.ts";
import type { DeploymentCore } from "./core.ts";

// How many automatic switches to one system are made before the switch latches.
export const switch_attempts_limit = store_path_attempts;

export interface SwitchAttempts {
  // The attempts counted, the latest first.
  rows: HostDeployment[];
  latched: boolean;
  // When the next attempt is due, while some were made and the switch is not latched.
  retry_epoch: number | null;
}

// Notes the target's system the attempts are counted for, as each cycle does before it judges the switch: a target whose
// system changed counts from the rows kept until now, before any switch to it starts.
export function note_attempts_target(d: DeploymentCore, evaluation: Evaluation, out_path: string): void {
  const kept = evaluation.switch_attempts_from;
  // Kept from before the attempts were counted, every row counts.
  if (kept === undefined) evaluation.switch_attempts_from = { out_path, after_id: 0 };
  else if (kept.out_path !== out_path) evaluation.switch_attempts_from = { out_path, after_id: d.store.last_host_deployment_id(d.id) };
}

// The automatic switch's attempts at `out_path`.
export function switch_attempts(d: DeploymentCore, evaluation: Evaluation, out_path: string): SwitchAttempts {
  const kept = evaluation.switch_attempts_from;
  const from = kept === undefined ? 0 : kept.out_path === out_path ? kept.after_id : d.store.last_host_deployment_id(d.id);
  const rows = d.store.automatic_switch_attempts(d.id, out_path, Math.max(from, d.store.last_asked_switch_id(d.id)));
  const last = rows[0];
  if (last === undefined) return { rows, latched: false, retry_epoch: null };
  const waiting = d.store.waiting_host_deployment(d.id);
  const since = Math.max(last.finished_epoch ?? last.started_epoch, waiting?.out_path === out_path ? waiting.started_epoch : 0);
  const retry_epoch = retry_at(rows.length, since, d.settings.retry_interval);
  return { rows, latched: retry_epoch === null, retry_epoch };
}

// Starts the count at `out_path` afresh, as Clear on the page does.
export function clear_switch_attempts(d: DeploymentCore, evaluation: Evaluation, out_path: string): void {
  evaluation.switch_attempts_from = { out_path, after_id: d.store.last_host_deployment_id(d.id) };
}

// How an attempt ended, in words: an automatic switch that succeeded counts only once the host left its system.
export function attempt_ending(row: HostDeployment): string {
  return row.state === "rolled_back" ? "rolled back" : row.state === "failed" ? "failed" : "was switched away from by hand";
}

export function attempts_view(attempts: SwitchAttempts): SwitchAttemptsView | null {
  const last = attempts.rows[0];
  if (last === undefined) return null;
  return {
    count: attempts.rows.length, limit: switch_attempts_limit, latched: attempts.latched, last_job_id: last.job_id, last_state: last.state,
    last_reason: last.state === "confirmed" ? null : last.reason, retry_epoch: attempts.retry_epoch,
  };
}
