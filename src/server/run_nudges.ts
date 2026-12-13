// Keeps an attach open on every running job's long run, so new output or the run's end makes its owner poll at once
// instead of waiting out `job_poll`. The poll stays the one path that copies output and finishes jobs; an attach only
// says when to poll, so a dropped one costs nothing but the old wait, and it is opened again on the next scan.

// ── Imports ──────────────────────────────────────────────────────────────────

import type { AgentPool } from "./agents/agent.ts";
import type { Store } from "./store.ts";

// ── Shapes ───────────────────────────────────────────────────────────────────

// What an attach hands back: X-App's CommandStream, as far as it is used here.
interface Attached {
  stdout: NodeJS.ReadableStream;
  done: Promise<unknown>;
  stop: () => void;
}

type Attachable = { attach?: (run_id: string, offset: number) => Attached };

export interface RunNudgeOptions {
  // How often running jobs are looked for, to attach to new ones, in milliseconds.
  scan_in_milliseconds?: number;
  // The least time between two pokes of one owner while output keeps coming, in milliseconds.
  throttle_in_milliseconds?: number;
}

// ── Nudges ───────────────────────────────────────────────────────────────────

export class RunNudges {
  private readonly store: Store;
  private readonly agents: AgentPool;
  private readonly poke: (owner_id: string) => void;
  private readonly scan_in_milliseconds: number;
  private readonly throttle_in_milliseconds: number;
  // The open attach of each running job, by job id.
  private readonly attached = new Map<number, Attached>();
  // When each owner was last poked, and the poke held back for it while it is throttled.
  private readonly poked = new Map<string, number>();
  private readonly held = new Map<string, ReturnType<typeof setTimeout>>();
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(store: Store, agents: AgentPool, poke: (owner_id: string) => void, options: RunNudgeOptions = {}) {
    this.store = store;
    this.agents = agents;
    this.poke = poke;
    this.scan_in_milliseconds = options.scan_in_milliseconds ?? 5000;
    this.throttle_in_milliseconds = options.throttle_in_milliseconds ?? 1000;
  }

  start(): void {
    if (this.timer !== null) return;
    this.scan();
    this.timer = setInterval(() => this.scan(), this.scan_in_milliseconds);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
    for (const attach of this.attached.values()) attach.stop();
    this.attached.clear();
    for (const timer of this.held.values()) clearTimeout(timer);
    this.held.clear();
  }

  // Attaches to every running job not yet attached to, and lets go of jobs no longer running.
  scan(): void {
    let running;
    try {
      running = this.store.all_running_jobs();
    } catch {
      // A store closed or busy is scanned again next time.
      return;
    }
    const ids = new Set(running.map((job) => job.id));
    for (const [id, attach] of this.attached) {
      if (ids.has(id)) continue;
      attach.stop();
      this.attached.delete(id);
    }
    for (const job of running) {
      if (job.run_id === null || this.attached.has(job.id)) continue;
      const agent = this.agents.get(job.agent) as Attachable;
      if (typeof agent.attach !== "function") continue;
      let attach: Attached;
      try {
        attach = agent.attach(job.run_id, job.output_offset);
      } catch {
        // An agent that cannot attach leaves the job to its poll.
        continue;
      }
      this.attached.set(job.id, attach);
      const owner = job.deployment_id;
      attach.stdout.on("data", () => this.nudge(owner));
      attach.stdout.on("error", () => {});
      void attach.done.then(
        () => this.ended(job.id, attach, owner),
        () => this.ended(job.id, attach, owner),
      );
    }
  }

  private ended(job_id: number, attach: Attached, owner: string): void {
    if (this.attached.get(job_id) === attach) this.attached.delete(job_id);
    this.nudge(owner);
  }

  // Pokes the owner now, or once its throttle has passed when it was poked just before.
  private nudge(owner: string): void {
    if (this.held.has(owner)) return;
    const wait = (this.poked.get(owner) ?? 0) + this.throttle_in_milliseconds - Date.now();
    const fire = () => {
      this.held.delete(owner);
      this.poked.set(owner, Date.now());
      this.poke(owner);
    };
    if (wait <= 0) fire();
    else this.held.set(owner, setTimeout(fire, wait));
  }
}
