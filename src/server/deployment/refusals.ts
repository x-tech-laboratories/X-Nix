// Why the deployment will not do something now: an action, a pin, a switch to a revision nothing independent agrees on,
// an automatic switch to old inputs or through an agent that is away, or activating a system a build named.

import { format_age, format_duration } from "@x-tech-laboratories/x-app/durations";

import type { DeploymentSettings } from "../config.ts";
import type { FlakeReading } from "../flake.ts";
import { is_store_path } from "../nixos/closure.ts";
import { is_pin, local_path, pinned_flake, short_revision } from "../nixos/flake.ts";
import type { ActionId } from "../../shared/action_ids.ts";
import type { Evaluation } from "../../shared/api_types.ts";
import { clip } from "../../shared/text.ts";
import type { DeploymentCore } from "./core.ts";
import { is_switch_kind } from "./jobs.ts";

// Why an action cannot run now, or null when it can.
export function action_refusal(d: DeploymentCore, action: ActionId): string | null {
  if (is_switch_kind(action) && d.build_step() !== null && d.settings.cache_url === null) {
    return `direct_on builds on ${d.host_name(d.agent_for("build"))}, which needs a cache_url to bring the system to ${d.host_name(d.agent_for("switch"))}`;
  }
  const running = d.running_job();
  const waiting = d.evaluation().switch_wait;
  // An action takes the place of a switch still building first, whose build is the running job until it ends.
  const replaceable = waiting !== undefined && running !== null && (running.id === waiting.job_id || running.id === waiting.step_job_id);
  if (running !== null && !(action !== "reboot" && replaceable)) return "A job is already running for this deployment";
  if (is_switch_kind(action) && d.build_step() !== null && d.evaluation().target === null) {
    return `The flake has not been evaluated yet, and a system built on ${d.host_name(d.agent_for("build"))} is only activated once it matches the evaluation`;
  }
  if (is_switch_kind(action)) return d.host?.collection_refusal() ?? revision_refusal(d);
  return null;
}

// Why the evaluation's revision disagrees with what the deployment's pin or the flake's own host says, or null when nothing independent disagrees.
export function revision_refusal(d: DeploymentCore, evaluation: Evaluation = d.evaluation()): string | null {
  const revision = evaluation.flake_revision;
  if (revision === null) return null;
  const pin = d.pin();
  if (pin !== null) {
    if (!/^[0-9a-f]{40}$/.test(pin) || revision === pin) return null;
    return `The evaluation reports revision ${short_revision(revision)}, but the deployment is pinned at ${short_revision(pin)}`;
  }
  if (d.settings.flake_id === null || local_path(d.settings.flake) !== null) return null;
  const reading = d.store.reading<FlakeReading>(d.settings.flake_id);
  // Only a reading by another host than the evaluating one is independent of it.
  if (reading === null || reading.host === undefined || reading.revision === null || evaluation.evaluated_on === undefined) return null;
  if (d.same_host(reading.host, evaluation.evaluated_on)) return null;
  const reader = d.host_name(reading.host);
  const evaluator = d.host_name(evaluation.evaluated_on);
  if (reading.revision !== revision) {
    return `${evaluator} evaluated revision ${short_revision(revision)}, but ${reader} reads the flake at ${short_revision(reading.revision)}`;
  }
  const stamp = evaluation.flake_last_modified_epoch;
  if (reading.last_modified_epoch !== null && stamp !== null && reading.last_modified_epoch !== stamp) {
    return `${evaluator} reports revision ${short_revision(revision)} last changed at ${stamp}, but ${reader} reads ${reading.last_modified_epoch}`;
  }
  return null;
}

// Evaluates again and has the flake read again, once for each disagreement, recording it as an event.
export function ask_about_revision(d: DeploymentCore, mismatch: string): void {
  if (d.revision_mismatch_asked === mismatch) return;
  d.revision_mismatch_asked = mismatch;
  d.store.add_event(d.id, d.now(), "warning", `Not switching: ${mismatch}; evaluating again`);
  d.request_evaluation();
  if (d.settings.flake_id !== null) d.read_flake(d.settings.flake_id);
}

// Why this pin cannot be set, or null when it can.
export function pin_refusal(settings: DeploymentSettings, pin: string | null): string | null {
  if (pin === null) return null;
  if (!is_pin(pin)) return "A pin must be a full commit hash or a tag name";
  if (pinned_flake(settings.flake, pin) === null) return `Cannot pin ${settings.flake}: only a git or forge flake can be pinned`;
  return null;
}

// Why the locked inputs are too old to switch to by itself, or null when auto_switch_max_input_age allows them or their age is unknown.
export function stale_inputs(settings: DeploymentSettings, evaluation: Evaluation, now: number): string | null {
  const limit = settings.auto_switch_max_input_age;
  const oldest = evaluation.inputs_last_modified_epoch;
  if (limit === null || oldest === null || now - oldest <= limit) return null;
  return `the oldest locked input ${evaluation.oldest_input ?? "?"} changed ${format_age(now - oldest)}, longer ago than the ${format_duration(limit)} auto_switch_max_input_age allows`;
}

// Why an agent the automatic switch needs is away and cannot be woken, or null when every one is connected or can be woken.
export function absent_agent(d: DeploymentCore): string | null {
  const needed = d.build_step() === null ? [d.agent_for("switch")] : [d.agent_for("build"), d.agent_for("switch")];
  const absent = needed.find((host) => !d.agents.connected(host) && !d.agents.can_wake(host));
  return absent === undefined ? null : `agent '${d.host_name(absent)}' is not connected`;
}

// Why a system another host built may not be activated, or null when it is the system the deployment evaluated.
export function built_refusal(built: string, target: string | null): string | null {
  if (!is_store_path(built)) return `The build named ${JSON.stringify(clip(built, 200))} as the system it built, which is not a store path`;
  if (target === null) return `The build made ${built}, but there is no evaluation to check it against`;
  if (built !== target) return `The build made ${built}, but the flake evaluates to ${target}; only the evaluated system is activated`;
  return null;
}
