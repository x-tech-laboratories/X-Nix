// The switch absence (revisions step 4), which replaces judging drift by how long it lasted. A deployment with
// auto_switch whose host is behind its target revision R, and whose R system is available, switches to it.
//
// Where the host stands is read from its running system, mapped back to the revisions whose evaluation for this
// deployment named it (`evaluations.out_path`): the host *runs* a revision when its running system is that revision's
// system, and *is at* the newest such revision, those still on the branch before those a force push abandoned. A system
// no evaluation names, but which X-Nix saw the flake build (`flake_system`, kept from before revisions were recorded), is
// at the revision it was evaluated at, or at none when that revision was never kept. Then:
//
//   target   the host runs R's system: nothing is absent;
//   ahead    it is at a revision placed later on the branch than R, as after a force push abandoned the newest commits or
//            a switch by hand to a later commit: it is never switched back, is shown as ahead, and counts as in sync
//            (reading.ts), so it raises no drift and holds no later fleet stage;
//   behind   it is at an earlier revision, or at one no position can be compared for (a pin, a flake with no revisions,
//            a system from before revisions were kept), as before revisions: the switch is absent;
//   unknown  no revision names its system and X-Nix never saw the flake build it, or its revision is not placed on the
//            branch: X_NIX_UNKNOWN_SYSTEM says whether it is held (the default) or replaced like a host behind.
//
// A pinned deployment follows its pin whichever side of it the host is, as the pin is a person's choice of revision.
//
// The absence switches once R's system is available where the switch takes it from: built on a host the deployment
// builds on, or held by a cache serving it (a deployment that does not evaluate per revision builds as part of its
// switch, as before). Every hold is read at this last step: the evaluation's revision disagreeing with the pin or the
// flake's own read, the back-off after an automatic switch to this system failed or was undone, or the lock after the
// third such attempt (switch_retries.ts), old inputs, auto_switch_after counted from when
// the system became available, the fleet's freeze, the maintenance windows, an earlier fleet stage, an agent that is
// away, another job of the deployment, and a collection on the host. A held switch is the deployment's one `waiting`
// row of host_deployments, with the reason that holds it and no job; starting the switch turns it into the switch's row.

import { format_age, format_duration } from "@x-tech-laboratories/x-app/durations";

import { fleet_frozen } from "../fleet_freeze.ts";
import { prefetch_operation } from "../nixos/commands.ts";
import { short_revision } from "../nixos/flake.ts";
import { window_wait } from "../windows.ts";
import type { FlakeRevision, HostDeployment } from "../store.ts";
import type { Evaluation, HostPlaceView, HostRelation, Message } from "../../shared/api_types.ts";
import { built_where, held_by_cache } from "./absences.ts";
import type { DeploymentCore } from "./core.ts";
import { launch, operation_for, record_failed_launch } from "./jobs.ts";
import { absent_agent, ask_about_revision, revision_refusal, stale_inputs } from "./refusals.ts";
import { known_target, known_target_note, known_target_operation, wait_for_dependencies } from "./switch_wait.ts";
import { attempt_ending, attempts_view, note_attempts_target, switch_attempts, switch_attempts_limit } from "./switch_retries.ts";
import { revision_driven, target_evaluation } from "./targets.ts";

// ── Where the host stands ────────────────────────────────────────────────────

// The system an automatic switch takes and the revision it comes from.
interface SwitchTarget {
  out_path: string;
  revision: FlakeRevision | null;
}

export interface HostPlace {
  relation: HostRelation;
  at: FlakeRevision | null;
  note: string;
}

// The target revision's evaluated system, which the evaluation being assembled has taken as its target; for a
// deployment that does not evaluate per revision, its evaluation's target while that evaluation succeeded.
export function switch_target(d: DeploymentCore, evaluation: Evaluation): SwitchTarget | null {
  if (revision_driven(d)) {
    const row = target_evaluation(d);
    if (row?.state !== "succeeded" || row.out_path === null || evaluation.target !== row.out_path) return null;
    return { out_path: row.out_path, revision: d.store.revision(row.revision_id) };
  }
  if (evaluation.target === null || evaluation.eval_error !== null) return null;
  return { out_path: evaluation.target, revision: null };
}

// Where the host running `current` stands against the target.
export function host_place(d: DeploymentCore, current: string, evaluation: Evaluation, target: SwitchTarget): HostPlace {
  const flake_id = d.settings.flake_id;
  if (current === target.out_path) return { relation: "target", at: target.revision, note: "The host runs the target revision's system" };
  let at = flake_id === null ? null : d.store.revisions_running(d.id, current)[0] ?? null;
  const seen = evaluation.flake_system?.system === current;
  if (at === null && seen && flake_id !== null && evaluation.flake_system?.revision) at = d.store.revision_by_commit(flake_id, evaluation.flake_system.revision);
  if (at === null && !seen) return { relation: "unknown", at: null, note: "no revision of its flake names the running system" };
  const label = at === null ? "a system the flake built" : `revision ${short_revision(at.commit)}`;
  if (d.pin() !== null) return { relation: "behind", at, note: `The host runs ${label}; the deployment is pinned at ${short_revision(d.pin())}` };
  // With no revision on either side, nothing tells the order, as before revisions were kept.
  if (at === null || target.revision === null) return { relation: "behind", at, note: `The host runs ${label}, not the target's system` };
  if (at.position === null || target.revision.position === null) {
    return { relation: "unknown", at, note: `the running system's revision ${short_revision(at.commit)} is not placed on the branch` };
  }
  if (at.position > target.revision.position) {
    return { relation: "ahead", at, note: `The host runs revision ${short_revision(at.commit)}, newer than the target ${short_revision(target.revision.commit)}` };
  }
  return { relation: "behind", at, note: `The host is at revision ${short_revision(at.commit)}, older than the target ${short_revision(target.revision.commit)}` };
}

// ── The absence ──────────────────────────────────────────────────────────────

export type SwitchAbsence =
  | { state: "none" | "held"; note: string }
  | { state: "due"; note: string; parent: number | null };

export interface JudgedSwitch {
  absence: SwitchAbsence;
  place: HostPlace | null;
  target: SwitchTarget | null;
  messages: Message[];
}

// Judges the switch absence of the host running `current`, with the messages the reading shows. With `learn`, as the
// cycle judges it, it keeps the waiting row, asks about a disputed revision and notes a fleet stage's hold once; a
// page's view leaves all that be.
export function judge_switch(d: DeploymentCore, current: string, evaluation: Evaluation, now: number, learn: boolean): JudgedSwitch {
  const target = switch_target(d, evaluation);
  const none = (note: string, place: HostPlace | null, messages: Message[] = []): JudgedSwitch => {
    if (learn) d.store.forget_waiting_host_deployment(d.id);
    return { absence: { state: "none", note }, place, target, messages };
  };
  if (target === null) return none("The target revision has no evaluated system yet", null);
  if (learn) note_attempts_target(d, evaluation, target.out_path);
  const place = host_place(d, current, evaluation, target);
  if (place.relation === "target") return none(place.note, place);
  if (place.relation === "ahead") {
    return none(`${place.note}; it counts as in sync and is never switched back`, place, [{ level: "info", text: `Not switching back: ${place.note.charAt(0).toLowerCase()}${place.note.slice(1)}` }]);
  }
  if (!d.settings.auto_switch) return none("Switches only when asked, as auto_switch is off", place);
  const row = learn ? keep_waiting(d, target, now) : d.store.waiting_host_deployment(d.id);
  const hold = (note: string, message: Message | null = null): JudgedSwitch => {
    if (learn && row !== null) d.store.update_host_deployment(row.id, { reason: note });
    return { absence: { state: "held", note }, place, target, messages: message === null ? [] : [message] };
  };

  const mismatch = revision_refusal(d, evaluation);
  if (mismatch !== null) {
    if (learn) ask_about_revision(d, mismatch);
    return hold(`${mismatch}; evaluating again`, { level: "warning", text: `Not switching automatically: ${mismatch}; evaluating again` });
  }
  if (place.relation === "unknown" && d.unknown_system === "hold") {
    // A system from elsewhere, such as an unpushed checkout, would be undone by switching.
    const text = place.at === null
      ? "the running system was not built from this flake as far as X-Nix knows, so it may come from elsewhere, such as an unpushed checkout; switch once by hand to resume"
      : `${place.note}, so it cannot be told whether the target is newer; switch once by hand to resume`;
    return hold(text, { level: "info", text: `Not switching automatically: ${text}` });
  }
  const attempts = switch_attempts(d, evaluation, target.out_path);
  const last = attempts.rows[0];
  if (last !== undefined && attempts.locked) {
    const note = `locked after ${attempts.rows.length} automatic switches to this system (the last, #${last.job_id ?? "?"}, ${attempt_ending(last)}); `
      + "switch by hand, clear its attempts, or wait for a revision with another system";
    if (learn) note_locked(d, evaluation, last, note);
    return hold(note, { level: "warning", text: `Not switching automatically: ${note}` });
  }
  if (last !== undefined && attempts.retry_epoch !== null && now < attempts.retry_epoch) {
    const note = `waits ${format_duration(attempts.retry_epoch - now)} to try again: the automatic switch #${last.job_id ?? "?"} to this system ${attempt_ending(last)} `
      + `(attempt ${attempts.rows.length} of ${switch_attempts_limit})`;
    return hold(note, { level: "info", text: `Switching automatically again in ${format_duration(attempts.retry_epoch - now)}: the automatic switch #${last.job_id ?? "?"} ${attempt_ending(last)}` });
  }
  const stale = stale_inputs(d.settings, evaluation, now);
  if (stale !== null) return hold(stale, { level: "warning", text: `Not switching automatically: ${stale}` });

  const driven = revision_driven(d);
  const available = availability(d, target.out_path);
  if (available === null) {
    return hold("waits for its system to be built where it switches from, or held by a cache serving it", {
      level: "info", text: "Switching automatically once its system is built where it switches from, or a cache serving it holds it",
    });
  }
  if (learn && row !== null && row.available_epoch === null) {
    row.available_epoch = driven ? Math.min(now, available.since) : row.started_epoch;
    d.store.update_host_deployment(row.id, { available_epoch: row.available_epoch });
  }
  const waited = now - (row?.available_epoch ?? now);
  if (waited < d.settings.auto_switch_after) {
    const until = driven
      ? `its system has been available for ${format_duration(d.settings.auto_switch_after)}`
      : `the drift has lasted ${format_duration(d.settings.auto_switch_after)}`;
    return hold(`waits until ${until} (auto_switch_after)`, { level: "info", text: `Switching automatically once ${until}` });
  }
  const frozen = fleet_frozen(d.store);
  if (frozen !== null) return hold(frozen, { level: "warning", text: `Not switching automatically: ${frozen}` });
  const outside = window_wait(d.settings.auto_switch_windows, now, d.settings.time_zone);
  if (outside !== null) return hold(outside, { level: "info", text: `Waiting to switch automatically: ${outside}` });
  const staged = d.auto_switch_hold(evaluation.flake_revision);
  if (staged !== null) {
    const text = `Not switching automatically: ${staged.text}`;
    if (learn && evaluation.auto_switch_held !== target.out_path) d.store.add_event(d.id, now, staged.level, text);
    if (learn) evaluation.auto_switch_held = target.out_path;
    return hold(staged.text, { level: staged.level, text });
  }
  const absent = absent_agent(d);
  if (absent !== null) return hold(absent, { level: "info", text: `Waiting to switch automatically: ${absent}` });
  const job = d.running_job();
  if (job !== null) return hold(`waits for job #${job.id} (${job.kind}) to end`);
  const collecting = d.host?.collection_refusal() ?? null;
  if (collecting !== null) return hold(collecting);
  const text = driven
    ? `Revision ${short_revision(target.revision?.commit ?? evaluation.flake_revision)} has been available for ${format_duration(waited)}; switching automatically`
    : `Drift has lasted ${format_age(waited)}; switching automatically`;
  // A retry names the attempt before it as its parent.
  const parent = last?.job_id ?? available.parent ?? evaluation.target_found_by ?? null;
  return { absence: { state: "due", note: text, parent }, place, target, messages: [{ level: "warning", text }] };
}

// The deployment's waiting row for this target, made afresh when the target changed: a new target starts the wait over.
function keep_waiting(d: DeploymentCore, target: SwitchTarget, now: number): HostDeployment {
  const waiting = d.store.waiting_host_deployment(d.id);
  const revision_id = target.revision?.id ?? null;
  if (waiting !== null && waiting.out_path === target.out_path && waiting.revision_id === revision_id) return waiting;
  d.store.forget_waiting_host_deployment(d.id);
  const id = d.store.add_host_deployment({
    deployment_id: d.id, revision_id, out_path: target.out_path, kind: "switch", trigger: "automatic", state: "waiting", job_id: null, reason: null,
    started_epoch: now, available_epoch: null, activated_epoch: null, finished_epoch: null,
  });
  return d.store.host_deployment(id)!;
}

// Notes once that the switch locked, as an event, and keeps it as the switch's failure at the target revision, which an
// earlier fleet stage holds the later ones on as it does a failed switch.
function note_locked(d: DeploymentCore, evaluation: Evaluation, last: HostDeployment, note: string): void {
  const from = evaluation.switch_attempts_from;
  if (from === undefined || from.locked_at === last.id) return;
  from.locked_at = last.id;
  d.store.add_event(d.id, d.now(), "warning", `Automatic switch ${note}`);
  if (evaluation.switch_failure?.revision !== evaluation.flake_revision) evaluation.switch_failure = { revision: evaluation.flake_revision, reason: `Automatic switch ${note}` };
}

// Since when the system is available where the switch takes it from, and the job that made it so; null while it is not.
// A deployment that does not evaluate per revision builds as part of its switch, so its system is always available.
function availability(d: DeploymentCore, out_path: string): { since: number; parent: number | null } | null {
  if (!revision_driven(d)) return { since: d.now(), parent: null };
  const built = built_where(d, out_path);
  if (built !== null) return { since: built.finished_epoch ?? built.started_epoch, parent: built.job_id };
  const held = held_by_cache(d, out_path);
  if (held !== null) return { since: held.checked_epoch, parent: held.job_id };
  return null;
}

// ── Starting the switch ──────────────────────────────────────────────────────

// Starts the switch the cycle found due, naming the job that made its system available, or that evaluated its target,
// as its parent; building elsewhere first, as any switch does.
export async function launch_auto_switch(d: DeploymentCore, absence: SwitchAbsence & { state: "due" }): Promise<void> {
  // A job the same cycle started, such as a Build, holds the switch until the next.
  if (d.running_job() !== null) return;
  await d.holding_host(async () => {
    let operation = operation_for(d, "switch");
    const waiting = await wait_for_dependencies(d, "switch", operation, "automatic", null, absence.parent);
    if (waiting !== null) return;
    const known = await known_target(d);
    if (known !== null) operation = known_target_operation(d, "switch", known);
    const launched = await launch(d, "switch", operation, "automatic", false, absence.parent);
    // A host that never answered started nothing, so the waiting switch stays and a later cycle tries again.
    if (launched.unreachable) {
      d.store.add_event(d.id, d.now(), "warning", `Could not start the automatic switch: ${launched.error}`);
      return;
    }
  if (launched.job_id === null) record_failed_launch(d, "switch", operation, "automatic", launched.error, absence.parent);
    else {
      if (known !== null) d.store.append_output(launched.job_id, known_target_note(known));
      d.store.add_event(d.id, d.now(), "info", "Automatic switch started");
    }
  });
}

// Pre-fetches a cached target closure onto a waiting target host while it is held by auto_switch_after, a maintenance
// window, or an earlier fleet stage, so switching is near-instant once the hold clears.
export async function prefetch_held_switch(d: DeploymentCore): Promise<boolean> {
  if (!d.settings.auto_switch || d.settings.cache_url === null || d.settings.target_host !== null) return false;
  if (d.running_job() !== null || d.host?.collection_refusal() != null || absent_agent(d) !== null) return false;
  if (fleet_frozen(d.store) !== null) return false;
  const evaluation = d.evaluation();
  const target = switch_target(d, evaluation);
  if (target === null || evaluation.prefetched_system === target.out_path) return false;
  const current = d.reading()?.current ?? null;
  if (current === null || current === target.out_path) return false;
  const switch_host = d.host_name(d.agent_for("switch"));
  if (d.store.system_build(target.out_path, switch_host)?.state === "succeeded") return false;
  if (held_by_cache(d, target.out_path) === null) return false;
  const now = d.now();
  const row = d.store.waiting_host_deployment(d.id);
  const waited = now - (row?.available_epoch ?? now);
  const held_for_timing = waited < d.settings.auto_switch_after
    || window_wait(d.settings.auto_switch_windows, now, d.settings.time_zone) !== null
    || d.auto_switch_hold(evaluation.flake_revision) !== null;
  if (!held_for_timing) return false;
  const agent = d.agents.get(d.agent_for("switch"))!;
  const result = await agent.run(prefetch_operation(d.evaluated_settings(), target.out_path), { timeout_in_seconds: 600 });
  if (result.exit_code !== 0) return false;
  evaluation.prefetched_system = target.out_path;
  d.store.save_evaluation(d.id, evaluation);
  d.store.add_event(d.id, d.now(), "info", `Pre-fetched ${target.out_path} from the cache while waiting to switch`);
  return true;
}

// ── View ─────────────────────────────────────────────────────────────────────

// The deployment line of the host's Target system section.
export function host_view(d: DeploymentCore): HostPlaceView {
  const evaluation = d.evaluation();
  const running = d.reading()?.current ?? null;
  const target = switch_target(d, evaluation);
  const base = { running, target: target?.revision ?? null, auto_switch: d.settings.auto_switch };
  const switching = d.store.running_host_deployments(d.id)[0];
  const switch_state = (fallback: HostPlaceView["switch"]): HostPlaceView["switch"] => (switching === undefined ? fallback
    : { state: "switching", note: `Switching to ${switching.out_path ?? "the target"}`, job_id: switching.job_id });
  if (running === null || target === null) {
    return { ...base, relation: null, at: null, switch: switch_state({ state: "none", note: running === null ? "The running system is not read yet" : "The target revision has no evaluated system yet", job_id: null }) };
  }
  const judged = d.viewed(() => judge_switch(d, running, evaluation, d.now(), false));
  const off_target = judged.place !== null && judged.place.relation !== "target" && judged.place.relation !== "ahead";
  return {
    ...base, relation: judged.place?.relation ?? null, at: judged.place?.at ?? null,
    switch: switch_state({ state: judged.absence.state, note: judged.absence.note, job_id: null }),
    attempts: off_target && d.settings.auto_switch ? attempts_view(switch_attempts(d, evaluation, target.out_path)) : null,
  };
}
