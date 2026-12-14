// The cycle's reading: one cheap probe of the host's running system, booted system, generation and version, run beside
// the evaluation's own step, and turned with the evaluation into the deployment's messages and worst-of status. Judging
// drift here also judges the switch absence (see switch_absence.ts), which the cycle then resolves.

import { format_age } from "@x-tech-laboratories/x-app/durations";

import { level_of_status, worse, type DeploymentSettings, type Status } from "../config.ts";
import { short_revision } from "../nixos/flake.ts";
import { parse_probe, probe_operation, reboot_required, type ProbeFields } from "../nixos/probe.ts";
import { has_health_checks } from "../nixos/switch.ts";
import { overdue_text } from "../overdue.ts";
import { latest_slot } from "../schedule.ts";
import type { Evaluation, Message, Reading } from "../../shared/api_types.ts";
import { clip } from "../../shared/text.ts";
import type { DeploymentCore } from "./core.ts";
import { schedule } from "./daily.ts";
import { due_for_evaluation, fold_cache_check, launch_evaluation, poll_evaluation, shared_pass_for } from "./evaluation.ts";
import { judge_switch, type SwitchAbsence } from "./switch_absence.ts";
import { align_target } from "./targets.ts";

export const probe_timeout_in_seconds = 60;

// Answers the switch absence the reading judged, or null when it judged none, as when the host could not be read.
export async function probe_cycle(d: DeploymentCore): Promise<SwitchAbsence | null> {
  const evaluation_job = d.store.running_job(d.id, ["eval"]);
  const from_cache = evaluation_job === null ? d.evaluating_cache() : null;
  let evaluating: Promise<Evaluation | null> = Promise.resolve(null);
  if (evaluation_job !== null) evaluating = poll_evaluation(d, evaluation_job);
  else if (from_cache !== null) evaluating = Promise.resolve(fold_cache_check(d, from_cache.cache, from_cache.name));
  // An evaluation on another host needs the target's attribute name, which the first probe supplies; one another
  // deployment's pass is evaluating along with its own waits for that pass, and then reads what it left in nix's cache.
  else if (due_for_evaluation(d) && !(d.settings.eval_agent !== null && d.attribute() === null) && shared_pass_for(d) === null) evaluating = launch_evaluation(d);
  const [probe, folded] = await Promise.all([d.agents.get(d.settings.host).run(probe_operation(), { timeout_in_seconds: probe_timeout_in_seconds }), evaluating]);
  const evaluation = folded ?? d.evaluation();
  // The target system is the target revision's evaluation, which the stored evaluation follows.
  align_target(d, evaluation);

  const fields = parse_probe(probe.stdout);
  if (fields === null) {
    save_unavailable(d, `Could not read the deployed system: ${clip(probe.stderr || probe.stdout, 200) || `status ${probe.exit_code}`}`, evaluation);
    return null;
  }
  if (fields.current === null) {
    save_unavailable(d, "/run/current-system is unreadable; is this a NixOS host?", evaluation);
    return null;
  }
  return assemble(d, { ...fields, current: fields.current }, evaluation, folded !== null);
}

function save_unavailable(d: DeploymentCore, text: string, evaluation: Evaluation): void {
  d.store.save_evaluation(d.id, evaluation);
  const previous = d.reading();
  save_reading(d, {
    ...(previous ?? blank_reading()),
    status: "unavailable",
    checked_epoch: d.now(),
    messages: [{ level: "warning", text }],
  });
}

// Turns the probe's facts and the evaluation into this cycle's reading and worst-of status.
function assemble(d: DeploymentCore, fields: ProbeFields & { current: string }, evaluation: Evaluation, evaluated: boolean): SwitchAbsence | null {
  const now = d.now();
  const messages: Message[] = [];
  let status: Status = "online";
  const raise = (next: Status) => (status = worse(status, next));
  const version = fields.version ?? "unknown";
  const generation = fields.generation ?? "?";
  messages.push({
    level: "info",
    text: fields.switched_epoch === null
      ? `Running NixOS ${version}, generation ${generation}`
      : `Running NixOS ${version}, generation ${generation}, switched ${format_age(now - fields.switched_epoch)}`,
  });

  let up_to_date: boolean | null = null;
  let absence: SwitchAbsence | null = null;
  let ahead_of_target = false;
  if (evaluation.eval_error !== null) {
    raise(evaluation.eval_unreachable ? "unavailable" : "failed");
    messages.push({ level: evaluation.eval_unreachable ? "warning" : "error", text: `Flake evaluation failed: ${evaluation.eval_error}` });
  }
  if (evaluation.flake_system !== undefined && evaluation.flake_system.system === null) evaluation.flake_system.system = fields.current;
  const previous_current = d.reading()?.current ?? null;
  const target = evaluation.target;
  if (target !== null && !evaluated && previous_current !== null && previous_current !== fields.current && target !== fields.current) {
    // A closure that changed since the last evaluation is judged against a fresh one, not a stale target.
    d.force_eval = true;
    messages.push({ level: "info", text: `Running closure changed to ${fields.current}; evaluating the flake again before judging drift` });
  } else if (target !== null) {
    // The switch absence, judged against the running system that was just read; a host ahead of its unpinned target
    // counts as in sync at the target revision, so it raises no drift and holds no later fleet stage.
    const judged = judge_switch(d, fields.current, evaluation, now, true);
    absence = judged.absence;
    const ahead = judged.place?.relation === "ahead";
    up_to_date = target === fields.current || ahead;
    if (up_to_date) {
      evaluation.drift_target = null;
      evaluation.drift_since_epoch = null;
      if (evaluation.in_sync === undefined || evaluation.in_sync.revision !== evaluation.flake_revision) evaluation.in_sync = { revision: evaluation.flake_revision, since_epoch: now };
      if (!ahead) evaluation.flake_system = { system: fields.current, revision: evaluation.flake_revision };
      messages.push({ level: "info", text: ahead ? "System is ahead of the flake, which counts as in sync" : "System matches the flake" });
    } else {
      delete evaluation.in_sync;
      raise(d.settings.drift_status);
      messages.push({ level: level_of_status[d.settings.drift_status], text: `System is out of date: ${d.effective_settings().flake} evaluates to ${target}, running ${fields.current}` });
      if (evaluation.drift_target !== target) {
        evaluation.drift_target = target;
        evaluation.drift_since_epoch = now;
      }
    }
    messages.push(...judged.messages);
    ahead_of_target = ahead;
  }

  if (d.settings.auto_switch && !d.settings.magic_rollback && !has_health_checks(d.settings)) {
    raise("warning");
    messages.push({ level: "warning", text: "Switches automatically with nothing to roll a bad switch back: turn on magic_rollback or add health checks" });
  }
  const sent = command_text_settings(d.settings);
  if (sent.length > 0) {
    messages.push({
      level: "warning",
      text: `${sent.join(", ")} send command text to the host, which is deprecated: declare the commands in its services.x-nix-agent.switchCommands and name them in host_pre_switch_checks, host_health_commands and host_post_switch`,
    });
  }
  if (evaluation.metadata_error !== null) {
    raise("unavailable");
    messages.push({ level: "warning", text: `Could not read flake metadata: ${evaluation.metadata_error}` });
  }
  if (evaluation.flake_last_modified_epoch !== null) {
    const at = evaluation.flake_revision ? ` at ${short_revision(evaluation.flake_revision)}` : "";
    messages.push({ level: "info", text: `Flake last changed ${format_age(now - evaluation.flake_last_modified_epoch)}${at}` });
  }
  if (evaluation.inputs_last_modified_epoch !== null) {
    messages.push({ level: "info", text: `Oldest locked input ${evaluation.oldest_input ?? "?"} is ${format_age(now - evaluation.inputs_last_modified_epoch)}` });
  }

  // A schedule seen for the first time starts at its next slot, never at once.
  for (const [kind, at] of schedule(d.settings)) evaluation.scheduled[kind] ??= latest_slot(at, now);

  for (const job of d.store.all_running_jobs(d.id)) {
    const text = overdue_text(d.store, job, now);
    if (text === null) continue;
    raise("warning");
    messages.push({ level: "warning", text });
  }

  if (evaluation.deferred_switch !== undefined && evaluation.deferred_switch.running !== fields.current) delete evaluation.deferred_switch;
  if (evaluation.deferred_switch !== undefined) {
    raise(d.settings.reboot_status);
    messages.push({ level: level_of_status[d.settings.reboot_status], text: `Waiting on a reboot: ${evaluation.deferred_switch.reason}` });
  }
  const failed = evaluation.units_failed;
  if (failed !== undefined && failed.running === null) failed.running = fields.current;
  if (failed !== undefined && failed.running !== fields.current) delete evaluation.units_failed;
  if (evaluation.units_failed !== undefined) {
    raise("warning");
    messages.push({ level: "warning", text: `Some units failed to start after the last switch: ${evaluation.units_failed.units}` });
  }
  const reboot = reboot_required(fields.booted_parts, fields.current_parts);
  if (reboot === true) {
    raise(d.settings.reboot_status);
    messages.push({ level: level_of_status[d.settings.reboot_status], text: "Reboot required: the booted kernel, initrd or systemd is not the current one" });
  }

  d.store.save_evaluation(d.id, evaluation);
  save_reading(d, {
    status, checked_epoch: now, messages,
    hostname: fields.hostname, current: fields.current, booted: fields.booted, version: fields.version, generation: fields.generation,
    switched_epoch: fields.switched_epoch, up_to_date, ...(ahead_of_target ? { ahead: true } : {}), reboot_required: reboot, flake_reachable: evaluation.evaluated_epoch === null ? null : evaluation.metadata_error === null,
  });
  return absence;
}

// Saves the reading, noting a change of the deployment's status as an event.
function save_reading(d: DeploymentCore, reading: Reading): void {
  const previous = d.reading();
  d.store.save_reading(d.id, reading);
  note_change(d, previous?.status ?? null, reading.status, reading.messages, reading.checked_epoch, "Now");
}

function note_change(d: DeploymentCore, previous: Status | null, status: Status, messages: Message[], epoch: number, prefix: string): void {
  if (previous === status) return;
  const level = level_of_status[status];
  const reason = messages.find((message) => message.level === level && level !== "info");
  d.store.add_event(d.id, epoch, level, reason ? `${prefix} ${status}: ${reason.text}` : `${prefix} ${status}`);
}

function blank_reading(): Reading {
  return {
    status: "unavailable", checked_epoch: 0, messages: [], hostname: null, current: null, booted: null, version: null, generation: null,
    switched_epoch: null, up_to_date: null, reboot_required: null, flake_reachable: null,
  };
}

// The settings that send the host command text to run, rather than naming commands its agent module declares.
export function command_text_settings(settings: DeploymentSettings): string[] {
  return [
    ...(settings.pre_switch_checks.length > 0 ? ["pre_switch_checks"] : []),
    ...(settings.health_commands.length > 0 ? ["health_commands"] : []),
    ...(settings.post_switch !== null ? ["post_switch"] : []),
  ];
}
