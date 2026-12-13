// Force starting a job that waits for its host: every other X-Nix run on that host that only reads, evaluates or builds
// is frozen, and each is thawed once the forced job ends. A frozen job keeps its place in the store, marked with the job
// it is frozen for, so a restart of the server still thaws it. Activations, rollbacks and reboots are never frozen.

// ── Imports ──────────────────────────────────────────────────────────────────

import type { AgentPool } from "./agents/agent.ts";
import type { Job, JobKind, Store } from "./store.ts";

// ── Settings ─────────────────────────────────────────────────────────────────

// The kinds of job a forced one may freeze: nothing in them changes what a host runs.
export const freezable_kinds: JobKind[] = ["eval", "update", "build", "check", "build-target", "build-all", "push", "diff", "media"];

const freeze_timeout_in_seconds = 60;

// ── Freezing ─────────────────────────────────────────────────────────────────

// The runs on the host a job forced there would freeze.
export function runs_in_the_way(store: Store, host: string, forced: number, host_of: (agent: string | null) => string): Job[] {
  return store.all_running_jobs().filter((job) =>
    job.id !== forced && job.run_id !== null && job.frozen_by === null && freezable_kinds.includes(job.kind) && host_of(job.agent) === host);
}

// Freezes the jobs for the forced one, noting it in each; answers the jobs frozen, or why none could be.
export async function freeze_jobs(
  store: Store, agents: AgentPool, agent: string | null, jobs: Job[], forced: number,
): Promise<{ frozen: Job[]; error: string | null }> {
  if (jobs.length === 0) return { frozen: [], error: null };
  const run_ids = jobs.map((job) => job.run_id!);
  try {
    const result = await agents.get(agent).run({ kind: "freeze_runs", action: "freeze", run_ids }, { timeout_in_seconds: freeze_timeout_in_seconds });
    if (result.exit_code !== 0) {
      // Whatever froze is thawed again, so a failed force start leaves the host as it was.
      await agents.get(agent).run({ kind: "freeze_runs", action: "thaw", run_ids }, { timeout_in_seconds: freeze_timeout_in_seconds }).catch(() => null);
      return { frozen: [], error: (result.stderr || result.stdout).trim().slice(-400) || `freezing exited ${result.exit_code}` };
    }
  } catch (error) {
    return { frozen: [], error: (error as Error).message };
  }
  for (const job of jobs) {
    store.set_frozen_by(job.id, forced);
    store.append_output(job.id, `Frozen while job #${forced} runs, which was force started\n`);
    store.set_progress(job.id, `Frozen while job #${forced} runs`);
  }
  return { frozen: jobs, error: null };
}

// Thaws every job frozen for a job that has ended or is gone, and lets go of one that ended while frozen, as stopping it
// ends it; the thaw also resumes the daemon's processes such a job left stopped. One whose agent cannot be reached stays
// frozen and is tried again on the next call. Answers the jobs thawed.
export async function thaw_ended(store: Store, agents: AgentPool): Promise<Job[]> {
  const thawed: Job[] = [];
  const frozen = store.frozen_jobs().filter((job) => job.state !== "running" || store.job(job.frozen_by!)?.state !== "running");
  const by_agent = new Map<string | null, Job[]>();
  for (const job of frozen) by_agent.set(job.agent, [...(by_agent.get(job.agent) ?? []), job]);
  for (const [agent, jobs] of by_agent) {
    // A job that ended while frozen has no run left to thaw, but the thaw still resumes the daemon's processes it left stopped.
    const live = jobs.filter((job) => job.state === "running");
    const result = await agents.get(agent)
      .run({ kind: "freeze_runs", action: "thaw", run_ids: live.map((job) => job.run_id!) }, { timeout_in_seconds: freeze_timeout_in_seconds })
      .catch(() => null);
    if (result === null || result.exit_code !== 0) continue;
    for (const job of jobs) {
      store.set_frozen_by(job.id, null);
      if (job.state === "running") {
        store.append_output(job.id, `Thawed: job #${job.frozen_by} has ended\n`);
        store.set_progress(job.id, "Running again");
      }
      thawed.push(job);
    }
  }
  return thawed;
}
