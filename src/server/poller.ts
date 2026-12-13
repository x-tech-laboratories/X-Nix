// Runs each flake's, deployment's and cache's cycle on its own timer: every `interval` (or its own idle interval), or every `job_poll` while a long run is going.
// Flakes, deployments and caches share one id space and hosts have their own, so their timers never collide.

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
    let tracked = this.tracked.get(item);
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
        await item.cycle(options);
        this.polled_epochs.set(item.id, now());
      },
    };
    this.tracked.set(item, tracked);
    return tracked;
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

  // The shortest time any watched thing waits between its idle cycles, in seconds, or null when nothing is watched.
  shortest_interval(): number | null {
    const intervals = this.watched().map((item) => item.idle_interval?.() ?? item.settings.interval);
    return intervals.length === 0 ? null : Math.min(...intervals);
  }

  start(): void {
    this.cycles.start();
  }

  stop(): void {
    this.cycles.stop();
  }

  // Runs a cycle now, as a person asking for fresh facts, and starts the timer over from it.
  refresh(watched: Watched): Promise<void> {
    return this.cycles.refresh(this.track(watched));
  }

  // Polls soon after an action, so a started job's output shows up without waiting a whole interval.
  soon(watched: Watched): void {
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
