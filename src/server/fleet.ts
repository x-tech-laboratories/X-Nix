// Fleet runs: one action on many deployments at once, picked by name glob or @tag, with a cap on how many run together.
//
// A run is kept whole in the store and advanced every few seconds, so it carries on after a restart of the server. Each
// deployment's part is an ordinary job, started with the fleet run named as its trigger and followed by the
// deployment's own cycle; the run only reads how each job ended. A staged run goes through its stages in order, each
// stage a selector such as "@canary": a staged switch waits for each host to read as in sync against a fresh evaluation
// before the next starts, and the first failure stops the rollout. Between stages the run can hold: the finished stage
// soaks, failing a host that turns failed or drifts, and the next waits for an admin's approval when the run needs one.
// A host whose Build or switch a newer revision superseded is tried again at that revision within the run, and its
// stage is not finished until that try is.
// With auto_switch_staged, the fleet's stages also order automatic switches: a deployment of a later stage switches by
// itself only once every automatically switching deployment of each earlier stage runs the same flake revision in sync
// and has for the soak, and holds while one of them failed to switch to it.

// ── Imports ──────────────────────────────────────────────────────────────────

import { format_duration, parse_duration } from "@x-tech-laboratories/x-app/durations";

import type { DeploymentSettings, FleetSettings } from "./config.ts";
import type { AutoSwitchHold, Deployment } from "./deployment.ts";
import { local_path, short_revision } from "./nixos/flake.ts";
import { switch_verdict } from "./nixos/switch.ts";
import type { Job, Store } from "./store.ts";
import { command_marker_token } from "../shared/operations.ts";

// ── Shapes ───────────────────────────────────────────────────────────────────

export { fleet_action_ids, type FleetActionId } from "../shared/action_ids.ts";
import type { FleetHostState, FleetHost, StageGate, FleetRun, FleetOutcome } from "../shared/api_types.ts";
import type { NixRouteArguments } from "../shared/route_types.ts";
export type { FleetHostState, FleetRunState, FleetHost, StageGate, FleetRun, FleetOutcome } from "../shared/api_types.ts";

// A fleet run asked for, as the route table's schema for start_fleet_run lets it through.
export type FleetRequest = NixRouteArguments<"start_fleet_run">["Body"];

export interface FleetOptions {
  store: Store;
  settings: FleetSettings;
  // Asks the deployment's cycle to come soon, so a started job or a switch's evaluation is followed quickly.
  poke?: (deployment: Deployment) => void;
  // Stops a running job, for a stop that also ends the jobs already running; such a stop is refused without it.
  // A guarded switch past its activation answers with rolling_back set, as its watchdog was told to roll back instead.
  stop_job?: (job_id: number, by: string) => Promise<{ ok: boolean; message: string; rolling_back?: boolean }>;
  // The time in seconds, which tests set.
  now?: () => number;
}

const advance_interval_in_milliseconds = 5000;

const active_states = new Set<FleetHostState>(["running", "verifying"]);

// ── Selectors ────────────────────────────────────────────────────────────────

// The longest selector a request may give, in characters.
export const max_selector_length = 1000;

// The most terms one selector may hold, and the most stage selectors a staged run may name.
export const max_selector_terms = 100;

// The terms of a selector, split on spaces and commas, such as "web-* @canary".
function selector_terms(selector: string): string[] {
  return selector.split(/[\s,]+/).filter(Boolean);
}

// Why a selector from a request is refused, or null when it is within the limits.
export function selector_problem(selector: string): string | null {
  if (selector.length > max_selector_length) return `A selector may be at most ${max_selector_length} characters long`;
  if (selector_terms(selector).length > max_selector_terms) return `A selector may hold at most ${max_selector_terms} terms`;
  return null;
}

// Characters a wildcard does not stand for, the line terminators, as a regular expression's dot never matched them.
const line_terminators = new Set(["\n", "\r", "\u2028", "\u2029"]);

// Whether a glob matches the whole text, case-sensitively, `*` standing for any run of characters and `?` for one, in time bounded by the product of their lengths.
export function glob_matches(glob: string, text: string): boolean {
  let glob_index = 0;
  let text_index = 0;
  // The position just past the last `*` seen, and the text position it was last tried from.
  let star_index = -1;
  let star_text_index = 0;
  while (text_index < text.length) {
    const wanted = glob_index < glob.length ? glob.charAt(glob_index) : null;
    const character = text.charAt(text_index);
    const one_fits = wanted === "?" ? !line_terminators.has(character) : wanted !== "*" && wanted === character;
    if (one_fits) {
      glob_index++;
      text_index++;
    } else if (wanted === "*") {
      star_index = ++glob_index;
      star_text_index = text_index;
    } else if (star_index !== -1 && !line_terminators.has(text.charAt(star_text_index))) {
      glob_index = star_index;
      text_index = ++star_text_index;
    } else {
      return false;
    }
  }
  while (glob_index < glob.length && glob[glob_index] === "*") glob_index++;
  return glob_index === glob.length;
}

// Whether one term picks the deployment: @tag by its tags, anything else as a glob on its id or name.
export function term_matches(term: string, settings: Pick<DeploymentSettings, "id" | "name" | "tags">): boolean {
  if (term.startsWith("@")) return settings.tags.includes(term.slice(1));
  return glob_matches(term, settings.id) || glob_matches(term, settings.name);
}

export function selector_matches(selector: string, settings: Pick<DeploymentSettings, "id" | "name" | "tags">): boolean {
  return selector_terms(selector).some((term) => term_matches(term, settings));
}

// The index of the first stage whose selector picks the deployment, or null when no stage names it.
function first_stage(stages: string[], settings: Pick<DeploymentSettings, "id" | "name" | "tags">): number | null {
  const found = stages.findIndex((stage) => selector_matches(stage, settings));
  return found === -1 ? null : found;
}

// ── Fleet ────────────────────────────────────────────────────────────────────

export class Fleet {
  // Replaced as a whole when the config is read again.
  settings: FleetSettings;
  private readonly deployments: Map<string, Deployment>;
  private readonly store: Store;
  private readonly poke: (deployment: Deployment) => void;
  private readonly stop_job: FleetOptions["stop_job"];
  private readonly now: () => number;
  private timer: NodeJS.Timeout | undefined;
  // Advances run one at a time.
  private queue: Promise<unknown> = Promise.resolve();

  constructor(deployments: Map<string, Deployment>, options: FleetOptions) {
    this.deployments = deployments;
    this.store = options.store;
    this.settings = options.settings;
    this.poke = options.poke ?? (() => {});
    this.stop_job = options.stop_job;
    this.now = options.now ?? (() => Math.floor(Date.now() / 1000));
  }

  // The deployments a selector picks, in the config's order.
  select(selector: string): Deployment[] {
    return [...this.deployments.values()].filter((deployment) => selector_matches(selector, deployment.settings));
  }

  // Why a selector from a request is refused, or null when it may be used.
  selector_problem(selector: string): string | null {
    return selector_problem(selector);
  }

  // Every tag any deployment has, sorted.
  tags(): string[] {
    return [...new Set([...this.deployments.values()].flatMap((deployment) => deployment.settings.tags))].sort();
  }

  runs(limit = 20): FleetRun[] {
    return this.store.fleet_runs<FleetRun>({ limit });
  }

  run(id: number): FleetRun | null {
    return this.store.fleet_run<FleetRun>(id);
  }

  // ── Starting ─────────────────────────────────────────────────────────────

  // Checks the request, keeps the new run and starts its first hosts.
  async start(request: FleetRequest, started_by = "manual"): Promise<FleetOutcome> {
    const refuse = (message: string): FleetOutcome => ({ ok: false, message, run: null });
    const { action } = request;
    let picked: Deployment[];
    let selector: string;
    if (request.ids !== undefined) {
      const unknown = request.ids.find((id) => !this.deployments.has(id));
      if (unknown !== undefined) return refuse(`No deployment named '${unknown}'`);
      const ids = new Set(request.ids);
      picked = [...this.deployments.values()].filter((deployment) => ids.has(deployment.id));
      selector = picked.map((deployment) => deployment.id).join(" ");
    } else if (request.selector !== undefined && request.selector.trim() !== "") {
      selector = request.selector.trim();
      const problem = selector_problem(selector);
      if (problem !== null) return refuse(problem);
      picked = this.select(selector);
    } else {
      return refuse("Pick deployments with a selector such as \"web-* @canary\", or a list of ids");
    }
    if (picked.length === 0) return refuse(`No deployment matches ${selector}`);
    const parallel = request.parallel ?? this.settings.parallel;
    const staged = request.staged === true;
    let stages: string[] = [];
    if (staged) {
      if ((request.stages?.length ?? 0) > max_selector_terms) return refuse(`A run may name at most ${max_selector_terms} stages`);
      const stage_problem = (request.stages ?? []).map(selector_problem).find((problem) => problem !== null);
      if (stage_problem !== undefined) return refuse(stage_problem);
      stages = (request.stages ?? this.settings.stages).map((stage) => stage.trim()).filter(Boolean);
    }
    const soak = soak_of(request.soak, this.settings.soak);
    if (soak === null) return refuse("`soak` must be a duration such as \"15m\", or a number of seconds");
    const approve = request.approve ?? this.settings.approve_stages;

    const now = this.now();
    const hosts = picked.map((deployment, index): FleetHost => ({
      deployment_id: deployment.id, name: deployment.settings.name, stage: staged ? stage_of(deployment, stages, index) : 0, state: "queued",
      job_id: null, message: null, started_epoch: null, verify_since_epoch: null, finished_epoch: null,
    }));
    // With no stage selectors, every host is its own stage, one after another.
    if (staged && stages.length === 0) stages = picked.map((deployment) => deployment.id);
    else if (staged && hosts.some((host) => host.stage === stages.length)) stages = [...stages, "the rest"];
    const run: Omit<FleetRun, "id"> = {
      action, selector, staged, stages, parallel, state: "running", current_stage: Math.min(...hosts.map((host) => host.stage)), stop_requested: false,
      soak: staged ? soak : 0, approve: staged && approve, gate: null, started_by, started_epoch: now, finished_epoch: null, message: null, hosts,
    };
    const id = this.store.create_fleet_run("running", run);
    for (const deployment of picked) this.store.add_event(deployment.id, now, "info", `Fleet run #${id} queued by ${started_by}: ${action}`);
    await this.advance();
    return { ok: true, message: `Fleet run #${id} started on ${picked.length} deployment${picked.length === 1 ? "" : "s"}`, run: this.run(id) };
  }

  // Skips every host not yet started; the run ends once those already running have, or, with jobs, stops their jobs too.
  stop(id: number, options: { jobs?: boolean; by?: string } = {}): Promise<FleetOutcome> {
    return this.serial(async () => {
      const run = this.run(id);
      if (run === null) return { ok: false, message: `No fleet run #${id}`, run: null };
      if (run.state !== "running") return { ok: false, message: `Fleet run #${id} has already ended`, run };
      if (options.jobs === true && this.stop_job === undefined) return { ok: false, message: "This server cannot stop jobs", run };
      run.stop_requested = true;
      const notes = options.jobs === true ? await this.stop_running_jobs(run, options.by ?? "manual") : { failures: [], rolling_back: [] };
      await this.advance_run(run);
      const message = options.jobs === true ? `Fleet run #${id} is stopping, with its running jobs` : `Fleet run #${id} is stopping`;
      return { ok: notes.failures.length === 0, message: [message, ...notes.rolling_back, ...notes.failures].join("; "), run: this.run(id) };
    });
  }

  // Stops the job of every host still running, all at once, and answers with why any could not be stopped and which
  // guarded switches roll back instead; a held Build or a switch still waiting on its build ends there, before it has a run.
  private async stop_running_jobs(run: FleetRun, by: string): Promise<{ failures: string[]; rolling_back: string[] }> {
    const running = run.hosts.filter((host) => host.state === "running" && host.job_id !== null);
    const stop = async (host: FleetHost) => {
      const held = await this.deployments.get(host.deployment_id)?.stop_before_start(host.job_id!, by);
      return held ?? this.stop_job!(host.job_id!, by);
    };
    const outcomes = await Promise.all(running.map(async (host) => ({ host, outcome: await stop(host) })));
    const failures: string[] = [];
    const rolling_back: string[] = [];
    for (const { host, outcome } of outcomes) {
      if (!outcome.ok) {
        failures.push(`${host.name}: ${outcome.message}`);
        continue;
      }
      if ("rolling_back" in outcome && outcome.rolling_back === true) rolling_back.push(`${host.name}: ${outcome.message}`);
      run.stopped_jobs = [...(run.stopped_jobs ?? []), host.job_id!];
      const deployment = this.deployments.get(host.deployment_id);
      if (deployment !== undefined) this.poke(deployment);
    }
    return { failures, rolling_back };
  }

  // Lets a run held for approval start its next stage, once any soak still running has passed.
  approve(id: number, approved_by = "manual"): Promise<FleetOutcome> {
    return this.serial(async () => {
      const run = this.run(id);
      if (run === null) return { ok: false, message: `No fleet run #${id}`, run: null };
      const gate = run.gate ?? null;
      if (run.state !== "running" || gate === null || gate.approved) return { ok: false, message: `Fleet run #${id} is not waiting for approval`, run };
      run.gate = { ...gate, approved: true, approved_by };
      for (const host of run.hosts) if (host.stage === gate.stage) this.store.add_event(host.deployment_id, this.now(), "info", `Fleet run #${id}: ${approved_by} approved the next stage`);
      await this.advance_run(run);
      return { ok: true, message: `Fleet run #${id} may start its next stage`, run: this.run(id) };
    });
  }

  // ── Staged automatic switches ────────────────────────────────────────────

  // Why the deployment's automatic switch to this revision waits on an earlier stage, or null when it need not. A wait
  // for an earlier stage's soak names when the soak ends, so the deployment's timer wakes for it.
  auto_switch_hold(deployment: Deployment, revision: string | null): AutoSwitchHold | null {
    const stages = this.settings.stages;
    const stage = this.staged_stage(deployment);
    if (stage === null || stage === 0) return null;
    const earlier = this.staged_deployments().flatMap(({ other, other_stage }) =>
      other.id !== deployment.id && other.settings.flake === deployment.settings.flake && other_stage < stage ? [{ other, other_stage }] : [],
    ).sort((first, second) => first.other_stage - second.other_stage);
    if (earlier.length === 0) return null;
    if (revision === null) return { level: "info", text: "the evaluation names no flake revision to match with the earlier stages" };
    const now = this.now();
    const at = short_revision(revision);
    for (const { other, other_stage } of earlier) {
      const label = `${other.settings.name} of stage ${other_stage + 1} (${stages[other_stage]})`;
      const evaluation = other.evaluation();
      const failure = evaluation.switch_failure;
      if (failure !== undefined && failure.revision === revision) return { level: "warning", text: `${label} failed to switch to ${at}: ${failure.reason}` };
      const in_sync = evaluation.in_sync;
      if (in_sync === undefined || in_sync.revision !== revision) return { level: "info", text: `waiting for ${label} to switch to ${at}` };
      const reading = other.reading();
      if (reading?.status === "failed") {
        const reason = reading.messages.find((message) => message.level === "error")?.text;
        return { level: "warning", text: `${label} reads failed at ${at}${reason === undefined ? "" : `: ${reason}`}` };
      }
      const soaked = now - in_sync.since_epoch;
      if (soaked < this.settings.soak) {
        return { level: "info", text: `waiting for ${label} to soak at ${at} for ${format_duration(this.settings.soak - soaked)} more`, until_epoch: in_sync.since_epoch + this.settings.soak };
      }
    }
    return null;
  }

  // The deployments of later stages whose automatic switches wait on this deployment: those following the same flake
  // by themselves at a stage after its own. None when the deployment's own switches are not staged.
  later_stages(deployment: Deployment): Deployment[] {
    const stage = this.staged_stage(deployment);
    if (stage === null) return [];
    return this.staged_deployments().flatMap(({ other, other_stage }) =>
      other.id !== deployment.id && other.settings.flake === deployment.settings.flake && other_stage > stage ? [other] : [],
    );
  }

  // The deployment's stage when its automatic switches are ordered by the stages, or null when they are not.
  private staged_stage(deployment: Deployment): number | null {
    if (!this.settings.auto_switch_staged || local_path(deployment.settings.flake) !== null) return null;
    // A pinned deployment switches to its pin, which the earlier stages, following the branch head, may never reach.
    if (deployment.pin() !== null) return null;
    return first_stage(this.settings.stages, deployment.settings);
  }

  // Every deployment whose automatic switches the stages order: it switches by itself, follows a remote flake without a
  // pin, and a stage names it. Only deployments of the same flake can switch to the same revision first.
  private staged_deployments(): { other: Deployment; other_stage: number }[] {
    return [...this.deployments.values()].flatMap((other) => {
      const other_stage = other.settings.auto_switch ? this.staged_stage(other) : null;
      return other_stage === null ? [] : [{ other, other_stage }];
    });
  }

  // ── Advancing ────────────────────────────────────────────────────────────

  private advancing = false;

  start_timer(): void {
    this.timer = setInterval(() => {
      if (this.advancing) return;
      this.advancing = true;
      void this.advance().catch(() => {}).finally(() => {
        this.advancing = false;
      });
    }, advance_interval_in_milliseconds);
    this.timer.unref();
  }

  stop_timer(): void {
    clearInterval(this.timer);
  }

  // Moves every running fleet run along: notes the jobs that ended, then starts the next hosts.
  advance(): Promise<void> {
    return this.serial(async () => {
      for (const run of this.store.fleet_runs<FleetRun>({ state: "running", limit: 1000 })) await this.advance_run(run);
    });
  }

  private serial<Answer>(work: () => Promise<Answer>): Promise<Answer> {
    const next = this.queue.then(work, work);
    this.queue = next.catch(() => {});
    return next;
  }

  private async advance_run(run: FleetRun): Promise<void> {
    const now = this.now();
    for (const host of run.hosts) {
      if (host.state === "running") this.follow_host(run, host, now);
      if (host.state === "verifying") this.verify_host(host, now);
    }
    if (run.gate) this.watch_soak(run, run.gate, now);
    const halted = run.stop_requested || (run.staged && run.hosts.some((host) => host.state === "failed"));
    if (halted) {
      const reason = run.stop_requested ? "Stopped before it started" : "Skipped: an earlier stage failed";
      for (const host of run.hosts) if (host.state === "queued") this.finish_host(host, "skipped", reason, now);
    }
    if (run.staged) run.current_stage = this.next_stage(run, now);

    // The free slots are filled at once rather than host after host, so a stage of many hosts starts together; a start
    // that fails leaves its slot for the next round, and in a staged run a failure starts no more.
    for (;;) {
      if (run.staged && run.hosts.some((candidate) => candidate.state === "failed")) break;
      const free = run.parallel - run.hosts.filter((host) => active_states.has(host.state)).length;
      const next = run.hosts.filter((host) => host.state === "queued" && host.stage === run.current_stage && this.retry_ready(host, now)).slice(0, Math.max(0, free));
      if (next.length === 0) break;
      await Promise.all(next.map((host) => this.start_host(run, host)));
    }

    if (!run.hosts.some((host) => host.state === "queued" || active_states.has(host.state))) this.finish_run(run, now);
    this.store.save_fleet_run(run.id, run.state, run);
  }

  // The stage to work on: the current one until none of its hosts is left to finish and its gate opens, then the next that has hosts.
  private next_stage(run: FleetRun, now: number): number {
    const unfinished = (stage: number) => run.hosts.some((host) => host.stage === stage && (host.state === "queued" || active_states.has(host.state)));
    if (unfinished(run.current_stage)) return run.current_stage;
    const later = run.hosts.filter((host) => host.stage > run.current_stage && host.state === "queued").map((host) => host.stage);
    if (later.length === 0 || !this.gate_open(run, now)) return run.current_stage;
    return Math.min(...later);
  }

  // Whether the finished current stage lets the next start: once it has soaked, and been approved when the run needs it.
  private gate_open(run: FleetRun, now: number): boolean {
    const soak = run.soak ?? 0;
    const approve = run.approve ?? false;
    if (soak === 0 && !approve) return true;
    if (run.gate?.stage !== run.current_stage) {
      run.gate = { stage: run.current_stage, soak_until_epoch: now + soak, approved: !approve, approved_by: null };
    }
    const gate = run.gate;
    const next = run.current_stage + 2;
    if (now < gate.soak_until_epoch) {
      run.message = `Stage ${run.current_stage + 1} is soaking for ${format_duration(gate.soak_until_epoch - now)} before stage ${next}`;
      return false;
    }
    if (!gate.approved) {
      run.message = `Stage ${next} waits for approval`;
      return false;
    }
    run.gate = null;
    run.message = null;
    return true;
  }

  // Fails a host of the held stage whose status turns failed, or a switched host that drifts from the flake again.
  private watch_soak(run: FleetRun, gate: StageGate, now: number): void {
    for (const host of run.hosts) {
      if (host.stage !== gate.stage || host.state !== "succeeded") continue;
      const reading = this.deployments.get(host.deployment_id)?.reading() ?? null;
      if (reading === null || reading.checked_epoch < (host.finished_epoch ?? now)) continue;
      if (reading.status === "failed") {
        const reason = reading.messages.find((message) => message.level === "error")?.text;
        this.finish_host(host, "failed", reason ? `Failed while its stage soaked: ${reason}` : "Failed while its stage soaked", now);
      } else if (run.action === "switch" && reading.up_to_date === false) {
        this.finish_host(host, "failed", "Drifted from the flake while its stage soaked", now);
      }
    }
  }

  private async start_host(run: FleetRun, host: FleetHost): Promise<void> {
    const now = this.now();
    const deployment = this.deployments.get(host.deployment_id);
    if (deployment === undefined) return this.finish_host(host, "failed", "No longer in the config", now);
    host.started_epoch = now;
    host.finished_epoch = null;
    const outcome = await deployment.act(run.action, `fleet #${run.id}`, host.superseded_jobs?.at(-1) ?? null);
    host.job_id = outcome.job_id;
    if (!outcome.ok) return this.finish_host(host, "failed", outcome.message, this.now());
    // A reboot is a command that has already ended, not a job to follow.
    if (run.action === "reboot") return this.finish_host(host, "succeeded", outcome.message, this.now());
    host.state = "running";
    host.message = outcome.message;
    this.poke(deployment);
  }

  private follow_host(run: FleetRun, host: FleetHost, now: number): void {
    const job = host.job_id === null ? null : this.store.job(host.job_id);
    if (job === null) return this.finish_host(host, "failed", "Its job is gone from the history", now);
    if (job.state === "running") {
      host.message = job.progress;
      return;
    }
    // A job a person stopped, through the run or on its own page, did not fail: the host is skipped.
    if (job.state === "stopped") return this.finish_host(host, "skipped", job.error ?? "Stopped", now);
    // A Build or a switch still building that newer work superseded did not fail: the host is tried again at the
    // new revision in this run, before its stage counts as finished.
    if (job.state === "superseded") return this.retry_superseded(host, job, now);
    if (job.state === "failed") return this.finish_host(host, "failed", job.error ?? "The job failed", now);
    const outcome = run.action === "switch" ? switch_verdict(job.output, command_marker_token(job.command)).outcome : null;
    // A switch whose checks failed with nothing to roll back failed, even from an agent that still ended it well.
    if (outcome?.kind === "unchanged") return this.finish_host(host, "failed", `Nothing was rolled back, as the system had not changed: ${outcome.reason}`, now);
    if (outcome?.kind === "deferred") return this.finish_host(host, "succeeded", `Set for the next boot: ${outcome.reason}`, now);
    if (!(run.staged && run.action === "switch")) return this.finish_host(host, "succeeded", "Finished", now);
    host.state = "verifying";
    host.verify_since_epoch = job.finished_epoch ?? now;
    host.message = "Switched; waiting for a fresh evaluation to read as in sync";
    const deployment = this.deployments.get(host.deployment_id);
    if (deployment !== undefined) {
      deployment.request_evaluation();
      this.poke(deployment);
    }
  }

  // Queues a host whose job a newer revision superseded to be tried again at that revision, as one more job naming the
  // superseded one as its parent. Each try takes the revision the deployment targets when it starts; one superseded
  // again is tried again. max_supersede_delay bounds the tries, as once newer revisions have superseded a kind of job
  // for that long, the next one runs to its end (supersede.ts).
  private retry_superseded(host: FleetHost, job: Job, now: number): void {
    host.superseded_jobs = [...(host.superseded_jobs ?? []), job.id];
    host.state = "queued";
    host.job_id = null;
    host.verify_since_epoch = null;
    host.message = `${job.error ?? "Superseded"}; trying again at the new revision`;
    host.finished_epoch = now;
    this.store.add_event(host.deployment_id, now, "info", `Fleet run: job #${job.id} was superseded by a newer revision; trying again at it`);
  }

  // Whether a queued host may start: at once, or for one tried again after a newer revision superseded its job, once its
  // deployment has evaluated past that job's revision, or after sync_timeout so a stalled evaluation holds nothing forever.
  private retry_ready(host: FleetHost, now: number): boolean {
    const superseded = host.superseded_jobs?.at(-1);
    if (superseded === undefined) return true;
    const deployment = this.deployments.get(host.deployment_id);
    const job = this.store.job(superseded);
    if (deployment === undefined || job === null || job.revision_id === null) return true;
    if (now - (host.finished_epoch ?? now) >= this.settings.sync_timeout) return true;
    const revision = this.store.revision(job.revision_id);
    return revision === null || deployment.evaluation().flake_revision !== revision.commit;
  }

  // A switched host passes once an evaluation since the switch reads as in sync, and fails on drift or after sync_timeout.
  private verify_host(host: FleetHost, now: number): void {
    const deployment = this.deployments.get(host.deployment_id);
    if (deployment === undefined) return this.finish_host(host, "failed", "No longer in the config", now);
    const since = host.verify_since_epoch ?? now;
    const evaluation = deployment.evaluation();
    const reading = deployment.reading();
    // An evaluation folded in the same second as the switch ended may have been judged against the old closure.
    const fresh = evaluation.evaluated_epoch !== null && evaluation.evaluated_epoch > since && deployment.running_evaluation() === null
      && reading !== null && reading.checked_epoch >= evaluation.evaluated_epoch;
    if (fresh && evaluation.eval_error !== null) return this.finish_host(host, "failed", `The evaluation after the switch failed: ${evaluation.eval_error}`, now);
    if (fresh && reading.up_to_date === true) return this.finish_host(host, "succeeded", "Switched and in sync", now);
    if (fresh && reading.up_to_date === false) return this.finish_host(host, "failed", "Still drifting from the flake after the switch", now);
    if (now - since > this.settings.sync_timeout) {
      return this.finish_host(host, "failed", `Did not read as in sync within ${format_duration(this.settings.sync_timeout)} of the switch`, now);
    }
  }

  private finish_host(host: FleetHost, state: "succeeded" | "failed" | "skipped", message: string, now: number): void {
    host.state = state;
    host.message = message;
    host.finished_epoch = now;
  }

  private finish_run(run: FleetRun, now: number): void {
    const count = (state: FleetHostState) => run.hosts.filter((host) => host.state === state).length;
    const failed = count("failed");
    // With no failure, a host is skipped only as a person stopped the run or its job, so the run reads as stopped.
    run.state = failed > 0 ? "failed" : count("skipped") > 0 ? "stopped" : "succeeded";
    run.finished_epoch = now;
    run.message = [`${count("succeeded")} succeeded`, failed > 0 && `${failed} failed`, count("skipped") > 0 && `${count("skipped")} skipped`].filter(Boolean).join(", ");
    for (const host of run.hosts) {
      if (host.state === "skipped") continue;
      const level = host.state === "failed" ? "error" : "info";
      this.store.add_event(host.deployment_id, now, level, `Fleet run #${run.id} ${run.action}: ${host.message ?? host.state}`);
    }
  }
}

// ── Helpers ──────────────────────────────────────────────────────────────────

// A run's soak in seconds: a duration such as "15m", a number of seconds, the settings' when absent, or null when malformed.
function soak_of(value: string | number | undefined, fallback: number): number | null {
  if (value === undefined || value === "") return fallback;
  if (typeof value === "number") return Number.isFinite(value) && value >= 0 ? Math.floor(value) : null;
  try {
    return parse_duration(value, "soak");
  } catch {
    // A soak that is not a duration reads as none.
    return null;
  }
}

// The index of the first stage whose selector picks the deployment, or one past the last for a host no stage names.
function stage_of(deployment: Deployment, stages: string[], index: number): number {
  if (stages.length === 0) return index;
  return first_stage(stages, deployment.settings) ?? stages.length;
}
