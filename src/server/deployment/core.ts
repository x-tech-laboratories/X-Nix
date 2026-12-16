// What every part of a deployment shares: its settings and services, the state it keeps between cycles, and the reads
// each part makes of it, such as its evaluation, its pin and which host runs a job. Deployment extends this; the
// modules beside it take it as their first argument, so none of them imports the Deployment class.

import type { AgentPool } from "../agents/agent.ts";
import type { Cache } from "../cache.ts";
import type { FlakeRevisions } from "../flake.ts";
import type { DeploymentSettings } from "../config.ts";
import type { Host } from "../host.ts";
import { eval_operation, fixed_at_commit, type EvaluatedSystem } from "../nixos/commands.ts";
import { local_path, pinned_flake } from "../nixos/flake.ts";
import { is_derivation, is_store_path } from "../../shared/operations.ts";
import type { Job, JobKind, Store } from "../store.ts";
import { revision_driven, target_absent } from "./targets.ts";
import type { Evaluation, Message, Reading, SwitchStep } from "../../shared/api_types.ts";

// Why an automatic switch waits on other deployments, and, when the wait ends at a known time (an earlier fleet stage's
// soak running out), that time, which the deployment's timer wakes for (deadlines.ts).
export interface AutoSwitchHold extends Message {
  until_epoch?: number;
}

export interface CoreOptions {
  store: Store;
  agents: AgentPool;
  // The time in seconds, which tests set.
  now?: () => number;
  // Fetches a health check's URL, answering null when it passed or why it failed; tests set it.
  http_check?: (url: string) => Promise<string | null>;
  // The caches that may build a system a switch from the cache finds missing.
  caches?: Cache[];
  // The host the deployment runs on, which reboots it.
  host?: Host;
  // Has the cache that evaluates for this deployment check now, as a push or a person asks.
  check_cache?: (cache: Cache) => void;
  // Has the flake with this id read its metadata again now, so its revision can be compared with the evaluation's.
  read_flake?: (flake_id: string) => void;
  // Every deployment of the server, among which those evaluating the same flake on the same host share one pass.
  siblings?: () => DeploymentCore[];
  // Keeps the revision each evaluation of a declared flake reads; absent keeps none.
  revisions?: FlakeRevisions;
  // What an automatic switch does with a host running a system no revision names (X_NIX_UNKNOWN_SYSTEM); hold by default.
  unknown_system?: UnknownSystem;
}

// Whether an automatic switch holds a host running a system no revision of its flake names, or replaces it.
export type UnknownSystem = "hold" | "replace";

const empty_evaluation: Evaluation = {
  evaluated_epoch: null, target: null, eval_error: null, eval_unreachable: false, metadata_error: null, flake_revision: null,
  flake_last_modified_epoch: null, oldest_input: null, inputs_last_modified_epoch: null, drift_target: null, drift_since_epoch: null,
  scheduled: {}, last_diff: null,
};

// The jobs that hold the deployment's buttons, and any update still running under its id; an evaluation runs beside them.
const main_job_kinds: JobKind[] = ["update", "build", "switch", "boot", "test", "dry-activate", "rollback", "collect"];

export abstract class DeploymentCore {
  // Replaced as a whole when the config is read again.
  settings: DeploymentSettings;
  readonly store: Store;
  readonly agents: AgentPool;
  readonly now: () => number;
  readonly http_check: (url: string) => Promise<string | null>;
  readonly caches: Cache[];
  readonly host: Host | null;
  readonly check_cache: (cache: Cache) => void;
  readonly read_flake: (flake_id: string) => void;
  readonly siblings: () => DeploymentCore[];
  readonly revisions: FlakeRevisions | null;
  readonly unknown_system: UnknownSystem;
  // Set when a job ends or the running closure changes, so the next cycle evaluates at once.
  force_eval = false;
  // The job whose end asked for the next evaluation, such as a flake update, which that evaluation names as its parent.
  eval_cause: number | null = null;
  // The disagreement between the evaluation's revision and the flake's own reading last asked about, so each is asked about once.
  revision_mismatch_asked: string | null = null;
  // Switch jobs this server has confirmed or told to roll back, which need nothing more from it.
  readonly tended_switches = new Set<number>();
  // Why each job a newer revision did not stop runs on, as last noted in the history, so each reason is noted once.
  readonly superseding_noted = new Map<number, string>();
  // When each switch first waited for its HTTP checks.
  readonly http_checks_started = new Map<number, number>();
  // Cycles and actions run one at a time.
  private queue: Promise<unknown> = Promise.resolve();
  // The evaluation and reading read once for the work viewed() runs, or null outside it.
  private viewing: { evaluation: Evaluation; reading: Reading | null } | null = null;

  constructor(settings: DeploymentSettings, options: CoreOptions) {
    this.settings = settings;
    this.store = options.store;
    this.agents = options.agents;
    this.now = options.now ?? (() => Math.floor(Date.now() / 1000));
    this.http_check = options.http_check ?? fetch_check;
    this.caches = options.caches ?? [];
    this.host = options.host ?? null;
    this.check_cache = options.check_cache ?? (() => {});
    this.read_flake = options.read_flake ?? (() => {});
    this.siblings = options.siblings ?? (() => []);
    this.revisions = options.revisions ?? null;
    this.unknown_system = options.unknown_system ?? "hold";
  }

  // Why an automatic switch to this revision waits on other deployments, such as earlier fleet stages, or null when it need not.
  abstract auto_switch_hold(revision: string | null): AutoSwitchHold | null;

  // Advances a running job: follows its run, or moves on a held Build or a switch still waiting on what it depends on.
  abstract poll_job(job: Job): Promise<void>;

  get id(): string {
    return this.settings.id;
  }

  // ── Reading state ────────────────────────────────────────────────────────

  evaluation(): Evaluation {
    return this.viewing?.evaluation ?? { ...empty_evaluation, ...this.store.evaluation<Evaluation>(this.id) };
  }

  reading(): Reading | null {
    return this.viewing === null ? this.store.reading<Reading>(this.id) : this.viewing.reading;
  }

  // Runs work that only reads the deployment, such as building a page's view of it, with its evaluation and reading read
  // once rather than by each of the many checks it makes. The work must not write them, nor wait on anything.
  viewed<Answer>(work: () => Answer): Answer {
    if (this.viewing !== null) return work();
    this.viewing = { evaluation: this.evaluation(), reading: this.reading() };
    try {
      return work();
    } finally {
      this.viewing = null;
    }
  }

  running_job(): Job | null {
    return this.store.running_job(this.id, main_job_kinds);
  }

  // The deployment's own running evaluation, or the check of the cache that evaluates for it.
  running_evaluation(): Job | null {
    const own = this.store.running_job(this.id, ["eval"]);
    if (own !== null) return own;
    const job = this.evaluating_cache()?.cache.running_job() ?? null;
    // A Build all an older server started as one run evaluated every target; one of Builds of their own evaluates none.
    return job !== null && (job.kind === "check" || (job.kind === "build-all" && job.run_id !== null)) ? job : null;
  }

  // The cache whose check evaluates this deployment's system in its place, or null when it evaluates on its own. While
  // that cache runs a build, a push or a collection, its check cannot run, so a deployment whose target revision lacks
  // its evaluation evaluates it on its own: the new revision is then evaluated beside the cache's build, which waits on
  // that evaluation to be superseded or kept (see supersede.ts), rather than the two waiting on each other.
  evaluating_cache(): { cache: Cache; name: string } | null {
    if (this.settings.cache_id === null || this.pin() !== null) return null;
    const building = this.building_cache();
    const job = building?.cache.running_job() ?? null;
    if (job !== null && job.kind !== "check" && revision_driven(this) && (this.store.running_job(this.id, ["eval"]) !== null || target_absent(this))) return null;
    return building;
  }

  // The cache that builds this host's configuration into the cache it switches from, and its name for it there.
  building_cache(): { cache: Cache; name: string } | null {
    const name = this.attribute();
    const url = this.settings.cache_url;
    if (name === null || url === null) return null;
    const same = (other: string) => other.replace(/\/+$/, "") === url.replace(/\/+$/, "");
    const cache = this.caches.find((candidate) => (this.settings.cache_id === null ? same(candidate.settings.cache_url) : candidate.id === this.settings.cache_id)
      && candidate.settings.configurations.includes(name));
    return cache === undefined ? null : { cache, name };
  }

  // The nixosConfigurations attribute: the configured name, else the hostname the last probe read.
  attribute(): string | null {
    return this.settings.configuration ?? this.reading()?.hostname ?? null;
  }

  // Asks for an evaluation on the next cycle, even one that follows an evaluation running now, as after a push; a cause
  // names the job whose end asked, which a later ask without one leaves in place.
  request_evaluation(cause: number | null = null): void {
    this.force_eval = true;
    if (cause !== null) this.eval_cause = cause;
    const evaluating = this.evaluating_cache();
    if (evaluating === null) return;
    evaluating.cache.request_check(cause);
    this.check_cache(evaluating.cache);
  }

  // ── Pin ──────────────────────────────────────────────────────────────────

  // The commit or tag the deployment is fixed at, or null when it follows the branch head.
  pin(): string | null {
    const override = this.evaluation().pin_override;
    return override === undefined ? this.settings.pin : override;
  }

  // Whether the pin was set on the page rather than taken from the settings.
  pin_overridden(): boolean {
    return this.evaluation().pin_override !== undefined;
  }

  // The settings with the flake reference fixed at the pin, which evaluation uses, and build and switch before any evaluation.
  effective_settings(): DeploymentSettings {
    const pin = this.pin();
    const flake = pin === null ? null : pinned_flake(this.settings.flake, pin);
    return flake === null ? this.settings : { ...this.settings, flake };
  }

  // The settings with a remote flake fixed at the commit last evaluated, so every build and switch reads the system the
  // evaluation named even when the branch moves after it.
  evaluated_settings(): DeploymentSettings {
    const settings = this.effective_settings();
    const revision = this.evaluation().flake_revision;
    if (revision === null || !/^[0-9a-f]{40}$/.test(revision) || local_path(settings.flake) !== null) return settings;
    const flake = pinned_flake(settings.flake, revision);
    return flake === null ? settings : { ...settings, flake };
  }

  // The kept revision of the declared flake that builds and switches are fixed at, the commit last evaluated, or null when
  // the flake is not declared, is a local checkout, or the revision was never recorded.
  evaluated_revision_id(): number | null {
    const revision = this.evaluation().flake_revision;
    if (this.settings.flake_id === null || revision === null || !fixed_at_commit(this.evaluated_settings().flake)) return null;
    return this.store.revision_by_commit(this.settings.flake_id, revision)?.id ?? null;
  }

  // The system the last evaluation named, with its derivation when the evaluating host named one, while that evaluation
  // fully succeeded, is of what the deployment evaluates now, and either fixed a commit that builds and switches use or
  // is a local path: flake whose derivation is known.
  evaluated_system(): EvaluatedSystem | null {
    const evaluation = this.evaluation();
    const target = evaluation.target;
    if (target === null || !is_store_path(target) || evaluation.eval_error !== null || evaluation.metadata_error !== null) return null;
    if (evaluation.evaluated_operation !== JSON.stringify(eval_operation(this.effective_settings(), this.attribute()))) return null;
    const drv = evaluation.target_drv ?? null;
    const valid_drv = drv !== null && is_derivation(drv) ? drv : null;
    if (!fixed_at_commit(this.evaluated_settings().flake)) {
      return local_path(this.settings.flake) !== null && valid_drv !== null ? { target, drv: valid_drv } : null;
    }
    return { target, drv: valid_drv };
  }

  // ── Hosts ────────────────────────────────────────────────────────────────

  // The hosts that may run Build, most preferred first.
  build_agents(): (string | null)[] {
    return this.settings.build_agents.length > 0 ? this.settings.build_agents : [this.settings.host];
  }

  // The host whose agent runs a job of this kind; the build may run apart from the switch.
  agent_for(kind: JobKind): string | null {
    if (kind === "eval") return this.settings.eval_agent ?? this.settings.host;
    if (kind === "build") return this.agents.pick(this.direct_agents());
    if (kind === "reboot" || kind === "diff") return this.settings.host;
    return this.settings.switch_agent ?? this.settings.host;
  }

  // The hosts an action builds on, most preferred first, as direct_on says: the switching host, the server, or the hosts
  // of the cache that builds this deployment's system, else its build agents.
  direct_agents(): (string | null)[] {
    if (this.settings.direct_on === "host") return [this.agent_for("switch")];
    if (this.settings.direct_on === "server") return [null];
    return this.building_cache()?.cache.settings.hosts ?? this.build_agents();
  }

  // What a switch builds first: nothing when it builds on the switching host, or with target_host, where nixos-rebuild builds it.
  build_step(): SwitchStep | null {
    return this.settings.target_host !== null || this.same_host(this.agent_for("build"), this.agent_for("switch")) ? null : "build";
  }

  same_host(first: string | null, second: string | null): boolean {
    return this.host_name(first) === this.host_name(second);
  }

  // A job's host by name, the server's own for null.
  host_name(host: string | null): string {
    return host ?? this.agents.own_host;
  }

  // ── Running one at a time ────────────────────────────────────────────────

  serial<Answer>(work: () => Promise<Answer>): Promise<Answer> {
    const next = this.queue.then(work, work);
    this.queue = next.catch(() => {});
    return next;
  }

  // Holds the host's collection and reboot off while the work starts a job, from the checks that let it start until its job is stored.
  async holding_host<Answer>(work: () => Promise<Answer>): Promise<Answer> {
    const release = this.host?.hold_for_deployment() ?? null;
    try {
      return await work();
    } finally {
      release?.();
    }
  }
}

// How long one health check's URL may take to answer.
const http_check_timeout_in_milliseconds = 10_000;

// Fetches a health check's URL from X-Nix, passing on any 2xx answer after redirects.
async function fetch_check(url: string): Promise<string | null> {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(http_check_timeout_in_milliseconds) });
    await response.body?.cancel();
    return response.ok ? null : `answered ${response.status} ${response.statusText}`.trim();
  } catch (error) {
    return (error as Error).message;
  }
}
