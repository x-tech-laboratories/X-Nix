// Force starting a job that waits for its host: a held Build, or a switch waiting to build, starts now, with every
// other run on its build host that evaluates or builds frozen until it ends (see force.ts). Frozen builds no longer
// block the host (see build_gate.ts), and each cycle first thaws what was frozen for a forced job that has ended.

import type { AgentPool } from "../agents/agent.ts";
import { freeze_jobs, runs_in_the_way, thaw_ended } from "../force.ts";
import type { Store } from "../store.ts";
import type { ActionOutcome } from "../../shared/api_types.ts";
import type { DeploymentCore } from "./core.ts";
import { advance_held_build } from "./held_build.ts";
import { advance_wait } from "./switch_wait.ts";

// Thaws the jobs frozen for a force started job that has ended, one thaw at a time however many deployments cycle at once.
let thawing: Promise<unknown> | null = null;
export function thaw_once(store: Store, agents: AgentPool): Promise<unknown> {
  thawing ??= thaw_ended(store, agents).catch(() => []).finally(() => (thawing = null));
  return thawing;
}

// Starts a held Build, or a switch waiting to build, now: every other run on its build host that evaluates or builds is
// frozen until this job ends, and thawed then. Answers null when the job is neither.
export async function force_start(d: DeploymentCore, job_id: number, by: string): Promise<ActionOutcome | null> {
  const job = d.store.job(job_id);
  if (job?.state !== "running") return null;
  const evaluation = d.evaluation();
  const held = evaluation.held_build === job_id;
  const waiting = evaluation.switch_wait?.job_id === job_id ? evaluation.switch_wait : null;
  if (!held && waiting === null) return null;
  if (waiting !== null && (waiting.step !== "build" || waiting.step_job_id !== null)) {
    return { ok: false, message: `Job #${job_id} is not waiting for its host, so there is nothing to force`, job_id };
  }
  const agent = held ? job.agent : d.agent_for("build");
  const host = d.host_name(agent);
  const in_the_way = runs_in_the_way(d.store, host, job_id, (other) => d.host_name(other));
  const { frozen, error } = await freeze_jobs(d.store, d.agents, agent, in_the_way, job_id);
  if (error !== null) return { ok: false, message: `Could not freeze the runs on ${host}: ${error}`, job_id };
  const named = frozen.length === 0 ? "nothing else was running there" : `froze ${frozen.map((other) => `#${other.id} (${other.kind} of ${other.deployment_id})`).join(", ")} until it ends`;
  d.store.append_output(job_id, `${by} force started it on ${host}; ${named}\n`);
  d.store.add_event(d.id, d.now(), "warning", `${by} force started job #${job_id} (${job.kind}); ${named}`);
  if (held) await advance_held_build(d, d.store.job(job_id)!);
  else await advance_wait(d, d.store.job(job_id)!, waiting!);
  return { ok: true, message: `Force started job #${job_id}; ${named}`, job_id };
}
