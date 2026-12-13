// One system build at a time on each host. A fleet's systems drift together when their flake changes, and building them
// all at once on one host runs it out of memory, so a Build, a switch's build or a held Build starts only when no other
// system build runs on its host. A build counts from before its run starts, while it is held here, until its job names
// the run, after which the store's running jobs show it.

import type { JobKind, Store } from "../store.ts";

// The jobs that build a whole system.
const system_build_kinds: JobKind[] = ["build", "build-target", "build-all"];

export class BuildHostGate {
  // The hosts a build is starting on.
  private readonly starting = new Set<string>();

  // Why a build cannot start on the host now, or null when nothing else builds there; a held Build has no run yet, so it
  // builds nothing. A job's host is named by its agent, the server's own (own_host) for null.
  blocker(store: Store, host: string, own_host: string): string | null {
    if (this.starting.has(host)) return "another build is starting there";
    // A build frozen for a force started job builds nothing until that job ends.
    const other = store.running_jobs(system_build_kinds).find((candidate) => candidate.run_id !== null && candidate.frozen_by === null && (candidate.agent ?? own_host) === host);
    return other === undefined ? null : `job #${other.id} of ${other.deployment_id} is building there`;
  }

  // Holds the host from other builds while the work starts one.
  async hold<Answer>(host: string, work: () => Promise<Answer>): Promise<Answer> {
    this.starting.add(host);
    try {
      return await work();
    } finally {
      this.starting.delete(host);
    }
  }
}

// Shared by every deployment, as the hosts they build on are.
export const build_host_gate = new BuildHostGate();
