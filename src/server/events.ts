// The events that move the fleet along, and which owners each one has cycle at once. Every owner (flake, deployment,
// cache, host) still has a timer of its own, but only as the slow resync that reads what nothing announces; what one
// owner's work changes for another is passed on here, as a `soon()` of the owners it concerns, so a new revision
// reaches every host by events alone:
//
//   a revision recorded         every deployment and cache naming its flake evaluates or checks it, and cycles now
//   an evaluation ends          its deployment (its build absence) and the caches serving it (pushes, superseding)
//   a deployment's build ends   its deployment (its switch), the caches serving it (pushes), and every deployment and
//                               cache building on the same host or sharing the system (the build gate, the same path)
//   a switch or rollback ends   its deployment and its host, whose collection and reboot wait for switches
//   a cache's job ends          every deployment it serves or evaluates for: a check names their systems, a build or
//                               push makes their systems available, and its build held the build gate of its hosts
//   a host's job ends           every deployment on it, as a reboot or a collection changes what it runs or holds
//   an agent connects           its host and every deployment, cache and flake whose work runs there, which read what
//                               changed while it was away
//   an agent reports pulls      every deployment on its host
//   an earlier stage moves      every deployment of a later fleet stage following the same flake, whose automatic
//                               switch waits on it (auto_switch_staged): after a cycle of a deployment that changed
//                               what the stages read of it (in sync at a revision, a failed switch set or cleared, its
//                               reading failed)
//
// A job's end is passed on once its owner's cycle that saw it has ended, so what that owner wrote of it (the builds,
// the cache entries, the evaluation) is there for the owners it concerns. A job that ended outside its owner's cycle,
// as one a person stopped, has its owner cycle first.

// ── Imports ──────────────────────────────────────────────────────────────────

import type { Cache } from "./cache.ts";
import type { Deployment } from "./deployment.ts";
import { build_hosts, serving_caches, target_system } from "./deployment/absences.ts";
import type { Flake } from "./flake.ts";
import type { Host } from "./host.ts";
import type { Watched } from "./poller.ts";
import type { Job, Store } from "./store.ts";
import { is_switch_kind } from "./deployment/jobs.ts";

// ── Shapes ───────────────────────────────────────────────────────────────────

// What the events need of the poller: to cycle an owner soon or now, and to hear when an owner's cycle ends.
export interface EventPoller {
  soon(watched: Watched): void;
  soon_for(owner_id: string): void;
  refresh(watched: Watched): Promise<void>;
  on_cycled(listener: (id: string) => void): () => void;
  is_cycling(id: string): boolean;
}

export interface EventOptions {
  store: Store;
  poller: EventPoller;
  deployments: () => Iterable<Deployment>;
  caches: () => Iterable<Cache>;
  flakes: () => Iterable<Flake>;
  hosts: () => Iterable<Host>;
  // The server's own host, which a deployment or flake naming no host runs on.
  server_name: string;
  // The deployments of later fleet stages whose automatic switches wait on this one; none without the fleet.
  later_stages?: (deployment: Deployment) => Iterable<Deployment>;
  // Moves any running fleet runs along as soon as a deployment's job ends rather than waiting for Fleet's timer.
  advance_fleet?: () => unknown;
}

// ── Events ───────────────────────────────────────────────────────────────────

export class Events {
  private readonly store: Store;
  private readonly poller: EventPoller;
  private readonly options: EventOptions;
  // The jobs that ended and are passed on once their owner's cycle ends, by owner id.
  private readonly ended = new Map<string, Set<number>>();
  // What the fleet's stages last read of each deployment, to tell after its cycle whether that changed.
  private readonly stage_marks = new Map<string, string>();

  constructor(options: EventOptions) {
    this.options = options;
    this.store = options.store;
    this.poller = options.poller;
  }

  // Listens for jobs that end and cycles that end, until the returned function is called.
  start(): () => void {
    const stop_ends = this.store.on_job_finished((job_id, owner_id) => this.job_finished(job_id, owner_id));
    const stop_cycles = this.poller.on_cycled((id) => {
      this.pass_on(id);
      this.stage_moved(id);
    });
    return () => {
      stop_ends();
      stop_cycles();
    };
  }

  // A read, an update, the head watch or a push recorded a new revision of the flake: every deployment and cache naming
  // it evaluates or checks afresh, naming the job that found it as the parent, and cycles at once; each cycle first
  // stops what the newer revision made stale (supersede.ts).
  revision_recorded(flake: Flake, job_id: number | null): void {
    for (const deployment of this.deployments().filter((candidate) => candidate.settings.flake_id === flake.id)) {
      deployment.request_evaluation(job_id);
      void this.poller.refresh(deployment);
    }
    for (const cache of this.caches().filter((candidate) => candidate.settings.flake_id === flake.id)) {
      cache.request_check(job_id);
      void this.poller.refresh(cache);
    }
  }

  // An agent connected, or came back: its host and everything whose work runs there cycles, so the probes read what
  // changed while it was away and what waited for it starts.
  agent_connected(host: string): void {
    for (const each of this.options.hosts()) if (each.name === host) this.poller.soon(each);
    for (const deployment of this.deployments()) {
      const runs_there = [deployment.settings.host, deployment.agent_for("eval"), deployment.agent_for("switch")].some((name) => this.host_of(name) === host)
        || build_hosts(deployment).includes(host);
      if (runs_there) this.poller.soon(deployment);
    }
    for (const cache of this.caches()) if (cache.host_names().includes(host)) this.poller.soon(cache);
    for (const flake of this.options.flakes()) if (this.host_of(flake.settings.host) === host) this.poller.soon(flake);
  }

  // An agent reported the switches it ran on its own: every deployment on its host cycles, reading what it runs now.
  pulls_reported(host: string): void {
    for (const deployment of this.deployments()) if (this.host_of(deployment.settings.host) === host) this.poller.soon(deployment);
  }

  // ── Job ends ─────────────────────────────────────────────────────────────

  private job_finished(job_id: number, owner_id: string): void {
    const ended = this.ended.get(owner_id) ?? new Set<number>();
    ended.add(job_id);
    this.ended.set(owner_id, ended);
    // A job ended outside its owner's cycle is passed on after the cycle this asks for, or at once with no owner to ask.
    if (this.poller.is_cycling(owner_id)) return;
    if (this.owner(owner_id) === null) this.pass_on(owner_id);
    else this.poller.soon_for(owner_id);
  }

  // Passes on every job of the owner that ended, now that the owner's cycle has written what it found.
  private pass_on(owner_id: string): void {
    const ended = this.ended.get(owner_id);
    if (ended === undefined) return;
    this.ended.delete(owner_id);
    for (const job_id of ended) {
      const job = this.store.job(job_id);
      if (job !== null) this.job_ended(job);
    }
  }

  // The owners a job's end concerns, each cycled soon.
  private job_ended(job: Job): void {
    const deployment = this.deployments().find((candidate) => candidate.id === job.deployment_id);
    if (deployment !== undefined) return this.deployment_job_ended(deployment, job);
    const cache = this.caches().find((candidate) => candidate.id === job.deployment_id);
    if (cache !== undefined) return this.cache_job_ended(cache, job);
    const host = [...this.options.hosts()].find((candidate) => candidate.id === job.deployment_id);
    if (host !== undefined) {
      for (const each of this.deployments()) if (this.host_of(each.settings.host) === host.name) this.poller.soon(each);
    }
  }

  private deployment_job_ended(deployment: Deployment, job: Job): void {
    // Each cycle takes one step, so the next step of the deployment's own chain comes with the next cycle.
    this.poller.soon(deployment);
    if (job.kind === "eval" || job.kind === "build") for (const cache of serving_caches(deployment)) this.poller.soon(cache);
    if (job.kind === "build") {
      const host = job.agent ?? this.options.server_name;
      const built = this.store.system_builds_of_job(job.id).map((row) => row.out_path);
      for (const other of this.deployments()) {
        if (other === deployment) continue;
        const system = target_system(other)?.out_path ?? null;
        if (build_hosts(other).includes(host) || (system !== null && built.includes(system))) this.poller.soon(other);
      }
      for (const cache of this.caches()) if (cache.host_names().includes(host)) this.poller.soon(cache);
    }
    if (is_switch_kind(job.kind) || job.kind === "rollback") {
      for (const host of this.options.hosts()) if (host.name === this.host_of(deployment.settings.host)) this.poller.soon(host);
    }
    this.options.advance_fleet?.();
  }

  private cache_job_ended(cache: Cache, job: Job): void {
    // A build held the build gate of its host, which a deployment building there, or a Build all's next Build, waits on.
    const host = job.kind === "build-target" || job.kind === "build-all" ? job.agent ?? this.options.server_name : null;
    for (const deployment of this.deployments()) {
      if (serving_caches(deployment).includes(cache) || deployment.building_cache()?.cache === cache || (host !== null && build_hosts(deployment).includes(host))) this.poller.soon(deployment);
    }
  }

  // ── Fleet stages ─────────────────────────────────────────────────────────

  // After a deployment's cycle: when what a later stage's automatic switch waits on changed (Fleet.auto_switch_hold
  // reads it), every deployment of a later stage following the same flake cycles to judge its hold again. Its first
  // cycle after the server starts counts as a change, as a later stage may have judged its hold before it.
  private stage_moved(id: string): void {
    const later_stages = this.options.later_stages;
    const deployment = later_stages === undefined ? undefined : this.deployments().find((candidate) => candidate.id === id);
    if (later_stages === undefined || deployment === undefined) return;
    const evaluation = deployment.evaluation();
    const mark = JSON.stringify([evaluation.in_sync ?? null, evaluation.switch_failure ?? null, deployment.reading()?.status === "failed"]);
    const was = this.stage_marks.get(id);
    this.stage_marks.set(id, mark);
    if (was === mark) return;
    for (const later of later_stages(deployment)) this.poller.soon(later);
  }

  // ── Lookups ──────────────────────────────────────────────────────────────

  private deployments(): Deployment[] {
    return [...this.options.deployments()];
  }

  private caches(): Cache[] {
    return [...this.options.caches()];
  }

  // The owner with this id that the poller cycles, or null.
  private owner(id: string): Watched | null {
    const all: Watched[] = [...this.options.deployments(), ...this.options.caches(), ...this.options.flakes(), ...this.options.hosts()];
    return all.find((watched) => watched.id === id) ?? null;
  }

  // A setting's host by name, the server's own for none.
  private host_of(name: string | null): string {
    return name ?? this.options.server_name;
  }
}
