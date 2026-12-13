// The attaches that make a running job's owner poll as soon as its run writes or ends.

import { PassThrough } from "node:stream";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { AgentPool } from "../src/server/agents/agent.ts";
import { RunNudges } from "../src/server/run_nudges.ts";
import type { Job, Store } from "../src/server/store.ts";

interface FakeAttach {
  run_id: string;
  offset: number;
  stdout: PassThrough;
  end: () => void;
  stopped: boolean;
}

function harness(jobs: Partial<Job>[], attachable = true) {
  const attaches: FakeAttach[] = [];
  const pokes: string[] = [];
  let running = jobs;
  const store = { all_running_jobs: () => running } as unknown as Store;
  const agent = attachable
    ? {
        attach: (run_id: string, offset: number) => {
          let end = () => {};
          const done = new Promise<void>((resolve) => (end = resolve));
          const attach: FakeAttach = { run_id, offset, stdout: new PassThrough(), end, stopped: false };
          attaches.push(attach);
          return { stdout: attach.stdout, done, stop: () => (attach.stopped = true) };
        },
      }
    : {};
  const agents = { get: () => agent } as unknown as AgentPool;
  const nudges = new RunNudges(store, agents, (owner) => pokes.push(owner), { scan_in_milliseconds: 60_000, throttle_in_milliseconds: 1000 });
  return { nudges, attaches, pokes, set_running: (next: Partial<Job>[]) => (running = next) };
}

const job = (id: number, owner: string, run_id: string | null = `run-${id}`): Partial<Job> => ({ id, deployment_id: owner, agent: "host", run_id, output_offset: 42 });

describe("run nudges", () => {
  afterEach(() => vi.useRealTimers());

  it("attaches to each running job from its output offset, once", () => {
    const { nudges, attaches } = harness([job(1, "fleet"), job(2, "pi", null)]);
    nudges.scan();
    nudges.scan();
    expect(attaches.map(({ run_id, offset }) => [run_id, offset])).toEqual([["run-1", 42]]);
    nudges.stop();
  });

  it("pokes the owner on new output, at most once a second while it keeps coming", () => {
    vi.useFakeTimers();
    const { nudges, attaches, pokes } = harness([job(1, "fleet")]);
    nudges.scan();
    attaches[0]!.stdout.write("a");
    attaches[0]!.stdout.write("b");
    attaches[0]!.stdout.write("c");
    expect(pokes).toEqual(["fleet"]);
    vi.advanceTimersByTime(1000);
    expect(pokes).toEqual(["fleet", "fleet"]);
    nudges.stop();
  });

  it("pokes the owner when the run ends, and attaches again while the job still runs", async () => {
    const { nudges, attaches, pokes } = harness([job(1, "fleet")]);
    nudges.scan();
    attaches[0]!.end();
    await Promise.resolve();
    await Promise.resolve();
    expect(pokes).toEqual(["fleet"]);
    nudges.scan();
    expect(attaches).toHaveLength(2);
    nudges.stop();
  });

  it("lets go of a job no longer running, and of everything when stopped", () => {
    const { nudges, attaches, set_running } = harness([job(1, "fleet"), job(2, "pi")]);
    nudges.scan();
    set_running([job(2, "pi")]);
    nudges.scan();
    expect(attaches.map((attach) => attach.stopped)).toEqual([true, false]);
    nudges.stop();
    expect(attaches[1]!.stopped).toBe(true);
  });

  it("leaves a job to its poll when its agent cannot attach", () => {
    const { nudges, attaches } = harness([job(1, "fleet")], false);
    nudges.scan();
    expect(attaches).toHaveLength(0);
    nudges.stop();
  });
});
