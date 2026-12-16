// Following a running job to its end: advancing a held Build or a waiting switch, tending a guarded switch that awaits
// confirmation (confirming it once its HTTP checks pass, or telling its watchdog to roll back), and once the job ends,
// recording its builds, judging a switch's marker lines and noting the outcome.

import { record_builds } from "../builds.ts";
import { parse_report } from "../nixos/attic.ts";
import { job_host, learn_from_report } from "../store_paths.ts";
import { confirm_operation, rollback_signal_operation, switch_verdict, watch_token } from "../nixos/switch.ts";
import { tend_build } from "../live_builds.ts";
import { rollback_failed_error, rolled_back_error, type EventLevel, type Job } from "../store.ts";
import { command_marker_token, innermost, one_line, operation_of } from "../../shared/operations.ts";
import { serving_caches } from "./absences.ts";
import type { DeploymentCore } from "./core.ts";
import { advance_held_build } from "./held_build.ts";
import { built_by, capitalise, follow, is_switch_kind, job_noun, note_switch_end } from "./jobs.ts";
import { compute_diff } from "./reads.ts";
import { target_evaluation } from "./targets.ts";
import { advance_wait, copy_step_output } from "./switch_wait.ts";

// How long confirming a switch or telling its watchdog to roll back may take.
const signal_timeout_in_seconds = 60;

export async function poll_job(d: DeploymentCore, job: Job): Promise<void> {
  // A switch waiting on what it depends on has no run of its own to follow yet.
  const waiting = d.evaluation().switch_wait;
  if (waiting?.job_id === job.id) return advance_wait(d, job, waiting);
  if (d.evaluation().held_build === job.id) return advance_held_build(d, job);
  const followed = await follow(d, job, job.kind);
  if (followed.outcome === "unreachable") return;
  // The job's progress names what is building rather than the last line printed.
  await tend_build(d.store, d.agents, job);
  // A switch waiting on this job shows its output as it comes.
  if (waiting?.step_job_id === job.id) copy_step_output(d, d.store.job(waiting.job_id)!, waiting, d.store.job(job.id)!);
  if (followed.outcome === "running") return tend_switch(d, job);
  d.tended_switches.delete(job.id);
  d.http_checks_started.delete(job.id);
  let finished = d.store.job(job.id)!;
  // Whatever the job changed, the next cycle evaluates afresh, unless the target revision is evaluated already: a locked
  // revision's evaluation only finds the same system again, and a changed running system asks for one by itself.
  if (target_evaluation(d)?.state !== "succeeded") d.force_eval = true;
  if (job.kind === "build") {
    const target = d.attribute() ?? d.id;
    const store_path = built_by(d, finished);
    await record_builds(d.store, d.agents, finished, [{ target, store_path, succeeded: finished.state === "succeeded" }], d.now());
    // A build of the cache's own kind checked the cache for what it built, which its entries keep.
    const building = d.building_cache();
    if (building !== null) {
      const report = parse_report(finished.output, command_marker_token(finished.command));
      learn_from_report(d.store, building.cache.settings, finished, job_host(finished, d.agents.own_host), report, d.now());
    } else if (finished.state === "succeeded" && store_path !== null) {
      const parsed = operation_of(finished.command);
      const inner = parsed === null ? null : innermost(parsed);
      const pushed_with = inner?.kind === "build" ? inner.push_command ?? null : null;
      if (pushed_with !== null) {
        for (const cache of serving_caches(d)) {
          if (cache.settings.push_command === pushed_with) d.store.set_cache_entry(cache.id, store_path, "present", finished.id, d.now());
        }
      }
    }
    // The caches serving the deployment push what was built, now rather than on their next check.
    for (const cache of serving_caches(d)) void cache.reconcile();
  }
  const noun = capitalise(job_noun(job.kind));
  let event: { level: EventLevel; text: string } = finished.state === "succeeded"
    ? { level: "info", text: `${noun} finished` }
    : { level: "error", text: `${noun} failed: ${finished.error}` };
  if (is_switch_kind(job.kind)) {
    const judged = judge_switch(d, finished, noun);
    if (judged !== null) event = judged;
    finished = d.store.job(job.id)!;
    note_switch_end(d, job.kind, finished.state === "succeeded" ? null : finished.error ?? "The switch failed");
  }
  d.store.add_event(d.id, d.now(), event.level, event.text);
  // A build on the host itself is compared with the running system at once, so the page shows what a switch changes.
  if (job.kind === "build" && finished.state === "succeeded" && job.agent === d.settings.host) await compute_diff(d, false, "schedule");
  // A switch waiting on this build moves on as soon as it ends.
  const switching = waiting?.step === "build" && waiting.step_job_id === job.id ? d.store.job(waiting.job_id) : null;
  if (switching != null) await advance_wait(d, switching, d.evaluation().switch_wait!);
}

// Reads a finished switch's marker lines, giving its job the reason it was refused or rolled back; null when plain.
// A switch set for the next boot is kept in the evaluation's deferred_switch until the running system changes.
function judge_switch(d: DeploymentCore, finished: Job & { output: string }, noun: string): { level: EventLevel; text: string } | null {
  const verdict = switch_verdict(finished.output, command_marker_token(finished.command));
  const fail = (error: string) => d.store.finish_job(finished.id, "failed", finished.exit_code, error, finished.finished_epoch ?? d.now());
  if (verdict.refused !== null) {
    fail(`Refused before anything changed: ${verdict.refused}`);
    return { level: "error", text: `${noun} refused: ${verdict.refused}` };
  }
  const outcome = verdict.outcome;
  // A system kept although some of its units failed is still a switch that worked, with a warning naming them.
  const kept_with_failures = (): { level: EventLevel; text: string } | null => {
    if (verdict.units_failed === null || finished.state !== "succeeded") return null;
    d.store.save_evaluation(d.id, { ...d.evaluation(), units_failed: { units: verdict.units_failed, running: null } });
    return { level: "warning", text: `${noun} kept, but some units failed to start: ${verdict.units_failed}` };
  };
  if (outcome === null) return kept_with_failures();
  if (outcome.kind === "rolled-back") {
    fail(`${rolled_back_error} ${outcome.reason}`);
    return { level: "error", text: `${noun} rolled back to the previous system: ${outcome.reason}` };
  }
  if (outcome.kind === "rollback-failed") {
    fail(`${rollback_failed_error} ${outcome.reason}`);
    return { level: "error", text: `${noun} could not be rolled back: ${outcome.reason}` };
  }
  if (outcome.kind === "unchanged") {
    const reason = verdict.activated ? `The checks failed, but the system had not changed, so nothing was rolled back: ${outcome.reason}` : `Nothing changed: ${outcome.reason}`;
    fail(reason);
    return { level: "error", text: `${noun} failed: ${reason}` };
  }
  if (outcome.kind === "kept") return { level: "warning", text: `${noun} kept unconfirmed: ${outcome.reason}` };
  if (outcome.kind === "deferred") {
    d.store.save_evaluation(d.id, { ...d.evaluation(), deferred_switch: { reason: outcome.reason, running: d.reading()?.current ?? null } });
    return { level: "warning", text: `${noun} set for the next boot: ${outcome.reason}` };
  }
  if (outcome.kind === "unknown") {
    fail(outcome.reason || "The watchdog never reported an outcome");
    return { level: "error", text: `${noun} ended without a word from its watchdog: ${outcome.reason}` };
  }
  return kept_with_failures();
}

// Confirms a guarded switch awaiting confirmation once its HTTP checks pass, or tells its watchdog to roll back.
async function tend_switch(d: DeploymentCore, job: Job): Promise<void> {
  const token = watch_token(job.command);
  if (!is_switch_kind(job.kind) || token === null || d.tended_switches.has(job.id)) return;
  const current = d.store.job(job.id)!;
  const verdict = switch_verdict(current.output, command_marker_token(current.command));
  if (!verdict.awaiting_confirmation || verdict.outcome !== null) return;
  const agent = d.agents.get(d.agent_for(job.kind));
  const failure = await http_failure(d);
  if (failure !== null) {
    const started = d.http_checks_started.get(job.id) ?? d.now();
    d.http_checks_started.set(job.id, started);
    if (d.now() - started < d.settings.health_timeout) {
      d.store.set_progress(job.id, `Waiting for the HTTP checks: ${failure}`);
      return;
    }
    const reason = `HTTP health check failed: ${failure}`;
    const signalled = await agent.run(rollback_signal_operation(token, reason), { timeout_in_seconds: signal_timeout_in_seconds });
    if (signalled.exit_code !== 0) return;
    d.tended_switches.add(job.id);
    d.store.append_output(job.id, `${one_line(reason)}; told the watchdog to roll back\n`);
    return;
  }
  const confirmed = await agent.run(confirm_operation(token), { timeout_in_seconds: signal_timeout_in_seconds });
  // A host X-Nix cannot reach now is tried again on the next poll, until the watchdog gives up on it.
  if (confirmed.exit_code !== 0) return;
  d.tended_switches.add(job.id);
  const checks = d.settings.health_urls.length > 0 ? `, every HTTP check passed,` : "";
  d.store.append_output(job.id, `X-Nix reached the host after the activation${checks} and confirmed the switch\n`);
}

// The first health check URL that fails, with why, or null when every one passes.
async function http_failure(d: DeploymentCore): Promise<string | null> {
  for (const url of d.settings.health_urls) {
    const failure = await d.http_check(url);
    if (failure !== null) return `${url}: ${failure}`;
  }
  return null;
}
