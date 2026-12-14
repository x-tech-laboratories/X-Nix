// The automatic switch. With auto_switch, a cycle that judges drift lasting auto_switch_after arms auto_switch_due for
// its target, unless the revision is disputed, the running system was not built from this flake, the inputs are too
// old, the fleet is frozen (fleet_freeze.ts), it is outside its maintenance windows, an earlier fleet stage holds it or an agent it needs is away; the next
// cycle starts the switch, once per target (auto_switch_target), building elsewhere first as any switch does. A switch
// that started inside a window runs on if the window closes while it builds.

import { format_age, format_duration } from "@x-tech-laboratories/x-app/durations";

import type { ProbeFields } from "../nixos/probe.ts";
import type { Evaluation, Message } from "../../shared/api_types.ts";
import { fleet_frozen } from "../fleet_freeze.ts";
import { window_wait } from "../windows.ts";
import type { DeploymentCore } from "./core.ts";
import { launch, operation_for, record_failed_launch } from "./jobs.ts";
import { absent_agent, ask_about_revision, revision_refusal, stale_inputs } from "./refusals.ts";
import { known_target, known_target_note, known_target_operation, wait_for_dependencies } from "./switch_wait.ts";

// Decides whether this drift switches on the next cycle, answering with messages that explain a hold.
export function consider_auto_switch(d: DeploymentCore, fields: ProbeFields, evaluation: Evaluation, target: string, now: number): Message[] {
  if (!d.settings.auto_switch || evaluation.eval_error !== null || evaluation.auto_switch_target === target) return [];
  // The evaluation is saved after this, so the revision is judged from the one being assembled.
  const mismatch = revision_refusal(d, evaluation);
  if (mismatch !== null) {
    ask_about_revision(d, mismatch);
    return [{ level: "warning", text: `Not switching automatically: ${mismatch}; evaluating again` }];
  }
  // A system the flake was never seen to build came from elsewhere, such as an unpushed checkout, and switching would undo it.
  if (evaluation.flake_system?.system !== fields.current) {
    return [{ level: "info", text: "Not switching automatically: the running system was not built from this flake as far as X-Nix knows, so it may come from elsewhere, such as an unpushed checkout; switch once by hand to resume" }];
  }
  const stale = stale_inputs(d.settings, evaluation, now);
  if (stale !== null) return [{ level: "warning", text: `Not switching automatically: ${stale}` }];
  const waited = now - (evaluation.drift_since_epoch ?? now);
  if (waited < d.settings.auto_switch_after) {
    return [{ level: "info", text: `Switching automatically once the drift has lasted ${format_duration(d.settings.auto_switch_after)}` }];
  }
  const frozen = fleet_frozen(d.store);
  if (frozen !== null) return [{ level: "warning", text: `Not switching automatically: ${frozen}` }];
  const outside = window_wait(d.settings.auto_switch_windows, now, d.settings.time_zone);
  if (outside !== null) return [{ level: "info", text: `Waiting to switch automatically: ${outside}` }];
  const hold = d.auto_switch_hold(evaluation.flake_revision);
  if (hold !== null) {
    const text = `Not switching automatically: ${hold.text}`;
    if (evaluation.auto_switch_held !== target) d.store.add_event(d.id, now, hold.level, text);
    evaluation.auto_switch_held = target;
    return [{ level: hold.level, text }];
  }
  const absent = absent_agent(d);
  if (absent !== null) return [{ level: "info", text: `Waiting to switch automatically: ${absent}` }];
  d.auto_switch_due = target;
  return [{ level: "warning", text: `Drift has lasted ${format_age(waited)}; switching automatically` }];
}

export async function launch_auto_switch(d: DeploymentCore, target: string): Promise<void> {
  d.auto_switch_due = null;
  // An agent that went away since the cycle that found the switch due starts nothing, and a later cycle tries again.
  if (absent_agent(d) !== null) return;
  // A collection on the host holds the switch off, and a later cycle finds it due again.
  if (d.host?.collection_refusal() != null) return;
  const mismatch = revision_refusal(d);
  if (mismatch !== null) return ask_about_revision(d, mismatch);
  // A freeze or a window that closed since the cycle that found the switch due holds it, and the next cycle says why.
  if (fleet_frozen(d.store) !== null) return;
  // A window that closed since the cycle that found the switch due holds it, and the next cycle says why.
  if (window_wait(d.settings.auto_switch_windows, d.now(), d.settings.time_zone) !== null) return;
  // A hold that began since the cycle that found the switch due is noted by the next one.
  if (d.auto_switch_hold(d.evaluation().flake_revision) !== null) return;
  return d.holding_host(() => start_auto_switch(d, target));
}

// Starts the switch, naming the job that first evaluated to its target as its parent.
async function start_auto_switch(d: DeploymentCore, target: string): Promise<void> {
  let operation = operation_for(d, "switch");
  const parent = d.evaluation().target_found_by ?? null;
  // Built elsewhere, the switch builds there first, as any switch does.
  const waiting = await wait_for_dependencies(d, "switch", operation, "automatic", null, parent);
  if (waiting !== null) {
    const evaluation = d.evaluation();
    evaluation.auto_switch_target = target;
    d.store.save_evaluation(d.id, evaluation);
    return;
  }
  const known = await known_target(d);
  if (known !== null) operation = known_target_operation(d, "switch", known);
  const launched = await launch(d, "switch", operation, "automatic", false, parent);
  // A host that never answered started nothing, so a later cycle may try again.
  if (launched.unreachable) {
    d.store.add_event(d.id, d.now(), "warning", `Could not start the automatic switch: ${launched.error}`);
    return;
  }
  const evaluation = d.evaluation();
  evaluation.auto_switch_target = target;
  d.store.save_evaluation(d.id, evaluation);
  if (launched.job_id === null) record_failed_launch(d, "switch", operation, "automatic", launched.error, parent);
  else {
    if (known !== null) d.store.append_output(launched.job_id, known_target_note(known));
    d.store.add_event(d.id, d.now(), "info", "Automatic switch started");
  }
}
