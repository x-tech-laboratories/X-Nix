import { describe, expect, it } from "vitest";

import { AgentError, AgentPool } from "../src/server/agents/agent.ts";
import { flake_settings } from "../src/server/config.ts";
import type { CandidateBuilder } from "../src/server/deployment/jobs.ts";
import { Flake, pending_retry_cap_in_seconds, type FlakeGithub, type WatchedHeads } from "../src/server/flake.ts";
import type { JobToken, WorkflowRun } from "../src/server/github_app.ts";
import type { Operation } from "../src/shared/operations.ts";
import { stop_job } from "../src/server/runs.ts";
import { Store } from "../src/server/store.ts";
import type { RunResult } from "../src/server/agents/agent.ts";
import { clock, collect, FakeAgent, make_deployment, metadata, result, shown_command } from "./fake_agent.ts";

// ── Setup ────────────────────────────────────────────────────────────────────

// nixpkgs follows a channel branch on GitHub and home a Git remote's default branch.
const originals = {
  nixpkgs: { type: "github", owner: "NixOS", repo: "nixpkgs", ref: "nixos-26.05" },
  home: { type: "git", url: "https://git.example.org/me/home.git" },
};

// `also` hears each change too, as the deployments and caches naming the flake do.
function make_flake(
  values: Record<string, unknown> = {}, auto_switched_by: string[] = [], also: (flake: Flake, job_id: number | null) => void = () => {}, github?: FlakeGithub,
  candidate_builders?: () => CandidateBuilder[], agents?: (pool: AgentPool) => void,
) {
  const store = new Store(":memory:");
  const agent = new FakeAgent();
  const pool = new AgentPool("host", agent);
  agents?.(pool);
  agent.answers.push(["flake metadata", metadata({ inputs: { nixpkgs: clock.now - 86400, home: clock.now - 3 * 86400 }, originals })]);
  const updated: string[] = [];
  // The job each change names as having caused it, null for a read.
  const causes: (number | null)[] = [];
  let passed = 0;
  const flake = new Flake(flake_settings({ id: "config", url: "/etc/nixos", ...values }), {
    store, agents: pool, now: () => clock.now + passed, on_updated: (changed, job_id) => void (updated.push(changed.id), causes.push(job_id), also(changed, job_id)),
    auto_switched_by: () => auto_switched_by, ...(github === undefined ? {} : { github }), ...(candidate_builders === undefined ? {} : { candidate_builders, checked_attributes: () => candidate_builders().map((builder) => builder.id) }),
  });
  // Moves this flake's clock on.
  const pass = (seconds: number) => void (passed += seconds);
  return { flake, agent, store, updated, causes, pass };
}

// What the remote heads read answers when nixpkgs's branch is at the commit and home is where its lock has it.
function heads(nixpkgs: string): RunResult {
  return result(0, JSON.stringify([
    { exit_code: 0, heads: { "refs/heads/nixos-26.05": nixpkgs }, error: "" },
    { exit_code: 0, heads: { HEAD: "0".repeat(40) }, error: "" },
  ]));
}

// Moves the handled update slot some days back, as if its slots since had passed unrun.
function rewind_update(flake: Flake, store: Store, days = 1): void {
  const state = flake.state();
  store.save_evaluation(flake.id, { ...state, scheduled_update: state.scheduled_update! - days * 86400 });
}

// ── Reading ──────────────────────────────────────────────────────────────────

describe("a flake", () => {
  it("reads its revision and each locked input", async () => {
    const { flake } = make_flake();

    await flake.cycle();

    const reading = flake.reading()!;
    expect(reading.status).toBe("online");
    expect(reading.revision).toBe("f".repeat(40));
    expect(reading.inputs.map((input) => [input.name, input.last_modified_epoch])).toEqual([["nixpkgs", clock.now - 86400], ["home", clock.now - 3 * 86400]]);
    expect(reading.oldest_input).toBe("home");
    expect(reading.host).toBeNull();
  });

  it("warns about stale inputs only when max_input_age is set", async () => {
    const limited = make_flake({ max_input_age: "2d" });
    await limited.flake.cycle();
    expect(limited.flake.reading()?.status).toBe("warning");

    const unlimited = make_flake();
    await unlimited.flake.cycle();
    expect(unlimited.flake.reading()?.status).toBe("online");
  });

  it("warns when updates land unchecked on a flake deployments switch to by themselves", async () => {
    const texts = async (flake: Flake) => (await flake.cycle(), flake.reading()!.messages.filter((message) => message.level !== "info"));

    const unchecked = make_flake({ check_update: "none" }, ["Web", "Database"]);
    expect(await texts(unchecked.flake)).toEqual([{ level: "warning", text: "Updates land unchecked, and Web, Database switch to them automatically: set check_update to evaluate or build" }]);
    expect(unchecked.flake.reading()!.status).toBe("warning");

    for (const [values, switching] of [[{ check_update: "none" }, []], [{ check_update: "evaluate" }, ["Web"]], [{}, ["Web"]], [{ check_update: "none", input_check_interval: null }, ["Web"]]] as const) {
      const { flake } = make_flake(values, [...switching]);
      expect(await texts(flake)).toEqual([]);
    }
    const scheduled = make_flake({ check_update: "none", input_check_interval: null, update_at: "02:00" }, ["Web"]);
    expect((await texts(scheduled.flake)).map((message) => message.level)).toEqual(["warning"]);
  });

  it("notes that every input moving upstream lands at once, naming the options that narrow it", async () => {
    const github = { url: "github:owner/config", push_ssh_key: "/var/lib/x-nix/push-identity" };
    const note = async (values: Record<string, unknown>) => {
      const { flake } = make_flake(values);
      await flake.cycle();
      return flake.reading()!.messages.find((message) => message.text.startsWith("Any input that moves upstream"));
    };

    expect(await note({})).toEqual({ level: "info", text: "Any input that moves upstream is updated and lands on the branch at once: set watch_inputs to pick which" });
    expect((await note(github))?.text).toContain("or land_update to pull_request to review each one");
    expect(await note({ watch_inputs: ["home"] })).toBeUndefined();
    expect(await note({ input_check_interval: null })).toBeUndefined();
    expect(await note({ ...github, land_update: "pull_request", access_tokens_file: "/etc/x-nix/forge.conf" })).toBeUndefined();
    const { flake } = make_flake();
    await flake.cycle();
    expect(flake.reading()!.status).toBe("online");
  });

  it("reads its metadata again only once its interval has passed", async () => {
    const { flake, agent, pass } = make_flake();
    const reads = () => agent.commands.filter((command) => command.includes("flake metadata")).length;
    await flake.cycle();
    await flake.cycle();
    expect(reads()).toBe(1);

    pass(3600);
    await flake.cycle();
    await flake.cycle({ force_eval: true });

    expect(reads()).toBe(3);
  });

  it("keeps what it last read when a read fails", async () => {
    const { flake, agent, pass } = make_flake();
    await flake.cycle();
    agent.answers.unshift(["flake metadata", result(1, "", "error: unable to download")]);
    pass(3600);

    await flake.cycle();

    expect(flake.reading()).toMatchObject({ status: "unavailable", revision: "f".repeat(40), metadata_error: "error: unable to download" });
  });

  it("has everything naming it evaluate once a read finds it changed", async () => {
    const { flake, agent, updated, causes, pass } = make_flake();
    await flake.cycle();
    pass(3600);
    await flake.cycle();
    expect(updated).toEqual([]);

    agent.answers.unshift(["flake metadata", metadata({ revision: "a".repeat(40) })]);
    pass(3600);
    await flake.cycle();

    expect(updated).toEqual(["config"]);
    expect(causes).toEqual([null]);
  });
});

// ── Update ───────────────────────────────────────────────────────────────────

describe("the update", () => {
  it("writes a local checkout's lock, then has everything naming the flake evaluate", async () => {
    const { flake, agent, updated, causes } = make_flake();

    const outcome = await flake.update();
    expect(outcome.ok).toBe(true);
    expect(shown_command(flake.running_job()?.command ?? "")).toContain("sudo -n nix --extra-experimental-features 'nix-command flakes' flake update --flake /etc/nixos --refresh");
    agent.end(agent.last_run("flake update")!, "• Updated input 'nixpkgs'\n", 0);
    await flake.cycle();

    expect(flake.running_job()).toBeNull();
    expect(flake.state().last_update).toMatchObject({ succeeded: true, summary: "• Updated input 'nixpkgs'" });
    expect(updated).toEqual(["config"]);
    // What the update makes evaluate names it as their parent.
    expect(causes).toEqual([outcome.job_id]);
  });

  it("pushes a github: flake back with its key, and refuses one without", async () => {
    const keyed = make_flake({ url: "github:owner/config", push_ssh_key: "/var/lib/x-nix/deploy_key" });
    expect((await keyed.flake.update()).ok).toBe(true);
    expect(JSON.parse(keyed.flake.running_job()!.command)).toMatchObject({ kind: "timed", seconds: 7200, operation: { kind: "github_update", ssh_url: "git@github.com:owner/config.git" } });

    const keyless = make_flake({ url: "github:owner/config" });
    const refused = await keyless.flake.update();
    expect(refused.ok).toBe(false);
    expect(refused.message).toContain("push_ssh_key");
  });

  it("warns once it has failed, and tells nothing to evaluate", async () => {
    const { flake, agent, updated } = make_flake();
    await flake.update();
    agent.end(agent.last_run("flake update")!, "error: cannot write lock\n", 1);

    await flake.cycle();

    expect(flake.reading()?.status).toBe("warning");
    expect(flake.reading()?.messages.some((message) => message.text.startsWith("The last update failed"))).toBe(true);
    expect(updated).toEqual([]);
  });
});

// ── The server's GitHub App ──────────────────────────────────────────────────

describe("with the server's GitHub App", () => {
  const token = "ghs_secret0123456789abcdefABCDEF";

  // A GitHub App that answers every job with the token given, or fails with the error, keeping what each job asked.
  function fake_app(answer: JobToken | null | Error) {
    const asked: { repository: string | null; lasting: number | undefined }[] = [];
    const github: FlakeGithub = {
      connected: () => true,
      job_token: async (repository, lasting) => {
        asked.push({ repository, lasting });
        if (answer instanceof Error) throw answer;
        return answer;
      },
    };
    return { github, asked };
  }

  const installed = { token, repository: true, nix: true };
  const pull_request = { url: "github:owner/config", land_update: "pull_request", merge_pull_request: "squash", input_check_interval: null };

  it("hands a github: flake's update the token on its stdin and keeps it out of the job's command, output and history", async () => {
    const app = fake_app(installed);
    const { flake, agent, store } = make_flake({ url: "github:owner/config" }, [], () => {}, app.github);

    const outcome = await flake.update();

    expect(outcome.ok).toBe(true);
    expect(app.asked.at(-1)).toEqual({ repository: "owner/config", lasting: 7200 });
    const run = agent.long_runs.at(-1)!;
    expect(run.stdin).toBe(token);
    expect(run.operation).toMatchObject({ kind: "timed", operation: { kind: "github_token", nix: true, operation: { kind: "github_update", https_url: "https://github.com/owner/config.git", ssh_key: null } } });
    agent.end(run, "Opened pull request https://github.com/owner/config/pull/8\n", 0);
    await flake.cycle();
    const job = store.job(outcome.job_id!)!;
    expect(job.state).toBe("succeeded");
    expect(job.command).not.toContain(token);
    expect(job.output).not.toContain(token);
    expect(JSON.stringify(store.events("config"))).not.toContain(token);
  });

  it("reads the flake with the token, for nix alone, and tends the pull request with it", async () => {
    const app = fake_app(installed);
    const { flake, agent } = make_flake(pull_request, [], () => {}, app.github);

    await flake.cycle();

    const read = agent.operations.findIndex((operation) => operation.kind === "github_token" && operation.operation.kind === "programs");
    expect(read).toBeGreaterThanOrEqual(0);
    expect(agent.stdins[read]).toBe(token);
    const tend = agent.operations.findIndex((operation) => operation.kind === "github_token" && operation.operation.kind === "tend_pull_request");
    expect(agent.operations[tend]).toMatchObject({ nix: false, operation: { pull_request: { run_token: true } } });
    expect(agent.stdins[tend]).toBe(token);
    expect(agent.commands.join("\n")).not.toContain(token);
  });

  it("uses the flake's own settings when the App gives no token, and refuses an update with nothing to push with", async () => {
    const app = fake_app(null);
    const { flake, agent, store } = make_flake({ ...pull_request, access_tokens_file: "/etc/x-nix/tokens.conf" }, [], () => {}, app.github);

    await flake.cycle();
    expect(agent.operations[0]).toMatchObject({ kind: "nix_config", file: "/etc/x-nix/tokens.conf" });
    expect(agent.stdins.every((stdin) => stdin === null)).toBe(true);
    // Neither the App's installation nor a push_ssh_key opened a pull request, so none is looked after.
    expect(agent.operations.some((operation) => operation.kind === "tend_pull_request")).toBe(false);

    const outcome = await flake.update();
    expect(outcome.ok).toBe(false);
    expect(outcome.message).toBe("Could not start the update: The server's GitHub App is not installed on owner/config, and the flake names no push_ssh_key");
    expect(store.job(outcome.job_id!)?.state).toBe("failed");
    expect(agent.long_runs).toHaveLength(0);
  });

  it("logs once that the App gave no token, and goes on with the flake's own settings", async () => {
    const app = fake_app(new Error("GitHub answered 401"));
    const { flake, agent, store, pass } = make_flake({ url: "github:owner/config", push_ssh_key: "/k" }, [], () => {}, app.github);

    await flake.cycle();
    pass(7200);
    await flake.cycle();

    const warnings = store.events("config").filter((event) => event.message.startsWith("Could not take a token from the server's GitHub App"));
    expect(warnings).toHaveLength(1);
    expect(agent.operations[0]?.kind).toBe("programs");
    expect((await flake.update()).ok).toBe(true);
    expect(agent.long_runs.at(-1)).toMatchObject({ stdin: null, operation: { operation: { kind: "github_update", ssh_key: "/k" } } });
  });
});

// ── Pull request upkeep ──────────────────────────────────────────────────────

describe("the update's pull request", () => {
  const merging = { url: "github:owner/config", push_ssh_key: "/var/lib/x-nix/deploy_key", land_update: "pull_request", access_tokens_file: "/etc/x-nix/tokens.conf", merge_pull_request: "squash", input_check_interval: null };
  const tended = (action: string, reason: string | null = null) => result(0, `${JSON.stringify({ action, number: 9, url: "https://github.com/owner/config/pull/9", reason })}\n`);

  it("is looked after each cycle only when X-Nix merges it itself", async () => {
    const tending = make_flake(merging);
    await tending.flake.cycle();
    expect(tending.agent.operations.some((operation) => operation.kind === "tend_pull_request")).toBe(true);

    const by_hand = make_flake({ ...merging, merge_pull_request: undefined });
    await by_hand.flake.cycle();
    expect(by_hand.agent.operations.some((operation) => operation.kind === "tend_pull_request")).toBe(false);
  });

  it("logs bringing it up to date", async () => {
    const { flake, agent, store } = make_flake(merging);
    agent.answers.unshift(["tend_pull_request", tended("updated", "the base branch moved past it")]);
    await flake.cycle();
    expect(store.events("config").some((event) => event.message === "Brought pull request #9 up to date with its base branch")).toBe(true);
  });

  it("updates afresh once interval has passed after it was closed", async () => {
    const { flake, agent, store, pass } = make_flake(merging);
    agent.answers.unshift(["tend_pull_request", tended("closed", "its checks failed")]);

    await flake.cycle();
    expect(store.events("config").some((event) => event.message === "Closed pull request #9 because its checks failed; updating again in 1 hour")).toBe(true);
    agent.answers.shift();
    await flake.cycle();
    expect(flake.running_job()).toBeNull();

    pass(3600);
    await flake.cycle();
    expect(flake.running_job()).toMatchObject({ kind: "update", trigger: "retry after its pull request closed" });
    expect(flake.state().retry_update_epoch).toBeNull();
  });

  // A flake whose update opened pull request #9 and was read, answering the update job's id.
  async function opened(values: Record<string, unknown> = merging, line = "Opened pull request https://github.com/owner/config/pull/9", also?: (flake: Flake, job_id: number | null) => void) {
    const harness = make_flake(values, [], also);
    await harness.flake.cycle();
    const outcome = await harness.flake.update();
    harness.agent.end(harness.agent.last_run('"kind":"github_update"')!, `${line}\n`, 0);
    await harness.flake.cycle();
    harness.updated.length = 0;
    harness.causes.length = 0;
    return { ...harness, job_id: outcome.job_id! };
  }

  it("reads the flake as soon as the pull request it watched merged, naming the update job as the cause", async () => {
    const { flake, agent, store, updated, causes, job_id } = await opened();
    expect(flake.state().watched_pull_request).toEqual({ number: 9, update_job_id: job_id });
    expect(flake.idle_interval()).toBe(60);
    agent.answers.unshift(["tend_pull_request", tended("merged")], ["flake metadata", metadata({ revision: "a".repeat(40) })]);

    await flake.cycle();

    expect(agent.operations.filter((operation) => operation.kind === "tend_pull_request").at(-1)).toMatchObject({ watched: 9 });
    expect(store.events("config").some((event) => event.message === "Pull request #9 merged; reading the flake")).toBe(true);
    expect(flake.reading()?.revision).toBe("a".repeat(40));
    expect([updated, causes]).toEqual([["config"], [job_id]]);
    expect(flake.state().watched_pull_request).toBeNull();
    expect(flake.idle_interval()).toBe(3600);
  });

  it("has a deployment naming the flake evaluate the merged revision as a child of the update", async () => {
    const deployment = make_deployment();
    let listening = false;
    const { flake, agent, job_id } = await opened(merging, undefined, (_, cause) => listening && deployment.deployment.request_evaluation(cause));
    listening = true;
    agent.answers.unshift(["tend_pull_request", tended("merged")], ["flake metadata", metadata({ revision: "a".repeat(40) })]);

    await flake.cycle();
    await collect(deployment);

    expect(deployment.store.jobs({ kind: "eval" })[0]?.parent_job_id).toBe(job_id);
  });

  it("reads nothing once the pull request it watched closed without merging", async () => {
    const { flake, agent, store, updated } = await opened();
    agent.answers.unshift(["tend_pull_request", tended("unmerged", "it was closed without merging")]);

    await flake.cycle();

    expect(store.events("config").some((event) => event.message === "Pull request #9 was closed without merging")).toBe(true);
    expect(updated).toEqual([]);
    expect(flake.state()).toMatchObject({ watched_pull_request: null });
    expect(flake.state().retry_update_epoch ?? null).toBeNull();
  });

  it("learns the number of a pull request its update named without one, and forgets it once X-Nix closes it", async () => {
    const { flake, agent, job_id } = await opened(merging, "Updated pull request somewhere");
    expect(flake.state().watched_pull_request).toEqual({ number: null, update_job_id: job_id });
    agent.answers.unshift(["tend_pull_request", tended("waiting")]);
    await flake.cycle();
    expect(flake.state().watched_pull_request).toEqual({ number: 9, update_job_id: job_id });

    agent.answers.shift();
    agent.answers.unshift(["tend_pull_request", tended("closed", "its checks failed")]);
    await flake.cycle();
    expect(flake.state().watched_pull_request).toBeNull();
  });

  it("watches nothing after an update that opened no pull request", async () => {
    const { flake } = await opened(merging, "Pushed the new lock to main");
    expect(flake.state().watched_pull_request ?? null).toBeNull();
  });

  it("logs a failing look once, and again once it works", async () => {
    const { flake, agent, store } = make_flake(merging);
    agent.answers.unshift(["tend_pull_request", result(0, "not json\n")]);
    await flake.cycle();
    agent.answers.shift();
    agent.answers.unshift(["tend_pull_request", tended("waiting")]);
    await flake.cycle();
    expect(store.events("config").map((event) => event.message)).toEqual(expect.arrayContaining([
      "Could not look after the update's pull request: not json", "Looking after the update's pull request works again",
    ]));
  });

  it("logs a failing look once", async () => {
    const { flake, agent, store } = make_flake(merging);
    agent.answers.unshift(["tend_pull_request", result(1, "", "GitHub did not list the open pull requests: 401")]);
    await flake.cycle();
    await flake.cycle();
    expect(store.events("config").filter((event) => event.message.startsWith("Could not look after the update's pull request"))).toHaveLength(1);
  });
});

// ── Input check ──────────────────────────────────────────────────────────────

describe("the input check", () => {
  it("asks each input's remote with git ls-remote, every minute by default", async () => {
    const { flake, agent } = make_flake();
    agent.answers.unshift(["remote_heads", heads("0".repeat(40))]);

    await flake.cycle();

    expect(flake.idle_interval()).toBe(60);
    expect(agent.operations.find((operation) => operation.kind === "remote_heads")).toEqual({
      kind: "remote_heads",
      remotes: [
        { url: "https://github.com/NixOS/nixpkgs", refs: ["refs/heads/nixos-26.05", "refs/tags/nixos-26.05", "refs/tags/nixos-26.05^{}"] },
        { url: "https://git.example.org/me/home.git", refs: ["HEAD"] },
      ],
    });
    expect(flake.running_job()).toBeNull();
  });

  it("updates once an input moves upstream, and only once for that commit", async () => {
    const { flake, agent, store } = make_flake();
    agent.answers.unshift(["remote_heads", heads("a".repeat(40))]);

    await flake.cycle();

    expect(flake.running_job()).toMatchObject({ kind: "update", trigger: "input nixpkgs" });
    expect(store.events("config").some((event) => event.message === "nixpkgs moved upstream; updating")).toBe(true);
    agent.end(agent.last_run("flake update")!, "error: cannot write lock\n", 1);
    await flake.cycle();
    await flake.cycle();
    expect(agent.long_runs).toHaveLength(1);

    agent.answers.unshift(["remote_heads", heads("b".repeat(40))]);
    await flake.cycle();
    expect(agent.long_runs).toHaveLength(2);
  });

  it("watches only watch_inputs, and nothing with input_check_interval null", async () => {
    const watched = make_flake({ watch_inputs: ["home"] });
    watched.agent.answers.unshift(["remote_heads", heads("a".repeat(40))]);
    await watched.flake.cycle();
    expect(watched.flake.watched_inputs().map((input) => input.name)).toEqual(["home"]);
    expect(watched.flake.running_job()).toBeNull();

    const off = make_flake({ input_check_interval: null });
    await off.flake.cycle();
    expect(off.flake.idle_interval()).toBe(3600);
    expect(off.agent.operations.some((operation) => operation.kind === "remote_heads")).toBe(false);
  });

  it("logs a failing check once", async () => {
    const { flake, agent, store } = make_flake();
    const failing = [{ exit_code: 128, heads: {}, error: "fatal: unable to access" }, { exit_code: 0, heads: {}, error: "" }];
    agent.answers.unshift(["remote_heads", result(0, JSON.stringify(failing))]);

    await flake.cycle();
    await flake.cycle();

    expect(store.events("config").filter((event) => event.message.startsWith("Could not check the inputs"))).toHaveLength(1);
    expect(flake.state().input_check_error).toBe("nixpkgs: fatal: unable to access");
  });
});

// ── Head watcher ─────────────────────────────────────────────────────────────

// What a head watcher's poll hands the flake: nixpkgs and home at these heads, unless refused.
function watched(values: { own?: string; nixpkgs?: string; home?: string; refused?: string[] } = {}): WatchedHeads {
  const inputs = new Map<string, { revision: string; committed_epoch: number | null }>();
  if (values.nixpkgs !== undefined) inputs.set("nixpkgs", { revision: values.nixpkgs, committed_epoch: clock.now - 600 });
  if (values.home !== undefined) inputs.set("home", { revision: values.home, committed_epoch: null });
  return { own: values.own === undefined ? null : { revision: values.own, committed_epoch: clock.now }, inputs, refused: new Set(values.refused ?? []) };
}

// The argv of the update a long run started, wherever the operation keeps it.
function update_argv(operation: Operation): string[] {
  const inner = operation.kind === "timed" ? operation.operation : operation;
  return inner.kind === "programs" ? inner.steps[0]!.argv : [];
}

describe("the head watcher's heads", () => {
  const moved = "a".repeat(40);
  const current = "0".repeat(40);

  it("update only the inputs taken at once that moved, once per head, and not while the fleet is frozen", async () => {
    const { flake, agent, store } = make_flake({ watch_inputs: ["nixpkgs"] });
    await flake.cycle();
    store.set_fleet_freeze({ reason: "", by: "ada", since_epoch: 1_799_000_000 });
    await flake.take_watched_heads(watched({ nixpkgs: moved, home: current }));
    expect(flake.running_job()).toBeNull();

    store.set_fleet_freeze(null);
    await flake.take_watched_heads(watched({ nixpkgs: moved, home: current }));
    expect(flake.running_job()).toMatchObject({ kind: "update", trigger: "input nixpkgs" });
    expect(update_argv(agent.long_runs[0]!.operation)).toEqual(expect.arrayContaining(["update", "nixpkgs", "--flake", "/etc/nixos"]));
    expect(update_argv(agent.long_runs[0]!.operation).indexOf("nixpkgs")).toBe(update_argv(agent.long_runs[0]!.operation).indexOf("update") + 1);

    agent.end(agent.last_run()!, "error: cannot write lock\n", 1);
    await flake.cycle();
    await flake.take_watched_heads(watched({ nixpkgs: moved, home: current }));
    expect(agent.long_runs).toHaveLength(1);
  });

  it("are no longer asked with git ls-remote once GitHub answers for them, and those it refused are every few minutes", async () => {
    const { flake, agent, pass } = make_flake({ url: "/etc/nixos" });
    await flake.cycle();
    const asked = () => agent.operations.filter((operation) => operation.kind === "remote_heads").map((operation) => operation.kind === "remote_heads" ? operation.remotes.map((remote) => remote.url) : []);
    const before = asked().length;

    await flake.take_watched_heads(watched({ nixpkgs: current, refused: ["home"] }));
    agent.answers.unshift(["remote_heads", result(0, JSON.stringify([{ exit_code: 0, heads: { HEAD: current }, error: "" }]))]);
    pass(60);
    await flake.cycle();
    expect(asked().slice(before)).toEqual([["https://git.example.org/me/home.git"]]);

    pass(60);
    await flake.cycle();
    expect(asked().length).toBe(before + 1);
    expect(flake.idle_interval()).toBe(60);

    pass(300);
    await flake.cycle();
    expect(asked().length).toBe(before + 2);
    expect(flake.input_heads().map((head) => [head.name, head.via, head.moved])).toEqual([["nixpkgs", "graphql", false], ["home", "ls-remote", false]]);

    await flake.take_watched_heads(null);
    pass(60);
    await flake.cycle();
    expect(asked().at(-1)).toEqual(["https://github.com/NixOS/nixpkgs", "https://git.example.org/me/home.git"]);
  });

  it("note the inputs not taken at once and update them together every update_every", async () => {
    const { flake, agent, store, pass } = make_flake({ watch_inputs: ["home"] });
    await flake.cycle();
    await flake.take_watched_heads(watched({ nixpkgs: moved, home: current }));
    expect(flake.running_job()).toBeNull();
    const [nixpkgs] = flake.input_heads();
    expect(nixpkgs).toMatchObject({ name: "nixpkgs", moved: true, pace: "scheduled", moved_epoch: clock.now, due_epoch: clock.now + 86400, committed_epoch: clock.now - 600 });
    expect(flake.idle_interval()).toBe(60);

    // A poll that finds the same head writes nothing.
    const kept = JSON.stringify(flake.state());
    pass(10);
    await flake.take_watched_heads(watched({ nixpkgs: moved, home: current }));
    expect(JSON.stringify(flake.state())).toBe(kept);

    pass(86400);
    await flake.cycle();
    expect(flake.running_job()).toMatchObject({ trigger: "schedule of nixpkgs" });
    expect(update_argv(agent.last_run()!.operation)).toEqual(expect.arrayContaining(["update", "nixpkgs"]));
    expect(update_argv(agent.last_run()!.operation)).not.toContain("home");
    agent.end(agent.last_run()!, "", 0);
    await flake.cycle();

    // Frozen, the next one is skipped to the one after.
    store.set_fleet_freeze({ reason: "", by: "ada", since_epoch: 1_799_000_000 });
    pass(86400);
    await flake.cycle();
    expect(store.events("config").map((event) => event.message)).toContain("Scheduled update of nixpkgs skipped: the fleet is frozen by ada");
  });

  it("wait for update_at when it is set, and for a person when nothing schedules them", async () => {
    const daily = make_flake({ watch_inputs: [], update_at: "02:00" });
    await daily.flake.cycle();
    await daily.flake.take_watched_heads(watched({ nixpkgs: moved }));
    const [head] = daily.flake.input_heads();
    expect(head?.pace).toBe("scheduled");
    expect(head!.due_epoch! - clock.now).toBeGreaterThan(0);
    expect(head!.due_epoch! - clock.now).toBeLessThanOrEqual(86400);

    const by_hand = make_flake({ watch_inputs: [], update_every: null });
    await by_hand.flake.cycle();
    await by_hand.flake.take_watched_heads(watched({ nixpkgs: moved }));
    expect(by_hand.flake.input_heads()[0]).toMatchObject({ pace: "by_hand", due_epoch: null });
  });

  it("read the flake at once when its own branch moved, once per head, and not while an update runs", async () => {
    const { flake, agent, store, updated } = make_flake({ url: "github:owner/config" });
    await flake.cycle();
    const reads = () => agent.operations.filter((operation) => JSON.stringify(operation).includes("metadata")).length;
    const before = reads();

    await flake.take_watched_heads(watched({ own: "f".repeat(40) }));
    expect(reads()).toBe(before);

    agent.answers.unshift(["flake metadata", metadata({ revision: "b".repeat(40), originals })]);
    await flake.take_watched_heads(watched({ own: "b".repeat(40) }));
    expect(reads()).toBe(before + 1);
    expect(updated).toEqual(["config"]);
    expect(store.events("config").map((event) => event.message)).toContain(`The flake's branch moved to ${"b".repeat(12)}; reading the flake`);

    await flake.take_watched_heads(watched({ own: "c".repeat(40) }));
    await flake.take_watched_heads(watched({ own: "c".repeat(40) }));
    expect(reads()).toBe(before + 2);
  });
});

// ── Pending moves ────────────────────────────────────────────────────────────

// The inputs an update's run names, sorted, wherever its operation keeps them.
function carried_inputs(run: { command: string }): string[] {
  const listed = /"inputs":\[([^\]]*)\]/.exec(run.command)?.[1];
  if (listed !== undefined) return (JSON.parse(`[${listed}]`) as string[]).toSorted();
  const argv = /"argv":\[([^\]]*)\]/.exec(run.command)?.[1];
  const words = argv === undefined ? [] : (JSON.parse(`[${argv}]`) as string[]);
  return words.slice(words.indexOf("update") + 1, words.indexOf("--flake")).toSorted();
}

// Has the agent answer operations holding the needle with this answer only, replacing any it had.
function answer_only(agent: FakeAgent, needle: string, answer: RunResult | null): void {
  for (let index = agent.answers.findIndex(([held]) => held === needle); index !== -1; index = agent.answers.findIndex(([held]) => held === needle)) agent.answers.splice(index, 1);
  if (answer !== null) agent.answers.unshift([needle, answer]);
}

describe("a watched input's move", () => {
  const a1 = "a".repeat(40);
  const h1 = "1".repeat(40);
  const current = "0".repeat(40);
  const messages = (store: Store) => store.events("config").map((event) => event.message);

  it("stays pending through a closed pull request, goes with the next move's update, and clears once that merges", async () => {
    const values = { url: "github:owner/config", push_ssh_key: "/var/lib/x-nix/deploy_key", land_update: "pull_request", access_tokens_file: "/etc/x-nix/tokens.conf", merge_pull_request: "squash" };
    const tended = (action: string) => result(0, `${JSON.stringify({ action, number: 9, url: "https://github.com/owner/config/pull/9", reason: "its checks failed" })}\n`);
    const { flake, agent, store } = make_flake(values);
    await flake.cycle();

    // nixpkgs moves: its update opens a pull request, whose checks fail, so X-Nix closes it.
    await flake.take_watched_heads(watched({ nixpkgs: a1, home: current }));
    expect(carried_inputs(agent.last_run('"kind":"github_update"')!)).toEqual(["nixpkgs"]);
    agent.end(agent.last_run('"kind":"github_update"')!, "Opened pull request https://github.com/owner/config/pull/9\n", 0);
    await flake.cycle();
    answer_only(agent, "tend_pull_request", tended("closed"));
    await flake.cycle();
    expect(flake.pending_moves()).toEqual([{ name: "nixpkgs", revision: a1 }]);
    expect(flake.state().pending_retry).toEqual({ failures: 1, epoch: clock.now + 3600 });
    expect(messages(store)).toContain("nixpkgs still pending, as X-Nix closed pull request #9; trying again in 1 hour");
    answer_only(agent, "tend_pull_request", null);

    // home moves: its update carries nixpkgs too.
    await flake.take_watched_heads(watched({ nixpkgs: a1, home: h1 }));
    expect(flake.running_job()).toMatchObject({ trigger: "input home" });
    expect(carried_inputs(agent.last_run('"kind":"github_update"')!)).toEqual(["home", "nixpkgs"]);
    expect(messages(store)).toContain("The update also carries nixpkgs, still pending");
    expect(flake.state().pending_retry).toEqual({ failures: 1, epoch: null });

    // Its pull request merges: the read finds both locked at their heads, and nothing is pending.
    agent.end(agent.last_run('"kind":"github_update"')!, "Opened pull request https://github.com/owner/config/pull/9\n", 0);
    await flake.cycle();
    answer_only(agent, "tend_pull_request", tended("merged"));
    agent.answers.unshift(["flake metadata", metadata({ revision: "e".repeat(40), inputs: { nixpkgs: clock.now, home: clock.now }, originals, locked: { nixpkgs: a1, home: h1 } })]);
    await flake.cycle();
    expect(flake.pending_moves()).toEqual([]);
    expect(flake.state().pending_retry).toBeNull();
    answer_only(agent, "tend_pull_request", null);
    const runs = agent.long_runs.length;
    await flake.take_watched_heads(watched({ nixpkgs: a1, home: h1 }));
    expect(agent.long_runs).toHaveLength(runs);
  });

  it("is tried again after interval once its update failed, doubling the wait with each failure, never in a loop", async () => {
    const { flake, agent, store, pass } = make_flake({ watch_inputs: ["nixpkgs"] });
    await flake.cycle();
    await flake.take_watched_heads(watched({ nixpkgs: a1, home: current }));
    agent.end(agent.last_run()!, "error: cannot write lock\n", 1);
    await flake.cycle();
    expect(flake.state().pending_retry).toEqual({ failures: 1, epoch: clock.now + 3600 });
    expect(messages(store)).toContain("nixpkgs still pending, as update #1 failed; trying again in 1 hour");

    for (let poll = 0; poll < 10; poll += 1) {
      await flake.take_watched_heads(watched({ nixpkgs: a1, home: current }));
      await flake.cycle();
    }
    expect(agent.long_runs).toHaveLength(1);
    pass(3590);
    expect(flake.idle_interval()).toBe(10);

    pass(10);
    await flake.cycle();
    expect(flake.running_job()).toMatchObject({ trigger: "retry of nixpkgs" });
    expect(carried_inputs(agent.last_run()!)).toEqual(["nixpkgs"]);
    agent.end(agent.last_run()!, "error: cannot write lock\n", 1);
    await flake.cycle();
    expect(flake.state().pending_retry).toEqual({ failures: 2, epoch: clock.now + 3600 + 7200 });

    pass(3600);
    await flake.cycle();
    expect(agent.long_runs).toHaveLength(2);
    pass(3600);
    await flake.cycle();
    expect(agent.long_runs).toHaveLength(3);

    // The wait stops growing at a day.
    store.save_evaluation(flake.id, { ...flake.state(), pending_retry: { failures: 9, epoch: null } });
    agent.end(agent.last_run()!, "error: cannot write lock\n", 1);
    await flake.cycle();
    expect(flake.state().pending_retry).toEqual({ failures: 10, epoch: clock.now + 3600 * 3 + pending_retry_cap_in_seconds });
  });

  it("is not retried while the fleet is frozen, and is once it thaws", async () => {
    const { flake, agent, store, pass } = make_flake({ watch_inputs: ["nixpkgs"] });
    await flake.cycle();
    await flake.take_watched_heads(watched({ nixpkgs: a1, home: current }));
    agent.end(agent.last_run()!, "error: cannot write lock\n", 1);
    await flake.cycle();
    store.set_fleet_freeze({ reason: "", by: "ada", since_epoch: 1_799_000_000 });
    pass(3600);
    await flake.cycle();
    expect(agent.long_runs).toHaveLength(1);
    store.set_fleet_freeze(null);
    await flake.cycle();
    expect(agent.long_runs).toHaveLength(2);
  });

  it("is kept across a restart of the server, and goes with the next move's update", async () => {
    const { flake, agent, store } = make_flake({ watch_inputs: ["nixpkgs", "home"] });
    await flake.cycle();
    await flake.take_watched_heads(watched({ nixpkgs: a1, home: current }));
    agent.end(agent.last_run()!, "error: cannot write lock\n", 1);
    await flake.cycle();

    const restarted = new Flake(flake.settings, { store, agents: new AgentPool("host", agent), now: () => clock.now });
    expect(restarted.pending_moves()).toEqual([{ name: "nixpkgs", revision: a1 }]);
    expect(restarted.state().pending_retry).toEqual({ failures: 1, epoch: clock.now + 3600 });
    await restarted.take_watched_heads(watched({ nixpkgs: a1, home: current }));
    expect(agent.long_runs).toHaveLength(1);

    await restarted.take_watched_heads(watched({ nixpkgs: a1, home: h1 }));
    expect(carried_inputs(agent.last_run()!)).toEqual(["home", "nixpkgs"]);
    agent.answers.unshift(["flake metadata", metadata({ inputs: { nixpkgs: clock.now, home: clock.now }, originals, locked: { nixpkgs: a1, home: h1 } })]);
    agent.end(agent.last_run()!, "", 0);
    await restarted.cycle();
    expect(restarted.pending_moves()).toEqual([]);
    expect(restarted.state().pending_retry).toBeNull();
  });

  it("waits for the next move or update once a person stopped its update or closed its pull request", async () => {
    let pool: AgentPool | undefined;
    const { flake, agent, store } = make_flake({ watch_inputs: ["nixpkgs", "home"] }, [], () => {}, undefined, undefined, (made) => void (pool = made));
    await flake.cycle();
    await flake.take_watched_heads(watched({ nixpkgs: a1, home: current }));
    await stop_job(store, pool!, flake.running_job()!.id, "ada", () => clock.now);
    await flake.cycle();
    expect(flake.state().pending_retry).toEqual({ failures: 0, epoch: null });
    expect(messages(store)).toContain("nixpkgs still pending, as update #1 was stopped; they go with the next update");

    await flake.update();
    expect(carried_inputs(agent.last_run()!)).toEqual([]);
    expect(flake.state().input_heads_tried).toEqual({ nixpkgs: a1 });
  });

  it("stays pending when the update's pull request is closed by a person", async () => {
    const values = { url: "github:owner/config", push_ssh_key: "/var/lib/x-nix/deploy_key", land_update: "pull_request", access_tokens_file: "/etc/x-nix/tokens.conf", merge_pull_request: "squash" };
    const { flake, agent, store } = make_flake(values);
    await flake.cycle();
    await flake.take_watched_heads(watched({ nixpkgs: a1, home: current }));
    agent.end(agent.last_run('"kind":"github_update"')!, "Opened pull request https://github.com/owner/config/pull/9\n", 0);
    await flake.cycle();
    answer_only(agent, "tend_pull_request", result(0, `${JSON.stringify({ action: "unmerged", number: 9, url: "https://github.com/owner/config/pull/9", reason: null })}\n`));
    await flake.cycle();
    expect(flake.pending_moves()).toEqual([{ name: "nixpkgs", revision: a1 }]);
    expect(flake.state().pending_retry).toEqual({ failures: 0, epoch: null });
    expect(messages(store)).toContain("nixpkgs still pending, as pull request #9 was closed without merging; they go with the next update");
  });

  it("stays pending when its update could not start, and is tried again after interval", async () => {
    const { flake, agent } = make_flake({ watch_inputs: ["nixpkgs"] });
    await flake.cycle();
    agent.start_error = new AgentError("no space left");
    await flake.take_watched_heads(watched({ nixpkgs: a1, home: current }));
    expect(flake.state().pending_retry).toEqual({ failures: 1, epoch: clock.now + 3600 });
  });

  it("forgets its failures once an update lands, while a move noted since stays pending", async () => {
    const { flake, agent, store } = make_flake({ watch_inputs: ["nixpkgs", "home"] });
    await flake.cycle();
    await flake.take_watched_heads(watched({ nixpkgs: a1, home: current }));
    agent.end(agent.last_run()!, "error: cannot write lock\n", 1);
    await flake.cycle();
    await flake.take_watched_heads(watched({ nixpkgs: a1, home: h1 }));
    // home moves again while the update runs, so it stays pending once nixpkgs and its first head landed.
    await flake.take_watched_heads(watched({ nixpkgs: a1, home: "2".repeat(40) }));
    agent.answers.unshift(["flake metadata", metadata({ inputs: { nixpkgs: clock.now, home: clock.now }, originals, locked: { nixpkgs: a1, home: h1 } })]);
    agent.end(agent.last_run()!, "", 0);
    await flake.cycle();
    expect(flake.pending_moves()).toEqual([{ name: "home", revision: "2".repeat(40) }]);
    expect(flake.state().pending_retry).toEqual({ failures: 0, epoch: null });
    expect(messages(store).filter((message) => message.includes("still pending, as"))).toHaveLength(1);
  });
});

// ── Waiting for caches ───────────────────────────────────────────────────────

// A GitHub whose Actions runs on every commit are `runs`, or whose lookup throws `error`; `asked` counts the lookups.
function actions(): { github: FlakeGithub; runs: WorkflowRun[]; error: { message: string | null }; asked: string[] } {
  const runs: WorkflowRun[] = [];
  const error = { message: null as string | null };
  const asked: string[] = [];
  const github: FlakeGithub = {
    connected: () => false, job_token: async () => null,
    workflow_runs: async (repository, commit) => {
      asked.push(`${repository}@${commit}`);
      if (error.message !== null) throw new Error(error.message);
      return runs;
    },
  };
  return { github, runs, error, asked };
}

// The commit each input an update's run pins is locked at, by input name.
function pins_of(run: { command: string }): Record<string, string> {
  return JSON.parse(/"pins":(\{[^}]*\})/.exec(run.command)?.[1] ?? "{}") as Record<string, string>;
}

function cache_run(status: string, conclusion: string | null = null, path = ".github/workflows/nix-cache.yml"): WorkflowRun {
  return { name: "Nix cache", path, status, conclusion, created_at: "2026-12-18T10:00:00Z" };
}

describe("waiting for an input's cache", () => {
  const a1 = "a".repeat(40);
  const h1 = "1".repeat(40);
  const current = "0".repeat(40);
  const messages = (store: Store) => store.events("config").map((event) => event.message);
  const wait_for_cache = { workflows: ["nix-cache.yml", "cross.yml"] };
  const held = (flake: Flake, name = "nixpkgs") => flake.input_heads().find((head) => head.name === name)?.held ?? null;

  it("reads its setting, with max_wait 6h and grace 10m by default, and refuses one naming no workflow", () => {
    expect(flake_settings({ id: "config", url: "/etc/nixos" }).wait_for_cache).toBeNull();
    expect(flake_settings({ id: "config", url: "/etc/nixos", wait_for_cache }).wait_for_cache).toEqual({ workflows: ["nix-cache.yml", "cross.yml"], max_wait: 6 * 3600, grace: 600 });
    expect(flake_settings({ id: "config", url: "/etc/nixos", wait_for_cache: { workflows: ["cross.yml"], max_wait: "2h", grace: "5m" } }).wait_for_cache)
      .toEqual({ workflows: ["cross.yml"], max_wait: 7200, grace: 300 });
    expect(() => flake_settings({ id: "config", url: "/etc/nixos", wait_for_cache: { workflows: [] } })).toThrow(/at least one workflow/);
    expect(() => flake_settings({ id: "config", url: "/etc/nixos", wait_for_cache: ["nix-cache.yml"] })).toThrow(/must be an object/);
  });

  it("holds a move while its cache run is running, asking at most every minute, and takes it once the run passed", async () => {
    const gh = actions();
    gh.runs.push(cache_run("in_progress"), cache_run("completed", "failure", ".github/workflows/ci.yml"));
    const { flake, agent, store, pass } = make_flake({ watch_inputs: ["nixpkgs"], wait_for_cache }, [], () => {}, gh.github);
    await flake.cycle();
    await flake.take_watched_heads(watched({ nixpkgs: a1, home: current }));
    expect(gh.asked).toEqual([`NixOS/nixpkgs@${a1}`]);
    expect(flake.running_job()).toBeNull();
    expect(flake.pending_moves()).toEqual([]);
    expect(held(flake)).toEqual({ state: "running", reason: `nix-cache.yml running on ${a1.slice(0, 12)}`, since_epoch: clock.now, until_epoch: clock.now + 6 * 3600 });
    expect(flake.reading_view()!.messages.map((message) => message.text)).toContain(`nixpkgs waits for its cache: nix-cache.yml running on ${a1.slice(0, 12)}; taken within 6 hours at the latest`);
    expect(messages(store)).toContain(`nixpkgs: moved to ${a1.slice(0, 12)}; waiting for its cache (nix-cache.yml running on ${a1.slice(0, 12)})`);

    pass(30);
    await flake.take_watched_heads(watched({ nixpkgs: a1, home: current }));
    expect(gh.asked).toHaveLength(1);

    gh.runs[0] = cache_run("completed", "success");
    pass(30);
    await flake.take_watched_heads(watched({ nixpkgs: a1, home: current }));
    expect(gh.asked).toHaveLength(2);
    expect(held(flake)).toBeNull();
    expect(flake.running_job()).toMatchObject({ kind: "update", trigger: "input nixpkgs" });
    expect(carried_inputs(agent.last_run()!)).toEqual(["nixpkgs"]);
    expect(messages(store)).toContain(`nixpkgs: cache runs on ${a1.slice(0, 12)} passed (nix-cache.yml)`);
  });

  it("keeps holding a move whose cache run failed, warning once", async () => {
    const gh = actions();
    gh.runs.push(cache_run("completed", "failure", ".github/workflows/cross.yml"));
    const { flake, store, pass } = make_flake({ watch_inputs: ["nixpkgs"], wait_for_cache }, [], () => {}, gh.github);
    await flake.cycle();
    for (let poll = 0; poll < 3; poll += 1) {
      await flake.take_watched_heads(watched({ nixpkgs: a1, home: current }));
      pass(3600);
    }
    expect(flake.running_job()).toBeNull();
    expect(held(flake)).toMatchObject({ state: "failed", reason: `cross.yml failure on ${a1.slice(0, 12)}` });
    expect(messages(store).filter((message) => message.includes("did not pass"))).toEqual([`nixpkgs: cache run for ${a1.slice(0, 12)} did not pass (cross.yml failure); holding`]);
  });

  it("takes a move once no matching run appeared within grace", async () => {
    const gh = actions();
    const { flake, store, pass } = make_flake({ watch_inputs: ["nixpkgs"], wait_for_cache }, [], () => {}, gh.github);
    await flake.cycle();
    await flake.take_watched_heads(watched({ nixpkgs: a1, home: current }));
    expect(held(flake)).toMatchObject({ state: "waiting", until_epoch: clock.now + 600 });
    pass(599);
    await flake.take_watched_heads(watched({ nixpkgs: a1, home: current }));
    expect(flake.running_job()).toBeNull();
    pass(1);
    await flake.take_watched_heads(watched({ nixpkgs: a1, home: current }));
    expect(flake.running_job()).toMatchObject({ trigger: "input nixpkgs" });
    expect(messages(store)).toContain(`nixpkgs: no nix-cache.yml, cross.yml run appeared on ${a1.slice(0, 12)} within 10 minutes; taking it`);
  });

  it("counts a lookup that fails as no run, logging it once", async () => {
    const gh = actions();
    gh.error.message = "GitHub answered 403";
    const { flake, store, pass } = make_flake({ watch_inputs: ["nixpkgs"], wait_for_cache }, [], () => {}, gh.github);
    await flake.cycle();
    await flake.take_watched_heads(watched({ nixpkgs: a1, home: current }));
    pass(120);
    await flake.take_watched_heads(watched({ nixpkgs: a1, home: current }));
    expect(flake.running_job()).toBeNull();
    expect(messages(store).filter((message) => message.includes("could not ask GitHub"))).toHaveLength(1);
    pass(600);
    await flake.take_watched_heads(watched({ nixpkgs: a1, home: current }));
    expect(flake.running_job()).toMatchObject({ trigger: "input nixpkgs" });
  });

  it("takes a move held past max_wait anyway, with a warning", async () => {
    const gh = actions();
    gh.runs.push(cache_run("queued"));
    const { flake, store, pass } = make_flake({ watch_inputs: ["nixpkgs"], wait_for_cache: { ...wait_for_cache, max_wait: "2h" } }, [], () => {}, gh.github);
    await flake.cycle();
    await flake.take_watched_heads(watched({ nixpkgs: a1, home: current }));
    pass(7199);
    await flake.take_watched_heads(watched({ nixpkgs: a1, home: current }));
    expect(flake.running_job()).toBeNull();
    pass(1);
    await flake.take_watched_heads(watched({ nixpkgs: a1, home: current }));
    expect(flake.running_job()).toMatchObject({ trigger: "input nixpkgs" });
    expect(store.events("config").find((event) => event.message.includes("taking it anyway"))).toMatchObject({
      level: "warning", message: `nixpkgs: held 2 hours for its cache at ${a1.slice(0, 12)} (nix-cache.yml queued on ${a1.slice(0, 12)}); taking it anyway`,
    });
  });

  it("takes a move of an input outside GitHub at once", async () => {
    const gh = actions();
    const { flake, pass } = make_flake({ watch_inputs: ["home"], wait_for_cache }, [], () => {}, gh.github);
    await flake.cycle();
    pass(1);
    await flake.take_watched_heads(watched({ nixpkgs: current, home: h1 }));
    expect(gh.asked).toEqual([]);
    expect(flake.running_job()).toMatchObject({ trigger: "input home" });
  });

  it("leaves a held input out of an update another input, a person or the schedule starts", async () => {
    const gh = actions();
    gh.runs.push(cache_run("in_progress"));
    const { flake, agent, store } = make_flake({ watch_inputs: ["nixpkgs", "home"], wait_for_cache }, [], () => {}, gh.github);
    await flake.cycle();
    await flake.take_watched_heads(watched({ nixpkgs: a1, home: current }));
    expect(flake.running_job()).toBeNull();

    // home moves: its update carries home only, and leaves nixpkgs at its lock.
    await flake.take_watched_heads(watched({ nixpkgs: a1, home: h1 }));
    expect(flake.running_job()).toMatchObject({ trigger: "input home" });
    expect(carried_inputs(agent.last_run()!)).toEqual(["home"]);
    expect(flake.state().input_heads_tried).toEqual({ home: h1 });
    agent.end(agent.last_run()!, "", 0);
    await flake.cycle();

    // An update naming no input names every input but the held one.
    await flake.update();
    expect(carried_inputs(agent.last_run()!)).toEqual(["home"]);
    expect(messages(store)).toContain("The update leaves nixpkgs at its lock, waiting for its cache");
  });

  it("leaves a held input out of the daily update", async () => {
    const gh = actions();
    gh.runs.push(cache_run("in_progress"));
    const { flake, agent, store } = make_flake({ watch_inputs: ["nixpkgs"], update_at: "02:00", wait_for_cache }, [], () => {}, gh.github);
    await flake.cycle();
    await flake.take_watched_heads(watched({ nixpkgs: a1, home: current }));
    rewind_update(flake, store);
    await flake.cycle();
    expect(flake.running_job()).toMatchObject({ trigger: "schedule" });
    expect(carried_inputs(agent.last_run()!)).toEqual(["home"]);
  });

  it("skips an update whose every input is held", async () => {
    const gh = actions();
    gh.runs.push(cache_run("in_progress"));
    const { flake, agent } = make_flake({ watch_inputs: ["nixpkgs"], wait_for_cache }, [], () => {}, gh.github);
    agent.answers.unshift(["flake metadata", metadata({ inputs: { nixpkgs: clock.now - 86400 }, originals: { nixpkgs: originals.nixpkgs } })]);
    await flake.cycle();
    await flake.take_watched_heads(watched({ nixpkgs: a1 }));
    const outcome = await flake.update();
    expect(outcome).toMatchObject({ ok: false, message: "Not updating: nixpkgs waits for its cache", job_id: null });
    expect(agent.long_runs).toHaveLength(0);
  });

  it("pins a move it takes at the head whose cache was found ready, not wherever the remote points when the update runs", async () => {
    const gh = actions();
    gh.runs.push(cache_run("completed", "success"));
    const { flake, agent, store } = make_flake({ watch_inputs: ["nixpkgs"], wait_for_cache }, [], () => {}, gh.github);
    await flake.cycle();
    await flake.take_watched_heads(watched({ nixpkgs: a1, home: current }));
    expect(flake.running_job()).toMatchObject({ trigger: "input nixpkgs" });
    expect(carried_inputs(agent.last_run()!)).toEqual(["nixpkgs"]);
    expect(pins_of(agent.last_run()!)).toEqual({ nixpkgs: `github:NixOS/nixpkgs/${a1}` });
    expect(messages(store)).toContain(`The update pins nixpkgs at ${a1.slice(0, 12)}, where its cache was found ready`);

    // A retry of the move after a failed update pins it again.
    agent.end(agent.last_run()!, "error: cannot write lock\n", 1);
    await flake.cycle();
    rewind_update(flake, store, 0);
    store.save_evaluation(flake.id, { ...flake.state(), pending_retry: { failures: 1, epoch: clock.now - 1 } });
    await flake.cycle();
    expect(flake.running_job()).toMatchObject({ trigger: "retry of nixpkgs" });
    expect(pins_of(agent.last_run()!)).toEqual({ nixpkgs: `github:NixOS/nixpkgs/${a1}` });
  });

  it("leaves a waiting input at its lock out of an update naming every input, as its remote may have moved since it was seen", async () => {
    const gh = actions();
    const { flake, agent } = make_flake({ watch_inputs: ["nixpkgs"], wait_for_cache }, [], () => {}, gh.github);
    await flake.cycle();
    await flake.take_watched_heads(watched({ nixpkgs: current, home: current }));
    expect(flake.held_inputs()).toEqual(new Set());

    await flake.update();
    expect(carried_inputs(agent.last_run()!)).toEqual(["home"]);
    expect(pins_of(agent.last_run()!)).toEqual({});
  });

  it("leaves a waiting input at its lock out of the daily update", async () => {
    const gh = actions();
    const { flake, agent, store } = make_flake({ watch_inputs: ["nixpkgs"], update_at: "02:00", wait_for_cache }, [], () => {}, gh.github);
    await flake.cycle();
    await flake.take_watched_heads(watched({ nixpkgs: current, home: current }));
    rewind_update(flake, store);
    await flake.cycle();
    expect(flake.running_job()).toMatchObject({ trigger: "schedule" });
    expect(carried_inputs(agent.last_run()!)).toEqual(["home"]);
  });

  it("updates every input with a waiting input found ready pinned at its head", async () => {
    const gh = actions();
    gh.runs.push(cache_run("completed", "success"));
    const { flake, agent } = make_flake({ watch_inputs: ["nixpkgs"], wait_for_cache }, [], () => {}, gh.github);
    await flake.cycle();
    await flake.take_watched_heads(watched({ nixpkgs: a1, home: current }));
    agent.end(agent.last_run()!, "error: cannot write lock\n", 1);
    await flake.cycle();

    await flake.update();
    expect(carried_inputs(agent.last_run()!)).toEqual([]);
    expect(pins_of(agent.last_run()!)).toEqual({ nixpkgs: `github:NixOS/nixpkgs/${a1}` });
  });

  it("reads the flake again before pinning from a reading saved before X-Nix kept where each input's flake sits", async () => {
    const gh = actions();
    gh.runs.push(cache_run("completed", "success"));
    const { flake, agent, store } = make_flake({ watch_inputs: ["nixpkgs", "home"], wait_for_cache }, [], () => {}, gh.github);
    await flake.cycle();
    // The reading as an earlier version saved it: each remote without its directory. The lock names nixpkgs's as nix.
    const reading = flake.reading()!;
    store.save_reading(flake.id, { ...reading, inputs: reading.inputs.map((input) => input.remote == null ? input : { ...input, remote: { url: input.remote.url, ref: input.remote.ref } }) });
    agent.answers.unshift(["flake metadata", metadata({ inputs: { nixpkgs: clock.now - 86400, home: clock.now - 3 * 86400 }, originals: { ...originals, nixpkgs: { ...originals.nixpkgs, dir: "nix" } } })]);

    await flake.take_watched_heads(watched({ nixpkgs: a1, home: h1 }));
    expect(flake.running_job()).toMatchObject({ trigger: "input nixpkgs, home" });
    expect(pins_of(agent.last_run()!)).toEqual({ nixpkgs: `github:NixOS/nixpkgs/${a1}?dir=nix`, home: `git+https://git.example.org/me/home.git?rev=${h1}` });
    expect(flake.reading()!.inputs.map((input) => input.remote?.dir)).toEqual(["nix", null]);
  });

  it("leaves without wait_for_cache every input to its remote's head", async () => {
    const { flake, agent } = make_flake({ watch_inputs: ["nixpkgs"] });
    await flake.cycle();
    await flake.take_watched_heads(watched({ nixpkgs: a1, home: current }));
    expect(carried_inputs(agent.last_run()!)).toEqual(["nixpkgs"]);
    expect(pins_of(agent.last_run()!)).toEqual({});
    agent.end(agent.last_run()!, "", 0);
    await flake.cycle();
    await flake.update();
    expect(carried_inputs(agent.last_run()!)).toEqual([]);
  });

  it("keeps a held move held, and a ready one ready, across a restart of the server", async () => {
    const gh = actions();
    gh.runs.push(cache_run("in_progress"));
    const { flake, agent, store, pass } = make_flake({ watch_inputs: ["nixpkgs", "home"], wait_for_cache }, [], () => {}, gh.github);
    await flake.cycle();
    await flake.take_watched_heads(watched({ nixpkgs: a1, home: current }));

    const restart = () => new Flake(flake.settings, { store, agents: new AgentPool("host", agent), now: () => clock.now + 30, github: gh.github });
    const restarted = restart();
    expect(restarted.held_inputs()).toEqual(new Set(["nixpkgs"]));
    await restarted.take_watched_heads(watched({ nixpkgs: a1, home: current }));
    expect(gh.asked).toHaveLength(1);
    expect(restarted.running_job()).toBeNull();

    // Once found ready, a later restart does not hold it again, even with GitHub out of reach.
    gh.runs[0] = cache_run("completed", "success");
    pass(60);
    await flake.take_watched_heads(watched({ nixpkgs: a1, home: current }));
    agent.end(agent.last_run()!, "error: cannot write lock\n", 1);
    await flake.cycle();
    gh.error.message = "fetch failed";
    const again = restart();
    expect(again.held_inputs()).toEqual(new Set());
    expect(again.pending_moves()).toEqual([{ name: "nixpkgs", revision: a1 }]);
  });
});

// ── Daily update ─────────────────────────────────────────────────────────────

describe("the daily update", () => {
  it("never starts as soon as it is set, and starts once its slot has passed", async () => {
    const { flake, store } = make_flake({ update_at: "02:00" });
    await flake.cycle();
    expect(flake.running_job()).toBeNull();

    rewind_update(flake, store);
    await flake.cycle();

    expect(flake.running_job()).toMatchObject({ kind: "update", trigger: "schedule" });
    expect(flake.update_due()).toBeNull();
  });

  it("is skipped while the fleet is frozen, and so are input checks and push updates, but not a person's", async () => {
    const { flake, store, agent } = make_flake({ update_at: "02:00" });
    await flake.cycle();
    store.set_fleet_freeze({ reason: "", by: "ada", since_epoch: 1_799_000_000 });
    rewind_update(flake, store);
    const asked = agent.operations.length;

    await flake.cycle();

    expect(flake.running_job()).toBeNull();
    expect(flake.update_due()).toBeNull();
    expect(agent.operations.slice(asked).some((operation) => operation.kind === "remote_heads")).toBe(false);
    expect(store.events("config").map((event) => event.message)).toContain("Scheduled update skipped: the fleet is frozen by ada");
    expect(await flake.update("push to nixpkgs", true)).toEqual({ ok: false, message: "Not updating: the fleet is frozen by ada", job_id: null });
    expect((await flake.update("ada")).ok).toBe(true);
  });

  it("never runs on a flake X-Nix cannot write, and says so", async () => {
    const { flake } = make_flake({ url: "github:owner/config", update_at: "02:00" });

    await flake.cycle();

    expect(flake.update_due()).toBeNull();
    expect(flake.reading()?.status).toBe("warning");
    expect(flake.reading()?.messages.some((message) => message.text.includes("Scheduled update never runs"))).toBe(true);
  });
});

// ── The update's Builds ──────────────────────────────────────────────────────

describe("an update with check_update build", () => {
  const commit = "c".repeat(40);
  const pushing = { url: "github:owner/config", push_ssh_key: "/var/lib/x-nix/deploy_key", check_update: "build", input_check_interval: null };
  const merging = { ...pushing, land_update: "pull_request", access_tokens_file: "/etc/x-nix/tokens.conf", merge_pull_request: "squash" };
  const tended = (action: string) => result(0, `${JSON.stringify({ action, number: 9, url: "https://github.com/owner/config/pull/9", reason: null })}\n`);

  // A deployment's Build of the candidate on the host named, which keeps each Build that ended.
  function builder(id: string, host: string | null, ended: string[] = [], fixed = true): CandidateBuilder {
    return {
      id, agent: () => host, host_name: (agent) => agent ?? "host", priority: () => 0,
      operation: (at) => (fixed ? { kind: "programs", steps: [{ argv: ["nix", "build", `github:owner/config?rev=${at}#${id}`] }] } : null),
      ended: (job) => void ended.push(`${id} ${job.state}`),
    };
  }

  // A flake whose update left the candidate, with web-1 built on the host and tide on another.
  async function candidate(values: Record<string, unknown> = pushing, builders = (ended: string[]) => [builder("web-1", null, ended), builder("tide", "tide", ended)], line = "") {
    const ended: string[] = [];
    const other = new FakeAgent();
    const harness = make_flake(values, [], () => {}, undefined, () => builders(ended), (pool) => pool.add("tide", other));
    await harness.flake.cycle();
    const outcome = await harness.flake.update();
    const update = harness.agent.last_run('"kind":"github_update"')!;
    harness.agent.end(update, `${line}Candidate ${commit} on x-nix/flake-update\n`, 0);
    await harness.flake.cycle();
    return { ...harness, other, ended, update, job_id: outcome.job_id! };
  }

  it("leaves a candidate, then builds it once per deployment as children of the update, on each one's host at once", async () => {
    const { flake, store, agent, other, update, job_id } = await candidate();

    expect(update.operation).toMatchObject({ operation: { kind: "github_update", check: { build: true }, candidate: { branch: "x-nix/flake-update" } } });
    const parent = store.job(job_id)!;
    expect(parent).toMatchObject({ state: "running", run_id: null });
    expect(flake.running_job()?.id).toBe(job_id);
    const children = store.child_jobs(job_id);
    expect(children.map((child) => [child.kind, child.target, child.agent, child.deployment_id])).toEqual([["build", "web-1", null, "config"], ["build", "tide", "tide", "config"]]);
    expect(agent.last_run(`rev=${commit}#web-1`)).toBeDefined();
    expect(other.last_run(`rev=${commit}#tide`)).toBeDefined();
    expect(parent.output).toContain("The new lock lands once a Build of it passes for each deployment: web-1, tide");
    expect(parent.progress).toBe("0 of 2 Builds passed; building web-1, tide");
    expect(store.events("config").map((event) => event.message)).toContain(`Update left candidate ${commit.slice(0, 12)} on x-nix/flake-update; building it for web-1, tide`);
    // No other update starts while its Builds run.
    expect((await flake.update()).message).toBe("An update is already running for this flake");
  });

  it("lands by a Land child once every Build passed, then reads the flake and has everything naming it evaluate", async () => {
    const { flake, store, agent, other, ended, updated, causes, job_id } = await candidate();
    agent.end(agent.last_run("#web-1")!, "/nix/store/aaa-web-1\n", 0);
    other.end(other.last_run("#tide")!, "/nix/store/bbb-tide\n", 0);
    await flake.cycle();

    expect(ended).toEqual(["web-1 succeeded", "tide succeeded"]);
    const land = store.child_jobs(job_id).find((child) => child.kind === "land")!;
    expect(land).toMatchObject({ state: "running", agent: null, target: null });
    expect(agent.last_run('"kind":"github_land"')?.operation).toMatchObject({ operation: { kind: "github_land", candidate: { branch: "x-nix/flake-update", commit } } });
    expect(store.job(job_id)?.progress).toBe("Landing the new lock");

    agent.answers.unshift(["flake metadata", metadata({ revision: "a".repeat(40) })]);
    agent.end(agent.last_run('"kind":"github_land"')!, "Landed the candidate's lock\n", 0);
    await flake.cycle();

    expect(store.job(job_id)).toMatchObject({ state: "succeeded", error: null });
    expect(flake.state().last_update).toMatchObject({ succeeded: true, summary: "2 of 2 Builds passed: web-1, tide; landed the new lock" });
    expect(flake.state().update_builds).toBeNull();
    expect(updated).toEqual(["config"]);
    expect(causes).toEqual([job_id]);
  });

  it("fails without landing when a Build fails, naming the deployment, while the others still build", async () => {
    const { flake, store, agent, other, updated, job_id } = await candidate();
    agent.end(agent.last_run("#web-1")!, "error: builder failed\n", 1);
    await flake.cycle();
    expect(store.job(job_id)?.state).toBe("running");
    expect(store.job(job_id)?.output).toContain("web-1: Build");
    other.end(other.last_run("#tide")!, "/nix/store/bbb-tide\n", 0);
    await flake.cycle();

    expect(store.child_jobs(job_id).some((child) => child.kind === "land")).toBe(false);
    expect(store.job(job_id)).toMatchObject({ state: "failed", error: "The new lock does not build for web-1 (failed), so it does not land; it is left on x-nix/flake-update" });
    expect(flake.state().last_update).toMatchObject({ succeeded: false });
    expect(updated).toEqual([]);
  });

  it("fails when the Land does not land, and when it cannot start", async () => {
    const refused = await candidate(pushing, (ended) => [builder("web-1", null, ended)]);
    refused.agent.end(refused.agent.last_run("#web-1")!, "", 0);
    await refused.flake.cycle();
    refused.agent.end(refused.agent.last_run('"kind":"github_land"')!, "The branch changed its lock since the update\n", 1);
    await refused.flake.cycle();
    expect(refused.store.job(refused.job_id)?.error).toBe("1 of 1 Builds passed: web-1, but the new lock could not land: Exited with status 1");

    const unstarted = await candidate(pushing, (ended) => [builder("web-1", null, ended)]);
    unstarted.agent.start_error = new AgentError("The agent is restarting");
    unstarted.agent.end(unstarted.agent.last_run("#web-1")!, "", 0);
    await unstarted.flake.cycle();
    expect(unstarted.store.job(unstarted.job_id)?.error).toBe("Every Build passed, but the Land could not start: The agent is restarting");
  });

  it("builds one system at a time on a host, and none while the fleet is frozen", async () => {
    const { flake, store, agent, job_id } = await candidate(pushing, (ended) => [builder("web-1", null, ended), builder("infra", null, ended)]);
    expect(store.child_jobs(job_id).map((child) => child.target)).toEqual(["web-1"]);
    expect(store.job(job_id)?.progress).toBe("0 of 2 Builds passed; building web-1; 1 waiting");

    store.set_fleet_freeze({ reason: "", by: "ada", since_epoch: 1_799_000_000 });
    agent.end(agent.last_run("#web-1")!, "", 0);
    await flake.cycle();
    expect(store.child_jobs(job_id).map((child) => child.target)).toEqual(["web-1"]);
    expect(store.job(job_id)?.progress).toBe("1 of 2 Builds passed; 1 waiting while the fleet is frozen by ada");

    store.set_fleet_freeze(null);
    await flake.cycle();
    expect(store.child_jobs(job_id).map((child) => child.target)).toEqual(["web-1", "infra"]);
  });

  it("fails the Build of a deployment whose flake cannot be fixed at the commit, or whose Build cannot start", async () => {
    const { store, job_id } = await candidate(pushing, (ended) => [builder("web-1", null, ended, false)]);
    expect(store.child_jobs(job_id)).toMatchObject([{ kind: "build", target: "web-1", state: "failed" }]);
    expect(store.job(job_id)).toMatchObject({ state: "failed", error: expect.stringContaining("does not build for web-1 (failed)") });

    const ended: string[] = [];
    const harness = make_flake(pushing, [], () => {}, undefined, () => [builder("web-1", null, ended)]);
    await harness.flake.cycle();
    const outcome = await harness.flake.update();
    harness.agent.end(harness.agent.last_run('"kind":"github_update"')!, `Candidate ${commit} on x-nix/flake-update\n`, 0);
    harness.agent.start_error = new AgentError("No room");
    await harness.flake.cycle();
    expect(harness.store.job(outcome.job_id!)?.output).toContain("web-1: could not start its Build: No room");
  });

  it("goes on from its output when the server lost what it kept, and ends at once with no candidate", async () => {
    const { flake, store, agent, other, job_id } = await candidate();
    store.save_evaluation("config", { ...flake.state(), update_builds: null });
    agent.end(agent.last_run("#web-1")!, "", 0);
    other.end(other.last_run("#tide")!, "", 0);
    await flake.cycle();
    expect(store.child_jobs(job_id).some((child) => child.kind === "land")).toBe(true);

    const lost = make_flake(pushing);
    const orphan = lost.store.create_job({ deployment_id: "config", kind: "update", command: "{}", agent: null, run_id: null, trigger: "manual", started_epoch: clock.now });
    await lost.flake.cycle();
    expect(lost.store.job(orphan)).toMatchObject({ state: "failed", error: "The update's candidate is gone" });
  });

  it("stops its running Builds and starts no more when a person stops it", async () => {
    const { flake, store, agent, other, job_id } = await candidate();
    const child = store.child_jobs(job_id)[0]!;
    expect(await flake.stop_before_start(child.id, "ada")).toBeNull();

    const stopped = await flake.stop_before_start(job_id, "ada");
    expect(stopped).toEqual({ ok: true, message: `Stopping update #${job_id}: its running Builds are stopped and no more start`, job_id });
    expect(agent.last_run("#web-1")?.stopped).toBe(true);
    expect(other.last_run("#tide")?.stopped).toBe(true);
    await flake.cycle();
    expect(store.job(job_id)).toMatchObject({ state: "stopped", error: "Stopped by ada: 0 of 2 Builds passed" });
    expect(await flake.stop_before_start(job_id, "ada")).toBeNull();
  });

  it("ends as before with an older agent, which built inside the update and landed", async () => {
    const harness = make_flake(pushing, [], () => {}, undefined, () => [builder("web-1", null)]);
    await harness.flake.cycle();
    const outcome = await harness.flake.update();
    harness.agent.end(harness.agent.last_run('"kind":"github_update"')!, "Pushed the new lock\n", 0);
    await harness.flake.cycle();
    expect(harness.store.job(outcome.job_id!)).toMatchObject({ state: "succeeded" });
    expect(harness.store.child_jobs(outcome.job_id!)).toEqual([]);
  });

  it("leaves no candidate with nothing to build, and with check_update evaluate", async () => {
    for (const harness of [make_flake(pushing), make_flake({ ...pushing, check_update: "evaluate" }, [], () => {}, undefined, () => [builder("web-1", null)])]) {
      await harness.flake.cycle();
      await harness.flake.update();
      expect("candidate" in (harness.agent.last_run('"kind":"github_update"')!.operation as { operation: object }).operation).toBe(false);
    }
  });

  describe("landing as a pull request", () => {
    it("sets the pull request to merge once every Build passed", async () => {
      const { flake, store, agent, other, job_id } = await candidate(merging, undefined, "Opened pull request https://github.com/owner/config/pull/9\n");
      agent.answers.unshift(["tend_pull_request", tended("waiting")]);
      agent.end(agent.last_run("#web-1")!, "", 0);
      other.end(other.last_run("#tide")!, "", 0);
      await flake.cycle();

      expect(store.job(job_id)).toMatchObject({ state: "succeeded" });
      expect(store.child_jobs(job_id).some((child) => child.kind === "land")).toBe(false);
      expect(flake.state().last_update?.summary).toBe("2 of 2 Builds passed: web-1, tide; the pull request lands as it merges");
      expect(flake.state().watched_pull_request).toEqual({ number: 9, update_job_id: job_id });
      expect(agent.operations.filter((operation) => operation.kind === "tend_pull_request").at(-1)).toMatchObject({ pull_request: { merge: "squash" } });
    });

    it("keeps the pull request open but never sets it to merge once a Build failed", async () => {
      const { flake, store, agent, other, job_id } = await candidate(merging, undefined, "Opened pull request https://github.com/owner/config/pull/9\n");
      agent.end(agent.last_run("#web-1")!, "", 1);
      other.end(other.last_run("#tide")!, "", 0);
      await flake.cycle();

      expect(store.job(job_id)?.error).toBe("The new lock does not build for web-1 (failed), so it does not land; it is left in its pull request, which is not set to merge");
      expect(flake.state().watched_pull_request).toEqual({ number: 9, update_job_id: job_id, held: true });
      agent.answers.unshift(["tend_pull_request", tended("waiting")]);
      await flake.cycle();
      expect(agent.operations.filter((operation) => operation.kind === "tend_pull_request").at(-1)).toMatchObject({ pull_request: { merge: null }, watched: 9 });
    });

    it("leaves the moves it carried pending once a Build failed, and tries them again after interval", async () => {
      const ended: string[] = [];
      const other = new FakeAgent();
      const values = { ...merging, input_check_interval: "1m", watch_inputs: ["nixpkgs"] };
      const { flake, store, agent } = make_flake(values, [], () => {}, undefined, () => [builder("web-1", null, ended), builder("tide", "tide", ended)], (pool) => pool.add("tide", other));
      await flake.cycle();
      await flake.take_watched_heads(watched({ nixpkgs: "a".repeat(40), home: "0".repeat(40) }));
      const update = agent.last_run('"kind":"github_update"')!;
      agent.end(update, `Opened pull request https://github.com/owner/config/pull/9\nCandidate ${commit} on x-nix/flake-update\n`, 0);
      await flake.cycle();
      agent.end(agent.last_run("#web-1")!, "", 1);
      other.end(other.last_run("#tide")!, "", 0);
      await flake.cycle();

      expect(flake.state().watched_pull_request).toMatchObject({ number: 9, held: true });
      expect(flake.state().pending_retry).toEqual({ failures: 1, epoch: clock.now + 3600 });
      expect(store.events("config").map((event) => event.message)).toContain("nixpkgs still pending, as the candidate of update #1 did not build; trying again in 1 hour");
    });
  });
});
