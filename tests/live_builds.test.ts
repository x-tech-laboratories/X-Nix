import { describe, expect, it } from "vitest";

import { AgentPool } from "../src/server/agents/agent.ts";
import { build_translation, tend_build } from "../src/server/live_builds.ts";
import type { BuildProgress } from "../src/server/nixos/build_log.ts";
import { Store, type JobKind } from "../src/server/store.ts";
import { defined } from "./helpers/defined.ts";
import { FakeAgent, result } from "./fake_agent.ts";

const app = "/nix/store/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-app-1.0.drv";
const hello = "/nix/store/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb-hello-2.12.drv";

const build_command = "nix build --log-format internal-json -v .#app";

// A store holding one running job of this kind and command, run by the server's own host's agent.
function with_job(kind: JobKind, command = build_command) {
  const store = new Store(":memory:");
  const agent = new FakeAgent();
  const agents = new AgentPool("server", agent);
  const id = store.create_job({ deployment_id: "web", kind, command, agent: null, run_id: "run-1", trigger: "manual", started_epoch: 1_800_000_000 });
  return { store, agent, agents, job: () => defined(store.job(id)) };
}

const nix = (entry: object) => `@nix ${JSON.stringify(entry)}\n`;
const message = (msg: string) => nix({ action: "msg", level: 0, msg });
const start_build = (id: number, path: string) => nix({ action: "start", id, type: 105, text: "", fields: [path] });

function live(store: Store, job_id: number): BuildProgress {
  return JSON.parse(defined(defined(store.job(job_id)).live)) as BuildProgress;
}

describe("build_translation", () => {
  it("is null for a job whose nix prints no structured log", () => {
    const { store, job } = with_job("eval", "nix eval --raw .#app");

    expect(build_translation(store, job(), () => 0)).toBeNull();
  });

  it("reads the structured log into the job's live progress, answering the readable lines", () => {
    const { store, job } = with_job("build");
    const translate = defined(build_translation(store, job(), () => 1_800_000_100));

    const text = translate(job(), message("these 2 derivations will be built:") + message(`  ${hello}`) + message(`  ${app}`) + start_build(1, hello), false);

    expect(text).toBe(`these 2 derivations will be built:\n  ${hello}\n  ${app}\n`);
    const progress = live(store, job().id);
    expect(Object.keys(progress.planned)).toEqual([hello, app]);
    expect(progress.planned[hello]).toMatchObject({ state: "building", started_epoch: 1_800_000_100 });
    expect(Object.values(progress.activities).map((activity) => activity.name)).toEqual(["hello-2.12"]);
  });

  it("keeps a line split across pieces until it ends, and stops what was running once the run ends", () => {
    const { store, job } = with_job("build");
    const translate = defined(build_translation(store, job(), () => 1_800_000_200));
    const line = start_build(1, hello);

    expect(translate(job(), line.slice(0, 20), false)).toBe("");
    expect(translate(job(), line.slice(20), false)).toBe("");
    expect(Object.keys(live(store, job().id).activities)).toHaveLength(1);
    translate(job(), "", true);

    expect(live(store, job().id).activities).toEqual({});
  });
});

describe("tend_build", () => {
  it("does nothing for a job whose nix prints no structured log", async () => {
    const { store, agent, agents, job } = with_job("build", "nixos-rebuild build");

    expect(await tend_build(store, agents, job())).toBe(false);
    expect(agent.operations).toEqual([]);
    expect(job().progress).toBeNull();
  });

  it("reads the needs of newly planned derivations from the agent, once, and names the build's progress", async () => {
    const { store, agent, agents, job } = with_job("build");
    const translate = defined(build_translation(store, job(), () => 0));
    translate(job(), message("these 2 derivations will be built:") + message(`  ${hello}`) + message(`  ${app}`) + start_build(1, hello), false);
    agent.answers.push(['"kind":"derivations"', result(0, JSON.stringify({ [app]: [hello], [hello]: [] }))]);

    expect(await tend_build(store, agents, job())).toBe(true);
    expect(await tend_build(store, agents, job())).toBe(true);

    expect(agent.operations).toEqual([{ kind: "derivations", derivations: [hello, app], planned: [hello, app] }]);
    expect(live(store, job().id).planned[app]?.needs).toEqual([hello]);
    expect(job().progress).toBe("Built 0, building 1; downloaded 0");
  });

  it("reads a derivation the agent could not read as needing nothing, so it is not asked again", async () => {
    const { store, agent, agents, job } = with_job("build");
    defined(build_translation(store, job(), () => 0))(job(), message("this derivation will be built:") + message(`  ${app}`), false);
    agent.answers.push(['"kind":"derivations"', result(1, "", "error: cannot read")]);

    await tend_build(store, agents, job());
    await tend_build(store, agents, job());

    expect(agent.operations).toHaveLength(1);
    expect(live(store, job().id).planned[app]?.needs).toEqual([]);
  });

  it("names a switch's progress only while something builds", async () => {
    const { store, agents, job } = with_job("switch");
    const translate = defined(build_translation(store, job(), () => 0));

    expect(await tend_build(store, agents, job())).toBe(false);
    expect(job().progress).toBeNull();

    translate(job(), start_build(1, hello), false);
    expect(await tend_build(store, agents, job())).toBe(true);
    expect(job().progress).toBe("Built 0, building 1; downloaded 0");
  });

  it("always names the progress of a job that only builds, building or not", async () => {
    const { store, agents, job } = with_job("build-all");

    expect(await tend_build(store, agents, job())).toBe(true);
    expect(job().progress).toBe("Built 0; downloaded 0");
  });
});
