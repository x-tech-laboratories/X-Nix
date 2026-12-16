// Limits concurrent whole-system builds on each host (1 by default, configurable per host via max_concurrent_builds).
// A fleet's systems drift together when their flake changes, and building them all at once on one host can run it out
// of memory, so a Build, a switch's build or a held Build starts only while fewer than the host's limit are running or
// starting there. A build counts from before its run starts, while it is held here, until its job names the run, after
// which the store's running jobs show it.

import type { JobKind, Store } from "../store.ts";

// The jobs that build a whole system.
const system_build_kinds: JobKind[] = ["build", "build-target", "build-all"];

export class BuildHostGate {
  // How many builds are starting on each host right now.
  private readonly starting = new Map<string, number>();
  // How many builds may run at once on each host; absent hosts default to 1.
  private readonly limits = new Map<string, number>();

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

  // Why a build cannot start on the host now, or null when a slot is free; a held Build has no run yet, so it builds
  // nothing. A job's host is named by its agent, the server's own (own_host) for null.
  blocker(store: Store, host: string, own_host: string): string | null {
    const limit = this.limit(host);
    const starting = this.starting.get(host) ?? 0;
    // A build frozen for a force started job builds nothing until that job ends.
    const running = store.running_jobs(system_build_kinds).filter((candidate) => candidate.run_id !== null && candidate.frozen_by === null && (candidate.agent ?? own_host) === host);
    if (starting + running.length < limit) return null;
    if (running.length === 0) return "another build is starting there";
    if (limit === 1) return `job #${running[0]!.id} of ${running[0]!.deployment_id} is building there`;
    return `${running.length + starting} of ${limit} builds are already running there`;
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

// Shared by every deployment, as the hosts they build on are.
export const build_host_gate = new BuildHostGate();
