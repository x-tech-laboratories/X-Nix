// Runs each flake's, deployment's and cache's cycle on its own timer: every `interval` (or its own idle interval), or every `job_poll` while a long run is going.
// Flakes, deployments and caches share one id space and hosts have their own, so their timers never collide.
//
// The timers are the slow resync; what moves the fleet along is `soon()`, which events call (see events.ts). X-App's
// cycle poller sets an item's timer again once its cycle ends, which would swallow a `soon()` that came while that
// same item's cycle ran, so such a nudge is remembered and made again once the cycle has ended. Whoever listens with
// `on_cycled()` hears of every cycle's end, after the owner has written what it found.

// ── Imports ──────────────────────────────────────────────────────────────────

import { CyclePoller, type PollerLog, type Watched } from "@x-tech-laboratories/x-app/server/poller";

import type { Cache } from "./cache.ts";
import type { Deployment } from "./deployment.ts";
import type { Flake } from "./flake.ts";
import type { Host } from "./host.ts";
import type { Store } from "./store.ts";

export type { Watched };

// ── Poller ───────────────────────────────────────────────────────────────────

// Writes a cycle that threw to the server's log, so a failing flake, deployment, cache or host is never silent.
export const cycle_log: PollerLog = {
  error: ({ err, id }, message) => console.error(`${message} for ${id}:`, err),
};

export class Poller {
  readonly deployments: Map<string, Deployment>;
  readonly caches: Map<string, Cache>;
  readonly flakes: Map<string, Flake>;
  // By the name their agents answer to.
  readonly hosts: Map<string, Host>;
  // Anything else that follows long runs, such as the provisioner, each with an id no flake, deployment or cache can take.
  private readonly others: Watched[];
  private readonly cycles: CyclePoller;
  // Each watched thing as the cycle poller sees it, noting when its cycles begin and end well.
  private readonly tracked = new WeakMap<Watched, Watched>();
  // When any cycle last began, for the readiness check, and when each owner's last ended without throwing, by its id.
  private ticked_epoch: number | null = null;
  private readonly polled_epochs = new Map<string, number>();
  // How many cycles of each owner run now, by its id, and the owners nudged while one of their cycles ran.
  private readonly cycling = new Map<string, number>();
  private readonly nudged = new Set<string>();
  private readonly cycled_listeners = new Set<(id: string) => void>();

  constructor(
    deployments: Deployment[], log: PollerLog | null = cycle_log, caches: Cache[] = [], others: Watched[] = [], flakes: Flake[] = [], hosts: Host[] = [],
  ) {
    this.deployments = new Map(deployments.map((deployment) => [deployment.id, deployment]));
    this.caches = new Map(caches.map((cache) => [cache.id, cache]));
    this.flakes = new Map(flakes.map((flake) => [flake.id, flake]));
    this.hosts = new Map(hosts.map((host) => [host.name, host]));
    this.others = others;
    this.cycles = new CyclePoller(() => this.watched().map((item) => this.track(item)), log);
  }

  private watched(): Watched[] {
    return [...this.hosts.values(), ...this.flakes.values(), ...this.deployments.values(), ...this.caches.values(), ...this.others];
  }

  // The same watched thing, its cycle timed: the cycle poller keys its timers by id, so the stand-in takes the same one.
  private track(item: Watched): Watched {
    let tracked: Watched | undefined = this.tracked.get(item);
    if (tracked !== undefined) return tracked;
    const now = () => Math.floor(Date.now() / 1000);
    tracked = {
      get id() {
        return item.id;
      },
      get settings() {
        return item.settings;
      },
      busy: () => item.busy(),
      ...(item.poll_interval === undefined ? {} : { poll_interval: () => item.poll_interval!() }),
      ...(item.idle_interval === undefined ? {} : { idle_interval: () => item.idle_interval!() }),
      cycle: async (options) => {
        this.ticked_epoch = now();
        this.cycling.set(item.id, (this.cycling.get(item.id) ?? 0) + 1);
        try {
          await item.cycle(options);
          this.polled_epochs.set(item.id, now());
        } finally {
          this.ended_cycle(item.id, tracked!);
        }
      },
    };
    this.tracked.set(item, tracked);
    return tracked;
  }

  // Notes that a cycle of the owner ended, tells the listeners, and makes again a nudge that came while it ran, once the
  // cycle poller has set the owner's timer after the cycle.
  private ended_cycle(id: string, tracked: Watched): void {
    // The listeners hear of it while the cycle still counts as running, so a nudge they make of this same owner is kept
    // until the cycle poller has set its timer.
    for (const listener of this.cycled_listeners) {
      try {
        listener(id);
      } catch (error) {
        console.error(`A listener to the end of a cycle failed for ${id}:`, error);
      }
    }
    const left = (this.cycling.get(id) ?? 1) - 1;
    if (left > 0) this.cycling.set(id, left);
    else this.cycling.delete(id);
    if (left > 0 || !this.nudged.delete(id)) return;
    setTimeout(() => this.cycles.soon(tracked), 0);
  }

  // Calls the listener with the id of every owner whose cycle ended, until the returned function is called.
  on_cycled(listener: (id: string) => void): () => void {
    this.cycled_listeners.add(listener);
    return () => void this.cycled_listeners.delete(listener);
  }

  // Whether a cycle of the owner with this id runs now.
  is_cycling(id: string): boolean {
    return this.cycling.has(id);
  }

  // When a cycle last began, or null before the first.
  last_tick_epoch(): number | null {
    return this.ticked_epoch;
  }

  // When each owner's last cycle ended without throwing, by its kind, null before its first did.
  last_polls(): { id: string; kind: "host" | "flake" | "deployment" | "cache" | "other"; epoch: number | null }[] {
    const of = (kind: "host" | "flake" | "deployment" | "cache" | "other", items: Iterable<Watched>) =>
      [...items].map((item) => ({ id: item.id, kind, epoch: this.polled_epochs.get(item.id) ?? null }));
    return [
      ...of("host", this.hosts.values()), ...of("flake", this.flakes.values()), ...of("deployment", this.deployments.values()),
      ...of("cache", this.caches.values()), ...of("other", this.others),
    ];
  }

  // The shortest `interval` any watched thing is set to wait between its idle cycles, in seconds, or null when nothing is
  // watched. An idle interval shortened to wake for a deadline, such as auto_switch_after running out, is left out, as
  // it shrinks towards nothing while the cycle it waits for comes.
  shortest_interval(): number | null {
    const intervals = this.watched().map((item) => item.settings.interval);
    return intervals.length === 0 ? null : Math.min(...intervals);
  }

  start(): void {
    this.cycles.start();
  }

  // Stops the timers and settles once the cycles already running have ended.
  stop(): Promise<void> {
    return this.cycles.stop();
  }

  // Runs a cycle now, as a person asking for fresh facts, and starts the timer over from it.
  refresh(watched: Watched): Promise<void> {
    return this.cycles.refresh(this.track(watched));
  }

  // Polls soon after an action, so a started job's output shows up without waiting a whole interval.
  soon(watched: Watched): void {
    if (this.cycling.has(watched.id)) this.nudged.add(watched.id);
    this.cycles.soon(this.track(watched));
  }

  // Polls whatever owns a job soon, by the owner's id; nothing when no watched thing has it.
  soon_for(owner_id: string): void {
    const owner = this.watched().find((watched) => watched.id === owner_id);
    if (owner !== undefined) this.soon(owner);
  }

  // Polls whatever owns each new job soon, as a cache whose build a deployment started would otherwise wait a whole interval.
  follow_new_jobs(store: Store): () => void {
    return store.on_job_created((owner_id) => this.soon_for(owner_id));
  }
}
