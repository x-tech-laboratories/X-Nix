// Limits concurrent whole-system builds on each host (1 by default, configurable per host via max_concurrent_builds).
// A fleet's systems drift together when their flake changes, and building them all at once on one host can run it out
// of memory, so a Build, a switch's build or a held Build starts only while fewer than the host's limit are running or
// starting there. A build counts from before its run starts, while it is held here, until its job names the run, after
// which the store's running jobs show it.
//
// Waiting builds take free slots by build_priority, higher first: each caller that asks for a slot names itself as a
// waiter, and one the gate turns away is kept as waiting on that host. A free slot goes to a lower-priority caller only
// while more slots are free than higher-priority builds wait there. A waiter is dropped once the gate lets it start, or
// once it has not asked for twice the time it said it asks again within, so one that went away never blocks the rest.
// A running build is never stopped for a higher-priority one.

import type { JobKind, Store } from "../store.ts";
import type { DeploymentCore } from "./core.ts";

// The jobs that build a whole system.
const system_build_kinds: JobKind[] = ["build", "build-target", "build-all"];

// A caller asking for a build slot: what it builds, its build_priority and how soon it asks again while it waits.
export interface BuildWaiter {
  // Names one waiting build, the same each time it asks, such as its deployment's id.
  key: string;
  // The deployment or target it builds, as a blocked lower-priority build's note names it.
  name: string;
  priority: number;
  // The time in seconds, and the longest it waits before asking again.
  now: number;
  asks_within: number;
  // Whether a turned-away caller is kept as waiting; a page's view of a build only asks.
  record?: boolean;
}

// A waiter turned away, kept until it starts or stops asking.
interface Waiting {
  name: string;
  priority: number;
  expires_epoch: number;
}

// How many times its own asks_within a waiter may go without asking before it is dropped.
const waiter_lapse_factor = 2;
// Added to that, so a cycle slowed by its own work does not drop a waiter.
const waiter_lapse_slack_in_seconds = 60;

export class BuildHostGate {
  // How many builds are starting on each host right now.
  private readonly starting = new Map<string, number>();
  // How many builds may run at once on each host; absent hosts default to 1.
  private readonly limits = new Map<string, number>();
  // The builds waiting for a slot on each host, by their keys.
  private readonly waiting = new Map<string, Map<string, Waiting>>();

  // Sets each host's concurrency limit from config (called on startup and config reload).
  set_limits(hosts: Iterable<{ id: string; max_concurrent_builds: number }>): void {
    this.limits.clear();
    for (const host of hosts) {
      if (host.max_concurrent_builds > 1) this.limits.set(host.id, host.max_concurrent_builds);
    }
  }

  limit(host: string): number {
    return this.limits.get(host) ?? 1;
  }

  // Why a build cannot start on the host now, or null when a slot is free for it; a held Build has no run yet, so it
  // builds nothing. A job's host is named by its agent, the server's own (own_host) for null. Without a waiter the
  // caller has priority 0 and is not kept as waiting.
  blocker(store: Store, host: string, own_host: string, waiter: BuildWaiter | null = null): string | null {
    const reason = this.reason(store, host, own_host, waiter);
    if (waiter !== null && waiter.record !== false) {
      if (reason === null) this.forget(waiter.key);
      else this.note_waiting(host, waiter);
    }
    return reason;
  }

  private reason(store: Store, host: string, own_host: string, waiter: BuildWaiter | null): string | null {
    const limit = this.limit(host);
    const starting = this.starting.get(host) ?? 0;
    // A build frozen for a force started job builds nothing until that job ends.
    const running = store.running_jobs(system_build_kinds).filter((candidate) => candidate.run_id !== null && candidate.frozen_by === null && (candidate.agent ?? own_host) === host);
    const free = limit - starting - running.length;
    if (free > 0) {
      const ahead = this.ahead_of(host, waiter);
      if (ahead.length < free) return null;
      const names = [...new Set(ahead.map((other) => other.name))].join(", ");
      return ahead.length === 1 ? `a higher-priority build (${names}) is waiting there` : `higher-priority builds (${names}) are waiting there`;
    }
    if (running.length === 0) return "another build is starting there";
    if (limit === 1) return `job #${running[0]!.id} of ${running[0]!.deployment_id} is building there`;
    return `${running.length + starting} of ${limit} builds are already running there`;
  }

  // The builds still waiting on the host with a higher priority than the caller's, highest first, dropping those that
  // stopped asking.
  private ahead_of(host: string, waiter: BuildWaiter | null): Waiting[] {
    const waiting = this.waiting.get(host);
    if (waiting === undefined) return [];
    const priority = waiter?.priority ?? 0;
    const now = waiter?.now ?? Math.floor(Date.now() / 1000);
    const ahead: Waiting[] = [];
    for (const [key, other] of waiting) {
      if (other.expires_epoch < now) waiting.delete(key);
      else if (key !== waiter?.key && other.priority > priority) ahead.push(other);
    }
    if (waiting.size === 0) this.waiting.delete(host);
    return ahead.sort((a, b) => b.priority - a.priority);
  }

  private note_waiting(host: string, waiter: BuildWaiter): void {
    const waiting = this.waiting.get(host) ?? new Map<string, Waiting>();
    const lapse = waiter.asks_within * waiter_lapse_factor + waiter_lapse_slack_in_seconds;
    waiting.set(waiter.key, { name: waiter.name, priority: waiter.priority, expires_epoch: waiter.now + lapse });
    this.waiting.set(host, waiting);
  }

  // Drops a waiter, as when its build is stopped before it started; on every host when none is named.
  forget(key: string, host: string | null = null): void {
    for (const [on, waiting] of this.waiting) {
      if (host !== null && on !== host) continue;
      waiting.delete(key);
      if (waiting.size === 0) this.waiting.delete(on);
    }
  }

  // Holds one build slot on the host while the work starts a build.
  async hold<Answer>(host: string, work: () => Promise<Answer>): Promise<Answer> {
    this.starting.set(host, (this.starting.get(host) ?? 0) + 1);
    try {
      return await work();
    } finally {
      const left = (this.starting.get(host) ?? 1) - 1;
      if (left > 0) this.starting.set(host, left);
      else this.starting.delete(host);
    }
  }
}

// The deployment as a waiter for a slot on its build host: one key for its Build, its switch's build and its build
// absence, as it starts one at a time; asks_within is how often its cycle asks again.
export function deployment_waiter(d: DeploymentCore, asks_within: number, record = true): BuildWaiter {
  return { key: deployment_waiter_key(d.id), name: d.id, priority: d.settings.build_priority, now: d.now(), asks_within, record };
}

export function deployment_waiter_key(id: string): string {
  return `deployment:${id}`;
}

// Shared by every deployment, as the hosts they build on are.
export const build_host_gate = new BuildHostGate();
