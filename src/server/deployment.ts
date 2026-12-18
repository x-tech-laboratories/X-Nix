// One NixOS deployment: whether the running system is the one its flake evaluates to, and the jobs that bring it there.
//
// Every cycle reads the host's running system, booted system, generation and version with one cheap read. When the
// target revision of its flake has no evaluation (see deployment/targets.ts), or every `eval_interval` for a flake whose
// revisions only an evaluation finds, it also evaluates the host's toplevel from the flake and reads `nix flake
// metadata`, as one long run that outlives a restart of the server; later cycles poll it and judge drift against the
// stored evaluation until it ends. A failed evaluation is retried after `retry_interval`, backing off, a few times. Build and switch run as long runs on the agent the
// settings name, one at a time, and every action lands in the job history with its output. With `auto_switch`, drift
// behind its target revision starts a switch once that revision's system has been available for `auto_switch_after`
// and nothing holds it (see deployment/switch_absence.ts), never switching a host back to an older revision, and
// `build_at` starts a daily build. Updating the flake's lock is the flake's own job (see flake.ts). The store, boot
// entries and reboot are the host's own (see host.ts). A pin, from the settings or set on the page, fixes evaluation,
// build and switch at one commit or tag instead of the branch head.
//
// A switch runs in one of nixos-rebuild's modes, and with pre_switch_checks, health checks or magic_rollback it runs
// guarded (see nixos/switch.ts): while it waits for confirmation, each poll runs the HTTP checks and confirms, and once it
// ends its marker lines say whether it was refused or rolled back and why. No action waits on a cache, which only speeds
// things up: Build and a switch, started by a person, a fleet run or the drift, build where direct_on says. Built on the
// switching host, a switch runs nixos-rebuild at once; built elsewhere, its job builds there first, waiting while any
// other system build runs on that host, the build pushes the system to cache_url, and the switch fetches and activates
// it, but only when the build made the store path the evaluation named. Builds and switches use the commit last
// evaluated, and a switch waits for a fresh evaluation when that commit disagrees with the pin or with the flake's own
// reading on another host. A new action ends a switch still building first. Rollback activates any earlier generation of
// the system profile. Before a switch the page asks for the package diff between the running and the built closure,
// which runs as a job and is kept with the evaluation, and the closure browser reads any generation's dependency graph.
// With build_progress, a Build and a switch building on its host read nix's structured log into counts and a tree of
// what is building and downloading (see live_builds.ts).
//
// ── The job state machine ──
//
// At most one main job (update, build, a switch kind, rollback, collect) runs per deployment, with an evaluation beside
// it. Each cycle first thaws what was frozen for a force started job that has ended and stops the jobs a newer revision
// superseded (deployment/superseding.ts, by the rules of supersede.ts), then does the first of these that applies:
//
//   1. A main job is running: poll it (deployment/switch_run.ts). Two kinds of job have no run of their own yet, and
//      the stored evaluation names them instead:
//        switch_wait   a switch building elsewhere first, moving build -> push -> its own run (deployment/switch_wait.ts);
//        held_build    a Build waiting for another system build on its host to end (deployment/held_build.ts).
//      Each is cleared once its run starts, or when it fails or is stopped (stop_before_start); force_start starts
//      either at once, freezing the host's other runs (deployment/force_start.ts). Once any job ends,
//      the next cycle evaluates afresh.
//      While a Build or a waiting switch runs and the target revision lacks its evaluation, the evaluation is stepped
//      beside it, so a new revision is evaluated at once whatever cancel_superseded says.
//   2. A daily job's slot came round (deployment/daily.ts).
//   3. Otherwise probe the host, step the evaluation and judge drift and the switch absence (deployment/reading.ts,
//      deployment/evaluation.ts, deployment/switch_absence.ts), then start the Build the target revision's system lacks,
//      unless it is built where the deployment builds or a cache serving it holds it (deployment/absences.ts), and else
//      the automatic switch the absence found due.
//
// Every switch is kept in host_deployments from its job's start to its end (deployment/host_deployments.ts), and each
// cycle ends by settling the rows of the switches that ended.
//
// A switch its watchdog set for the next boot leaves deferred_switch, which shows the deployment as waiting on a reboot
// until the running system changes; units_failed likewise warns until it changes. A failed switch or test leaves
// switch_failure with its revision, which a fleet run reads, until one succeeds.
//
// The parts live in src/server/deployment/: core.ts holds the state and the shared reads the Deployment class extends,
// and every other module there takes that core as its first argument, so none imports this file.

// ── Imports ──────────────────────────────────────────────────────────────────

import type { DeploymentSettings } from "./config.ts";
import type { ClosureTree } from "./nixos/closure.ts";
import { watch_token, type Generation } from "./nixos/switch.ts";
import { stop_job } from "./runs.ts";
import type { Job } from "./store.ts";
import type { ActionId } from "../shared/action_ids.ts";
import type { ActionOutcome, DiffOutcome, Evaluation, GenerationSize, ScheduledKind } from "../shared/api_types.ts";
import { resolve_build_absence, target_view } from "./deployment/absences.ts";
import { build_host_gate, deployment_waiter_key } from "./deployment/build_gate.ts";
import { DeploymentCore, type AutoSwitchHold, type CoreOptions } from "./deployment/core.ts";
import { launch_scheduled, scheduled_due } from "./deployment/daily.ts";
import { next_deadline } from "./deployment/deadlines.ts";
import { cache_check_unread, due_for_evaluation, shared_pass_for, sync_pending } from "./deployment/evaluation.ts";
import { force_start, thaw_once } from "./deployment/force_start.ts";
import { hold_build, release_held_build } from "./deployment/held_build.ts";
import { settle_host_deployments } from "./deployment/host_deployments.ts";
import { host_view, launch_auto_switch, prefetch_held_switch } from "./deployment/switch_absence.ts";
import { clear_switch_attempts } from "./deployment/switch_retries.ts";
import { capitalise, is_switch_kind, job_noun, launch_guarded, note_switch_end, operation_for, record_failed_launch } from "./deployment/jobs.ts";
import * as reads from "./deployment/reads.ts";
import { probe_cycle } from "./deployment/reading.ts";
import { action_refusal, ask_about_revision, pin_refusal, revision_refusal } from "./deployment/refusals.ts";
import { supersede_jobs } from "./deployment/superseding.ts";
import { still_building } from "./supersede.ts";
import { evaluations_view, revision_driven, target_absent } from "./deployment/targets.ts";
import type { DeploymentEvaluations, DeploymentTarget, HostDeploymentView } from "../shared/api_types.ts";
import { poll_job } from "./deployment/switch_run.ts";
import {
  known_target, known_target_note, known_target_operation, preempt_wait, save_wait, wait_for_dependencies, waiting_build, type KnownTarget,
} from "./deployment/switch_wait.ts";

// ── Shapes ───────────────────────────────────────────────────────────────────

export { action_ids, type ActionId } from "../shared/action_ids.ts";
export type { AutoSwitchHold } from "./deployment/core.ts";
export type { Message, Reading, ScheduledKind, Evaluation, SwitchStep, SwitchWait, DiffOutcome, ActionOutcome } from "../shared/api_types.ts";
export { latest_slot } from "./schedule.ts";
export { command_text_settings } from "./deployment/reading.ts";

export interface DeploymentOptions extends CoreOptions {
  // Why an automatic switch to this revision waits on other deployments, such as earlier fleet stages, or null when it need not.
  auto_switch_hold?: (deployment: Deployment, revision: string | null) => AutoSwitchHold | null;
}

// ── Deployment ───────────────────────────────────────────────────────────────

export class Deployment extends DeploymentCore {
  private readonly hold_auto_switch: (deployment: Deployment, revision: string | null) => AutoSwitchHold | null;

  constructor(settings: DeploymentSettings, options: DeploymentOptions) {
    super(settings, options);
    this.hold_auto_switch = options.auto_switch_hold ?? (() => null);
  }

  auto_switch_hold(revision: string | null): AutoSwitchHold | null {
    return this.hold_auto_switch(this, revision);
  }

  poll_job(job: Job): Promise<void> {
    return poll_job(this, job);
  }

  // ── Reading state ────────────────────────────────────────────────────────

  // Whether the deployment is waiting on a long run, so the poller looks again sooner.
  busy(): boolean {
    return this.running_job() !== null || this.running_evaluation() !== null || shared_pass_for(this) !== null;
  }

  // How long an idle deployment waits for its next cycle: its `interval`, the slow resync that probes the host for a
  // running system changed by hand, or less when a hold on it ends sooner (deployment/deadlines.ts). Everything else
  // that moves it on is an event (see events.ts).
  idle_interval(): number {
    const deadline = next_deadline(this);
    return deadline === null ? this.settings.interval : Math.max(1, Math.min(this.settings.interval, deadline - this.now()));
  }

  // How soon a busy deployment is polled again: every health_period while a guarded switch may await confirmation.
  poll_interval(): number {
    const job = this.running_job();
    if (job !== null && watch_token(job.command) !== null) return Math.min(this.settings.job_poll, this.settings.health_period);
    return this.settings.job_poll;
  }

  // Why an action cannot run now, or null when it can.
  action_refusal(action: ActionId): string | null {
    return action_refusal(this, action);
  }

  // Why the evaluation's revision disagrees with what the deployment's pin or the flake's own host says, or null when nothing independent disagrees.
  revision_refusal(evaluation: Evaluation = this.evaluation()): string | null {
    return revision_refusal(this, evaluation);
  }

  // The deployment's target revision and its evaluations per revision.
  evaluations(limit = 20): DeploymentEvaluations {
    return evaluations_view(this, limit);
  }

  // What the deployment's target revision has come to: its evaluation, the builds of its system and the caches holding it.
  target(): DeploymentTarget {
    return { ...target_view(this), host: host_view(this) };
  }

  // The switches of the deployment's host, the latest first.
  host_deployments(limit = 20): HostDeploymentView[] {
    return this.store.host_deployments(this.id, limit);
  }

  due_for_evaluation(): boolean {
    return due_for_evaluation(this);
  }

  // Whether the deployment waits on a fresh evaluation before its drift can be trusted.
  sync_pending(): boolean {
    return sync_pending(this);
  }

  // The first daily job whose latest slot is newer than the one last handled.
  scheduled_due(): { kind: ScheduledKind; slot: number } | null {
    return scheduled_due(this);
  }

  // ── Pin ──────────────────────────────────────────────────────────────────

  // Why this pin cannot be set, or null when it can.
  pin_refusal(pin: string | null): string | null {
    return pin_refusal(this.settings, pin);
  }

  // Sets the pin, or with reset goes back to the settings' pin, then evaluates afresh on the next cycle.
  set_pin(pin: string | null, reset = false): Promise<ActionOutcome> {
    return this.serial(async () => {
      const refusal = reset ? null : this.pin_refusal(pin);
      if (refusal !== null) return { ok: false, message: refusal, job_id: null };
      const evaluation = this.evaluation();
      if (reset) delete evaluation.pin_override;
      else evaluation.pin_override = pin;
      this.store.save_evaluation(this.id, evaluation);
      this.force_eval = true;
      const now_pinned = this.pin();
      const message = now_pinned === null ? "Following the branch head" : `Pinned at ${now_pinned}`;
      this.store.add_event(this.id, this.now(), "info", reset ? `${message}, as the settings say` : message);
      return { ok: true, message, job_id: null };
    });
  }

  // ── Automatic switch attempts ────────────────────────────────────────────

  // Forgets the automatic switch's attempts at the target's system, so it switches there again as after a new target.
  clear_switch_attempts(by: string): Promise<ActionOutcome> {
    return this.serial(async () => {
      const evaluation = this.evaluation();
      if (evaluation.target === null) return { ok: false, message: "The deployment has no evaluated target yet", job_id: null };
      clear_switch_attempts(this, evaluation, evaluation.target);
      this.store.save_evaluation(this.id, evaluation);
      this.store.add_event(this.id, this.now(), "info", `${by} cleared the automatic switch's attempts at ${evaluation.target}`);
      return { ok: true, message: "Cleared; the host is switched to the target automatically again", job_id: null };
    });
  }

  // ── Cycle ────────────────────────────────────────────────────────────────

  // Runs one cycle, doing the first step of the state machine above that applies; asked for by a person, it evaluates
  // unless an evaluation is already running.
  cycle(options: { force_eval?: boolean } = {}): Promise<void> {
    return this.serial(async () => {
      try {
        await this.step(options);
      } finally {
        settle_host_deployments(this);
      }
    });
  }

  private async step(options: { force_eval?: boolean }): Promise<void> {
    await thaw_once(this.store, this.agents);
    if (options.force_eval && this.running_evaluation() === null) this.request_evaluation();
    await supersede_jobs(this);
    const job = this.running_job();
    if (job !== null) {
      await this.poll_job(job);
      // A check the cache finished while the job runs reaches the page now, not once the job ends; and a new revision is
      // evaluated beside a Build or a waiting switch, which superseding then judges against it.
      const running = this.running_job();
      if (running !== null && (cache_check_unread(this) || this.evaluates_beside(running))) await probe_cycle(this);
      await supersede_jobs(this);
      return;
    }
    const due = scheduled_due(this);
    if (due !== null) return launch_scheduled(this, due.kind, due.slot);
    const switching = await probe_cycle(this);
    // The target revision's system, once evaluated, is built where the deployment builds unless it is already.
    if (await resolve_build_absence(this)) return;
    // A host behind its target revision switches once nothing holds it; while held for timing/staging, pre-fetch from cache.
    if (switching?.state === "due") await launch_auto_switch(this, switching);
    else if (switching?.state === "held") await prefetch_held_switch(this);
  }

  // Whether the evaluation steps beside the running job: a Build, a switch still waiting on its build or push, or one
  // whose own run is still in its build phase, while an evaluation of the target revision runs or is absent. A switch
  // past its build phase, an update, a rollback or a collection waits until it ends, as before.
  private evaluates_beside(job: Job): boolean {
    const building = job.kind === "build" || this.evaluation().switch_wait?.job_id === job.id || (is_switch_kind(job.kind) && still_building(this.store, job));
    if (!building) return false;
    if (this.store.running_job(this.id, ["eval"]) !== null) return true;
    return revision_driven(this) && this.evaluating_cache() === null && target_absent(this);
  }

  // ── Actions ──────────────────────────────────────────────────────────────

  // Runs an action, naming in the job what started it, such as a person or a fleet run, and the job it follows on from,
  // such as the fleet run's job a newer revision superseded.
  act(action: ActionId, trigger = "manual", parent_job_id: number | null = null): Promise<ActionOutcome> {
    return this.serial(async () => {
      const refusal = this.action_refusal(action);
      const mismatch = is_switch_kind(action) ? this.revision_refusal() : null;
      if (refusal !== null && refusal === mismatch) {
        ask_about_revision(this, mismatch);
        return { ok: false, message: `${mismatch}; evaluating again before switching`, job_id: null };
      }
      if (refusal !== null) return { ok: false, message: refusal, job_id: null };
      if (action === "reboot") return this.host === null ? { ok: false, message: "No host to reboot", job_id: null } : this.host.act("reboot", trigger);
      return this.holding_host(() => this.start_action(action, trigger, parent_job_id));
    });
  }

  // Starts an action the checks allowed.
  private async start_action(action: Exclude<ActionId, "reboot">, trigger: string, parent_job_id: number | null): Promise<ActionOutcome> {
    const building = waiting_build(this);
    // A Build asked for while a switch builds first is that build, and the switch goes on.
    if (action === "build" && building !== null) return { ok: true, message: `Build already running, job #${building}`, job_id: building };
    preempt_wait(this, action, building);
    let operation = operation_for(this, action);
    let known: KnownTarget | null = null;
    if (is_switch_kind(action)) {
      const waiting = await wait_for_dependencies(this, action, operation, trigger, building, parent_job_id);
      if (waiting !== null) return waiting;
      known = await known_target(this);
      if (known !== null) operation = known_target_operation(this, action, known);
    }
    if (action === "build") {
      const held = hold_build(this, trigger);
      if (held !== null) return { ok: true, message: `Build waits: ${held.blocker}; it starts once that ends`, job_id: held.job_id };
    }
    const launched = await launch_guarded(this, action, operation, trigger, true, parent_job_id);
    if (launched.job_id === null) {
      const job_id = record_failed_launch(this, action, operation, trigger, launched.error, parent_job_id);
      return { ok: false, message: `Could not start the ${job_noun(action)}: ${launched.error}`, job_id };
    }
    if (known !== null) this.store.append_output(launched.job_id, known_target_note(known));
    return { ok: true, message: `${capitalise(job_noun(action))} started`, job_id: launched.job_id };
  }

  // Ends a held Build, or a switch still waiting on its build or push, before its run starts, answering null when the
  // job is neither; a waiting switch's running build is stopped with it, as it was started for that switch.
  stop_before_start(job_id: number, by: string): Promise<{ ok: boolean; message: string; job_id: number } | null> {
    return this.serial(async () => {
      if (this.store.job(job_id)?.state !== "running") return null;
      const held = this.evaluation().held_build === job_id;
      const waiting = this.evaluation().switch_wait;
      if (!held && waiting?.job_id !== job_id) return null;
      const kind = this.store.job(job_id)!.kind;
      const step = held ? null : waiting_build(this);
      if (held) release_held_build(this);
      else save_wait(this, null);
      // Its build no longer waits, so it keeps no lower-priority build from a free slot.
      build_host_gate.forget(deployment_waiter_key(this.id));
      const reason = `${by} stopped it before it started`;
      this.store.append_output(job_id, `${reason}\n`);
      this.store.finish_job(job_id, "stopped", null, reason, this.now());
      this.store.add_event(this.id, this.now(), "warning", `${by} stopped job #${job_id} (${kind}) before it started`);
      if (!held) note_switch_end(this, kind, reason);
      if (step === null) return { ok: true, message: `Stopped job #${job_id}`, job_id };
      const stopped = await stop_job(this.store, this.agents, step, by, this.now);
      const note = stopped.ok ? `, and its build #${step}` : `; its build #${step} could not be stopped: ${stopped.message}`;
      return { ok: true, message: `Stopped job #${job_id}${note}`, job_id };
    });
  }

  // Starts a held Build, or a switch waiting to build, now, freezing what else evaluates or builds on its build host
  // until it ends (see deployment/force_start.ts); answers null when the job is neither.
  force_start(job_id: number, by: string): Promise<ActionOutcome | null> {
    return this.serial(() => force_start(this, job_id, by));
  }

  // ── Reads from the host ──────────────────────────────────────────────────

  // Compares the running closure with the flake's, running the diff unless the last one compared the same two.
  diff(force: boolean, trigger = "manual"): Promise<DiffOutcome> {
    return this.serial(() => reads.compute_diff(this, force, trigger));
  }

  // Reads every generation of the host's system profile.
  generations(): Promise<{ generations: Generation[]; error: string | null }> {
    return reads.generations(this);
  }

  // The closure size of each system generation, newest first, leaving out any nix could not size.
  generation_sizes(): Promise<{ sizes: GenerationSize[]; error: string | null }> {
    return reads.generation_sizes(this);
  }

  // Activates an earlier generation of the system profile, recording why.
  roll_back(generation: number, reason: string, trigger = "manual"): Promise<ActionOutcome> {
    return this.serial(async () => {
      if (this.running_job() !== null) return { ok: false, message: "A job is already running for this deployment", job_id: null };
      const collecting = this.host?.collection_refusal() ?? null;
      if (collecting !== null) return { ok: false, message: collecting, job_id: null };
      return this.holding_host(() => reads.start_roll_back(this, generation, reason, trigger));
    });
  }

  // Reads the dependency graph of the running closure, the flake's, or a generation's.
  closure(selector: { which?: "current" | "target"; generation?: number }): Promise<{ tree: ClosureTree | null; error: string | null }> {
    return reads.closure(this, selector);
  }
}
