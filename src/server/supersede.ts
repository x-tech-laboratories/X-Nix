// Stops a running evaluation or build that a newer revision of its flake has made stale, so the new revision is
// evaluated and built without waiting for it. A switch's activation and a push are never stopped. A deployment or cache
// that keeps superseding its jobs lets one run to its end once max_supersede_delay has passed since the first it
// stopped, so a flake that changes faster than it builds still lands something.

// ── Imports ──────────────────────────────────────────────────────────────────

import type { AgentPool } from "./agents/agent.ts";
import { short_revision } from "./nixos/flake.ts";
import type { Job, Store } from "./store.ts";

// ── Revisions ────────────────────────────────────────────────────────────────

// The commit a job's flake is pinned at, or null when it follows the branch head.
export function job_revision(command: string): string | null {
  return /[?&]rev=([0-9a-f]{40})\b/.exec(command)?.[1] ?? null;
}

// The commit a job works on: its kept revision's when it names one, else the one its command is pinned at.
export function job_commit(store: Store, job: Job): string | null {
  const kept = job.revision_id === null ? null : store.revision(job.revision_id);
  return kept?.commit ?? job_revision(job.command);
}

// ── Chains ───────────────────────────────────────────────────────────────────

interface Chain {
  // When the first job stopped in this chain started.
  since: number;
  // When the last job in it was stopped.
  last_stop: number;
}

// What an owner remembers of the jobs it superseded, one chain per job kind; kept in memory, as a restart only starts a
// chain afresh.
export class Supersessions {
  private readonly chains = new Map<string, Chain>();
  // The job of each kind let run to its end once its chain reached the limit.
  private readonly kept = new Map<string, number>();

  // Whether `job`, working on the commit `built` (job_commit), may be stopped now, or why it runs on.
  // "limit" is answered once, when the job's chain reaches max_delay and the job is the one kept.
  verdict(job: Job, revision: string, max_delay: number, now: number, built: string | null = job_revision(job.command)): "stop" | "current" | "kept" | "limit" {
    if (built === revision) return "current";
    // A job following the branch head, not fixed at a commit, that started this second may already have read the new revision.
    if (job_revision(job.command) === null && job.started_epoch >= now) return "current";
    if (this.kept.get(job.kind) === job.id) return "kept";
    this.kept.delete(job.kind);
    const chain = this.chains.get(job.kind);
    // A job that started long after the last stop follows a quiet spell, so its chain starts afresh.
    if (chain !== undefined && job.started_epoch - chain.last_stop >= max_delay) this.chains.delete(job.kind);
    const since = this.chains.get(job.kind)?.since ?? job.started_epoch;
    if (now - since >= max_delay) {
      this.chains.delete(job.kind);
      this.kept.set(job.kind, job.id);
      return "limit";
    }
    return "stop";
  }

  // Notes that `job` was stopped, extending its chain.
  stopped(job: Job, now: number): void {
    const chain = this.chains.get(job.kind);
    this.chains.set(job.kind, { since: chain?.since ?? job.started_epoch, last_stop: now });
  }
}

// ── Stopping ─────────────────────────────────────────────────────────────────

// Why a job ended when a newer revision superseded it.
// How the reason of a job a newer revision stopped begins.
export const superseded_prefix = "Superseded by revision";

export function superseded_reason(revision: string): string {
  return `${superseded_prefix} ${short_revision(revision)}`;
}

// Stops a superseded job's run and ends the job at once as superseded, so its owner never reads it as a failure;
// answers false, leaving the job alone, when its run is still waiting on its host or ended before the stop reached it.
export async function stop_superseded(store: Store, agents: AgentPool, job: Job, revision: string, now: () => number): Promise<boolean> {
  const run_id = job.run_id;
  if (run_id === null || agents.is_starting(run_id)) return false;
  const reason = superseded_reason(revision);
  try {
    const run = await agents.stop(job.agent, run_id, reason);
    if (run.state !== "stopped") return false;
  } catch {
    // An agent that cannot be reached, or will not stop the run, leaves the job alone, as false says.
    return false;
  } finally {
    agents.stopped_by(run_id, true);
  }
  store.append_output(job.id, `${reason}; stopped so the new revision runs in its place\n`);
  store.finish_job(job.id, "failed", null, reason, now());
  // A build superseded is no failure of its systems, so they count as never tried.
  store.forget_running_system_builds(job.id);
  store.add_event(job.deployment_id, now(), "info", `Job #${job.id} (${job.kind}) stopped: ${reason.toLowerCase()}`);
  return true;
}

// Notes in the history that a superseded job runs on because its chain reached max_supersede_delay.
export function note_kept(store: Store, job: Job, now: number, max_delay_words: string): void {
  store.add_event(job.deployment_id, now, "info", `Job #${job.id} (${job.kind}) runs to its end: newer revisions have superseded its kind for ${max_delay_words}`);
}
