import { afterEach, describe, expect, it, vi } from "vitest";

import { AgentPool } from "../src/server/agents/agent.ts";
import { flake_settings } from "../src/server/config.ts";
import { Flake } from "../src/server/flake.ts";
import { heads_query, HeadWatcher, input_branch, own_branch, read_heads, type HeadWatchApp } from "../src/server/head_watch.ts";
import { Store } from "../src/server/store.ts";
import { clock, FakeAgent, metadata } from "./fake_agent.ts";

// ── Setup ────────────────────────────────────────────────────────────────────

const originals = {
  nixpkgs: { type: "github", owner: "NixOS", repo: "nixpkgs", ref: "nixos-26.05" },
  apps: { type: "github", owner: "example", repo: "apps" },
  home: { type: "git", url: "https://git.example.org/me/home.git" },
};

const head = (letter: string) => letter.repeat(40);

// A flake on GitHub, read once, whose lock holds nixpkgs, apps and home.
async function read_flake(id = "config"): Promise<Flake> {
  const agent = new FakeAgent();
  agent.answers.push(["flake metadata", metadata({ inputs: { nixpkgs: clock.now - 86400, apps: clock.now - 3600, home: clock.now - 3600 }, originals })]);
  const flake = new Flake(flake_settings({ id, url: "github:example/config", push_ssh_key: "/var/lib/x-nix/push" }), {
    store: new Store(":memory:"), agents: new AgentPool("host", agent), now: () => clock.now,
  });
  await flake.cycle();
  return flake;
}

// An App with one installation on example and one elsewhere, or none.
function app(values: { connected?: boolean | Error; installations?: number } = {}): HeadWatchApp & { tokens: number[] } {
  const tokens: number[] = [];
  const all = [{ id: 1, account: "someone", repository_selection: "all" as const, html_url: "" }, { id: 2, account: "Example", repository_selection: "all" as const, html_url: "" }];
  return {
    tokens,
    credentials: () => {
      if (values.connected instanceof Error) throw values.connected;
      return values.connected === false ? null : { app_id: "1" };
    },
    installations: async () => all.slice(0, values.installations ?? 2),
    installation_token: async (id) => (tokens.push(id), `token-${id}`),
  };
}

// A fetcher answering each query with the given answers in turn, keeping what it was sent.
function fetcher(...answers: (Response | ((body: { query: string; variables: Record<string, string> }) => Response))[]) {
  const sent: { headers: Record<string, string>; body: { query: string; variables: Record<string, string> } }[] = [];
  const fake = (async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as { query: string; variables: Record<string, string> };
    sent.push({ headers: init.headers as Record<string, string>, body });
    const answer = answers.length > 1 ? answers.shift() : answers[0];
    return typeof answer === "function" ? answer(body) : answer!;
  }) as unknown as typeof globalThis.fetch;
  return { fetch: fake, sent };
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers });

// GitHub's answer: config's main at c, nixpkgs refused, apps's default branch at a.
function answer(values: { config?: string; apps?: string; remaining?: number; nixpkgs?: boolean } = {}) {
  return (body: { variables: Record<string, string> }) => {
    const data: Record<string, unknown> = { rateLimit: { cost: 1, remaining: values.remaining ?? 4990, resetAt: new Date((clock.now + 1800) * 1000).toISOString() } };
    const index = (name: string) => Object.entries(body.variables).find(([key, value]) => key.startsWith("n") && value === name)![0].slice(1);
    const commit = (oid: string) => ({ target: { oid, committedDate: new Date((clock.now - 60) * 1000).toISOString() } });
    data[`r${index("config")}`] = { d: commit(values.config ?? head("f")) };
    data[`r${index("apps")}`] = { d: commit(values.apps ?? head("0")) };
    data[`r${index("nixpkgs")}`] = values.nixpkgs ? { b0: commit(head("0")) } : null;
    return json({ data, errors: values.nixpkgs ? undefined : [{ type: "NOT_FOUND", path: ["r1"], message: "Could not resolve to a Repository with the name 'NixOS/nixpkgs'." }] });
  };
}

afterEach(() => {
  vi.useRealTimers();
});

// ── Branches ─────────────────────────────────────────────────────────────────

describe("the branches followed", () => {
  it("are GitHub branches, a flake's own and each input's, the default branch when none is named", () => {
    expect(input_branch({ url: "https://github.com/NixOS/nixpkgs", ref: "nixos-26.05" })).toEqual({ owner: "NixOS", name: "nixpkgs", branch: "nixos-26.05" });
    expect(input_branch({ url: "https://github.com/example/apps.git", ref: "refs/heads/main" })).toEqual({ owner: "example", name: "apps", branch: "main" });
    expect(input_branch({ url: "https://github.com/example/apps", ref: null })).toEqual({ owner: "example", name: "apps", branch: null });
    expect(input_branch({ url: "https://github.com/example/apps", ref: "refs/tags/v1" })).toBeNull();
    expect(input_branch({ url: "https://gitlab.com/example/apps.git", ref: null })).toBeNull();
    expect(own_branch("github:example/config/release")).toEqual({ owner: "example", name: "config", branch: "release" });
    expect(own_branch("/etc/nixos")).toBeNull();
  });

  it("are asked in one query, one alias per repository and its branches, every name passed as a variable", () => {
    const { query, variables, aliases } = heads_query([
      { owner: "NixOS", name: "nixpkgs", branch: "nixos-26.05" }, { owner: "nixos", name: "nixpkgs", branch: "nixos-unstable" },
      { owner: "example", name: "apps", branch: null }, { owner: "NixOS", name: "nixpkgs", branch: "nixos-26.05" },
    ]);
    expect(query).toBe(
      "query($o0: String!, $n0: String!, $q0_0: String!, $q0_1: String!, $o1: String!, $n1: String!) { rateLimit { cost remaining resetAt } "
      + "r0: repository(owner: $o0, name: $n0) { b0: ref(qualifiedName: $q0_0) { target { oid ... on Commit { committedDate } } } b1: ref(qualifiedName: $q0_1) { target { oid ... on Commit { committedDate } } } } "
      + "r1: repository(owner: $o1, name: $n1) { d: defaultBranchRef { target { oid ... on Commit { committedDate } } } } }",
    );
    expect(variables).toEqual({ o0: "NixOS", n0: "nixpkgs", q0_0: "refs/heads/nixos-26.05", q0_1: "refs/heads/nixos-unstable", o1: "example", n1: "apps" });
    expect(read_heads({ data: { r0: { b0: { target: { oid: head("a"), committedDate: "2026-12-14T00:00:00Z" } }, b1: null }, r1: null } }, aliases)).toEqual(new Map([
      ["nixos/nixpkgs#nixos-26.05", { revision: head("a"), committed_epoch: Date.parse("2026-12-14T00:00:00Z") / 1000 }],
      ["nixos/nixpkgs#nixos-unstable", null],
      ["example/apps#", null],
    ]));
  });
});

// ── Watcher ──────────────────────────────────────────────────────────────────

describe("the head watcher", () => {
  it("is off without an App, or with one installed nowhere, or one whose key cannot be read", async () => {
    const flake = await read_flake();
    for (const [given, detail] of [
      [app({ connected: false }), "No GitHub App is connected"], [app({ installations: 0 }), "not installed on any account"], [app({ connected: new Error("The key cannot be read") }), "The key cannot be read"],
    ] as const) {
      const watcher = new HeadWatcher({ app: given, flakes: () => [flake], interval: 10, fetcher: fetcher().fetch, now: () => clock.now });
      expect(await watcher.poll()).toBe(60);
      expect(watcher.view()).toMatchObject({ state: "off", polled_epoch: null });
      expect(watcher.view().detail).toContain(detail);
    }
    const never = new HeadWatcher({ app: app(), flakes: () => [flake], interval: null });
    expect(never.view()).toMatchObject({ state: "off", detail: "X_NIX_HEAD_POLL is off" });
    expect(await never.poll()).toBe(60);
    never.start();
    never.stop();
  });

  it("asks for every branch with the owner's installation, and hands each flake its heads and the inputs refused", async () => {
    const flake = await read_flake();
    const given = app();
    const { fetch, sent } = fetcher(answer({ apps: head("a") }));
    const watcher = new HeadWatcher({ app: given, flakes: () => [flake], interval: 10, fetcher: fetch, now: () => clock.now });

    expect(await watcher.poll()).toBe(10);
    await vi.waitFor(() => expect(flake.running_job()).not.toBeNull());

    expect(given.tokens).toEqual([2]);
    expect(sent[0]!.headers.authorization).toBe("Bearer token-2");
    expect(Object.values(sent[0]!.body.variables).sort()).toEqual(["NixOS", "config", "example", "example", "nixpkgs", "refs/heads/nixos-26.05", "apps"].sort());
    expect(watcher.view()).toMatchObject({ state: "watching", detail: null, polled_epoch: clock.now, next_epoch: clock.now + 10, branches: 3, refused: ["NixOS/nixpkgs"], rate_remaining: 4990 });
    expect(flake.running_job()).toMatchObject({ trigger: "input apps" });
    expect(flake.input_heads().map((found) => [found.name, found.moved])).toEqual([["apps", true]]);
    expect(flake.idle_interval()).toBe(60);
  });

  it("waits for the hour's budget to reset when few points are left", async () => {
    const flake = await read_flake();
    const watcher = new HeadWatcher({ app: app(), flakes: () => [flake], interval: 10, fetcher: fetcher(answer({ remaining: 3, nixpkgs: true })).fetch, now: () => clock.now });
    expect(await watcher.poll()).toBe(1800);
    expect(watcher.view().detail).toBe("Waiting for GitHub's hourly budget to reset, with 3 points left");
  });

  it("backs off twice as long after each failure, as long as GitHub says when it limits, and hands inputs back once its answers are old", async () => {
    const flake = await read_flake();
    let now = clock.now;
    const { fetch } = fetcher(
      answer({ nixpkgs: true }), json({ message: "boom" }, 502), json({ data: null, errors: [{ message: "Something went wrong" }] }),
      json({ message: "API rate limit exceeded" }, 403, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(clock.now + 120) }),
      json({ message: "You have exceeded a secondary rate limit" }, 429, { "retry-after": "45" }), json({ message: "Bad credentials" }, 401),
    );
    const watcher = new HeadWatcher({ app: app(), flakes: () => [flake], interval: 10, fetcher: fetch, now: () => now });
    expect(await watcher.poll()).toBe(10);
    const take = vi.spyOn(flake, "take_watched_heads");

    expect(await watcher.poll()).toBe(20);
    expect(watcher.view()).toMatchObject({ state: "backing_off", next_epoch: now + 20 });
    expect(watcher.view().detail).toContain("GitHub refused the query (502)");
    expect(await watcher.poll()).toBe(40);
    expect(watcher.view().detail).toBe("GitHub answered the query without data: Something went wrong");
    expect(await watcher.poll()).toBe(120);
    expect(watcher.view().detail).toContain("GitHub's rate limit turned the query away (403)");
    expect(take).not.toHaveBeenCalled();
    now += 300;
    expect(await watcher.poll()).toBe(45);
    expect(take).toHaveBeenCalledWith(null);
    expect(await watcher.poll()).toBe(320);
  });

  it("asks every interval once started, and stops", async () => {
    vi.useFakeTimers();
    const flake = await read_flake();
    const { fetch, sent } = fetcher(answer({ nixpkgs: true }));
    const watcher = new HeadWatcher({ app: app(), flakes: () => [flake], interval: 10, fetcher: fetch, now: () => clock.now });
    watcher.start();
    watcher.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(sent).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(sent).toHaveLength(2);
    watcher.stop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sent).toHaveLength(2);
  });

  it("asks nothing while no flake follows a GitHub branch", async () => {
    const { fetch, sent } = fetcher();
    const watcher = new HeadWatcher({ app: app(), flakes: () => [], interval: 10, fetcher: fetch, now: () => clock.now });
    expect(await watcher.poll()).toBe(10);
    expect(sent).toHaveLength(0);
    expect(watcher.view()).toMatchObject({ state: "watching", branches: 0 });
  });
});
