import { createVerify, generateKeyPairSync } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";

import { app_jwt, app_manifest, GithubApp, manifest_action, usable_origin } from "../src/server/github_app.ts";
import { Poller } from "../src/server/poller.ts";
import { Store } from "../src/server/store.ts";
import { build_app, hash_password } from "./helpers/nix_app.ts";

// ── Setup ────────────────────────────────────────────────────────────────────

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const now = 1_800_000_000;

// A made-up GitHub: answers each call by its method and path, recording what was asked.
function fake_github(answers: Record<string, unknown | ((body: unknown) => unknown)>) {
  const calls: { method: string; path: string; authorization: string | null; body: unknown }[] = [];
  const fetcher = (async (url: string, init: RequestInit) => {
    const path = url.replace("https://api.github.com", "");
    const method = init.method ?? "GET";
    const body = init.body === undefined ? undefined : JSON.parse(String(init.body));
    calls.push({ method, path, authorization: (init.headers as Record<string, string>).authorization ?? null, body });
    const answer = answers[`${method} ${path}`];
    if (answer === undefined) return new Response("Not Found", { status: 404 });
    const value = typeof answer === "function" ? (answer as (body: unknown) => unknown)(body) : answer;
    return new Response(JSON.stringify(value), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return { fetcher, calls };
}

const app_answer = { name: "X-Nix fleet", slug: "x-nix-fleet", html_url: "https://github.com/apps/x-nix-fleet", owner: { login: "someone" } };
const installations_answer = [{ id: 11, account: { login: "someone" }, repository_selection: "all", html_url: "https://github.com/settings/installations/11" }];
const token_answer = { token: "ghs_installation", expires_at: new Date((now + 3600) * 1000).toISOString() };

function key_folder(): string {
  const folder = mkdtempSync(join(tmpdir(), "x-nix-github-app-"));
  writeFileSync(join(folder, "app.pem"), pem);
  return folder;
}

function environment_app(answers: Record<string, unknown>, clock = { now }) {
  const folder = key_folder();
  const github = fake_github(answers);
  const app = new GithubApp({
    environment: { app_id: "1234567", key_file: join(folder, "app.pem") }, state_directory: folder, server_name: "fleet", fetcher: github.fetcher, now: () => clock.now,
  });
  return { app, github, folder };
}

// ── JWT and manifest ─────────────────────────────────────────────────────────

describe("app_jwt", () => {
  it("signs a JWT GitHub takes: RS256, issued by the App, back-dated a minute and good for nine", () => {
    const [header, claims, signature] = app_jwt("1234567", pem, now).split(".");
    expect(JSON.parse(Buffer.from(header!, "base64url").toString())).toEqual({ alg: "RS256", typ: "JWT" });
    expect(JSON.parse(Buffer.from(claims!, "base64url").toString())).toEqual({ iat: now - 60, exp: now + 540, iss: "1234567" });
    expect(createVerify("RSA-SHA256").update(`${header}.${claims}`).verify(publicKey, signature!, "base64url")).toBe(true);
  });
});

describe("the manifest", () => {
  it("asks for a private App with no webhook that may push contents and open pull requests, sent back to the page's address", () => {
    expect(app_manifest("fleet", "https://nix.example")).toEqual({
      name: "X-Nix fleet", url: "https://nix.example", redirect_url: "https://nix.example/api/github/app/created", setup_url: "https://nix.example/#/settings",
      public: false, default_permissions: { contents: "write", pull_requests: "write", checks: "read", actions: "read", metadata: "read" }, default_events: [],
    });
    expect(String(app_manifest("a-very-long-server-name-indeed-yes", "https://nix.example").name).length).toBeLessThanOrEqual(34);
  });

  it("is posted under the person's account, or an organisation's", () => {
    expect(manifest_action(null, "s t")).toBe("https://github.com/settings/apps/new?state=s%20t");
    expect(manifest_action("my org", "s")).toBe("https://github.com/organizations/my%20org/settings/apps/new?state=s");
  });

  it("is sent back only to https, or plain http on this computer", () => {
    expect(usable_origin("https://nix.example")).toBe(true);
    expect(usable_origin("http://localhost:7720")).toBe(true);
    expect(usable_origin("http://nix.example")).toBe(false);
    expect(usable_origin("https://nix.example/page")).toBe(false);
    expect(usable_origin("not an address")).toBe(false);
  });
});

// ── An App the environment names ─────────────────────────────────────────────

describe("an App the environment names", () => {
  it("shows the App, where it is installed, and that its token read nixpkgs", async () => {
    const { app, github } = environment_app({
      "GET /app": app_answer,
      "GET /app/installations?per_page=100": installations_answer,
      "POST /app/installations/11/access_tokens": token_answer,
      "POST /graphql": { data: { repository: { defaultBranchRef: { name: "master", target: { oid: "0123456789abcdef0123" } } } } },
    });

    const view = await app.view();

    expect(view).toEqual({
      connected: true, source: "environment",
      app: { id: "1234567", name: "X-Nix fleet", slug: "x-nix-fleet", html_url: app_answer.html_url, owner: "someone", install_url: `${app_answer.html_url}/installations/new` },
      installations: [{ id: 11, account: "someone", repository_selection: "all", html_url: installations_answer[0]!.html_url }],
      public_read: { works: true, detail: "NixOS/nixpkgs master is at 0123456789ab", checked_epoch: now },
      error: null,
    });
    // The App's own calls carry its JWT, the query the installation's token.
    expect(github.calls.find((call) => call.path === "/app")!.authorization).toMatch(/^Bearer ey/);
    expect(github.calls.find((call) => call.path === "/graphql")!.authorization).toBe("Bearer ghs_installation");
  });

  it("says when GitHub refuses the token a public repository it is not installed on", async () => {
    const { app } = environment_app({
      "GET /app": app_answer,
      "GET /app/installations?per_page=100": installations_answer,
      "POST /app/installations/11/access_tokens": token_answer,
      "POST /graphql": { data: { repository: null }, errors: [{ message: "Could not resolve to a Repository with the name 'NixOS/nixpkgs'." }] },
    });

    expect((await app.view()).public_read).toEqual({ works: false, detail: "Could not resolve to a Repository with the name 'NixOS/nixpkgs'.", checked_epoch: now });
  });

  it("keeps a token until five minutes before it expires, and a probe for ten minutes", async () => {
    const clock = { now };
    const { app, github } = environment_app({
      "GET /app/installations?per_page=100": installations_answer,
      "POST /app/installations/11/access_tokens": token_answer,
      "POST /graphql": { data: { repository: { defaultBranchRef: { name: "master", target: { oid: "0123456789abcdef" } } } } },
    }, clock);
    const minted = () => github.calls.filter((call) => call.path === "/app/installations/11/access_tokens").length;

    expect(await app.token_for("SomeOne")).toBe("ghs_installation");
    expect(await app.token_for("someone-else")).toBeNull();
    clock.now = now + 3600 - 301;
    await app.token_for("someone");
    expect(minted()).toBe(1);
    clock.now = now + 3600 - 300;
    await app.token_for("someone");
    expect(minted()).toBe(2);

    const installations = await app.installations();
    await app.public_read(installations);
    await app.public_read(installations);
    expect(github.calls.filter((call) => call.path === "/graphql")).toHaveLength(1);
    expect(await app.public_read([])).not.toBeNull();
  });

  it("is not connected, saying why, when its key cannot be read or GitHub refuses it", async () => {
    const folder = mkdtempSync(join(tmpdir(), "x-nix-github-app-"));
    const unreadable = new GithubApp({ environment: { app_id: "1", key_file: join(folder, "missing.pem") }, state_directory: folder, server_name: "fleet" });
    expect(await unreadable.view()).toMatchObject({ connected: false, source: "environment", error: expect.stringContaining("missing.pem cannot be read: ENOENT") });

    writeFileSync(join(folder, "bad.pem"), "not a key");
    const bad = new GithubApp({ environment: { app_id: "1", key_file: join(folder, "bad.pem") }, state_directory: folder, server_name: "fleet" });
    expect(await bad.view()).toMatchObject({ connected: false, error: expect.stringContaining("private key cannot sign") });

    const { app } = environment_app({});
    expect(await app.view()).toMatchObject({ connected: false, source: "environment", error: "GitHub answered 404 to GET /app: Not Found" });
  });

  it("can neither be made again nor disconnected from the page", () => {
    const { app } = environment_app({});
    expect(() => app.start_manifest("https://nix.example", null)).toThrow(/X_NIX_GITHUB_APP_ID/);
    expect(() => app.disconnect()).toThrow(/X_NIX_GITHUB_APP_ID/);
  });
});

// ── A flake job's token ─────────────────────────────────────────────────────

describe("a flake job's token", () => {
  const nixpkgs_read = { data: { repository: { defaultBranchRef: { name: "master", target: { oid: "0123456789abcdef" } } } } };

  it("is the installation's on the flake's repository, which nix also fetches with once tokens read public repositories", async () => {
    const { app, github } = environment_app({
      "GET /repos/someone/config/installation": { id: 11 },
      "GET /app/installations?per_page=100": installations_answer,
      "POST /app/installations/11/access_tokens": token_answer,
      "POST /graphql": nixpkgs_read,
    });

    expect(app.connected()).toBe(true);
    expect(await app.job_token("someone/config")).toEqual({ token: "ghs_installation", repository: true, nix: true });
    // The installation found on the repository and the list of installations are kept for five minutes.
    await app.job_token("someone/config");
    expect(github.calls.filter((call) => call.path === "/repos/someone/config/installation")).toHaveLength(1);
    expect(github.calls.filter((call) => call.path.startsWith("/app/installations?"))).toHaveLength(1);
  });

  it("is any installation's, for nix alone, on a repository the App is not installed on, and none when tokens cannot read public repositories", async () => {
    const reads = environment_app({
      "GET /app/installations?per_page=100": installations_answer,
      "POST /app/installations/11/access_tokens": token_answer,
      "POST /graphql": nixpkgs_read,
    });
    expect(await reads.app.job_token("elsewhere/config")).toEqual({ token: "ghs_installation", repository: false, nix: true });
    expect(await reads.app.job_token(null)).toEqual({ token: "ghs_installation", repository: false, nix: true });

    const refused = environment_app({
      "GET /repos/someone/config/installation": { id: 11 },
      "GET /app/installations?per_page=100": installations_answer,
      "POST /app/installations/11/access_tokens": token_answer,
      "POST /graphql": { data: { repository: null }, errors: [{ message: "Could not resolve" }] },
    });
    expect(await refused.app.job_token("elsewhere/config")).toBeNull();
    expect(await refused.app.job_token("someone/config")).toEqual({ token: "ghs_installation", repository: true, nix: false });
  });

  it("is none without an App, and fails with GitHub's answer when GitHub cannot say where the App is installed", async () => {
    const folder = mkdtempSync(join(tmpdir(), "x-nix-github-app-"));
    const none = new GithubApp({ environment: null, state_directory: folder, server_name: "fleet" });
    expect(none.connected()).toBe(false);
    expect(await none.job_token("someone/config")).toBeNull();

    const { app } = environment_app({});
    const failing = new GithubApp({
      environment: { app_id: "1234567", key_file: join(key_folder(), "app.pem") }, state_directory: folder, server_name: "fleet", now: () => now,
      fetcher: (async () => new Response("Bad credentials", { status: 401 })) as typeof fetch,
    });
    await expect(failing.job_token("someone/config")).rejects.toThrow("GitHub answered 401 to GET /repos/someone/config/installation: Bad credentials");
    expect(app.connected()).toBe(true);
  });

  it("lasts as long as the job asks, up to the hour GitHub gives a token", async () => {
    const clock = { now };
    const { app, github } = environment_app({
      "GET /repos/someone/config/installation": { id: 11 },
      "GET /app/installations?per_page=100": installations_answer,
      "POST /app/installations/11/access_tokens": token_answer,
      "POST /graphql": nixpkgs_read,
    }, clock);
    const minted = () => github.calls.filter((call) => call.path === "/app/installations/11/access_tokens").length;

    await app.job_token("someone/config");
    clock.now = now + 1200;
    await app.job_token("someone/config");
    expect(minted()).toBe(1);
    // An update that may run two hours takes a token with as long left as GitHub gives, 55 minutes at least.
    await app.job_token("someone/config", 7200);
    expect(minted()).toBe(2);
  });
});

// ── An App made on the page ──────────────────────────────────────────────────

describe("an App made on the page", () => {
  const conversion = { id: 7654321, slug: "x-nix-fleet", html_url: "https://github.com/apps/x-nix-fleet", pem, webhook_secret: null, client_secret: "unused" };

  function page_app(answers: Record<string, unknown> = {}) {
    const folder = mkdtempSync(join(tmpdir(), "x-nix-github-app-"));
    const github = fake_github({ "POST /app-manifests/the-code/conversions": conversion, ...answers });
    const clock = { now };
    const app = new GithubApp({ environment: null, state_directory: folder, server_name: "fleet", fetcher: github.fetcher, now: () => clock.now });
    return { app, folder, clock };
  }

  it("is none until made", async () => {
    expect(await page_app().app.view()).toEqual({ connected: false, source: null, app: null, installations: [], public_read: null, error: null });
  });

  it("keeps the id and key GitHub hands back, readable only by the server, and goes on to install it", async () => {
    const { app, folder } = page_app();
    const { action, manifest } = app.start_manifest("https://nix.example", "my-org");
    const state = new URL(action).searchParams.get("state")!;
    expect(action.startsWith("https://github.com/organizations/my-org/settings/apps/new?state=")).toBe(true);
    expect(JSON.parse(manifest).redirect_url).toBe("https://nix.example/api/github/app/created");

    expect(await app.finish_manifest("the-code", state)).toBe("https://github.com/apps/x-nix-fleet/installations/new");

    expect(readFileSync(join(folder, "github-app.pem"), "utf8")).toBe(pem);
    expect(statSync(join(folder, "github-app.pem")).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(join(folder, "github-app.json"), "utf8"))).toEqual({ id: 7654321, slug: "x-nix-fleet", html_url: conversion.html_url });
    expect(app.credentials()).toEqual({ app_id: "7654321", private_key: pem, source: "page" });
    // A state is taken once.
    await expect(app.finish_manifest("the-code", state)).rejects.toThrow(/not asked for from this server/);
  });

  it("refuses a state it never handed out, one over an hour old, a bad code and an address GitHub cannot send the browser back to", async () => {
    const { app, clock } = page_app();
    await expect(app.finish_manifest("the-code", "made-up")).rejects.toThrow(/not asked for/);
    const old = new URL(app.start_manifest("https://nix.example", null).action).searchParams.get("state")!;
    const fresh = new URL(app.start_manifest("https://nix.example", null).action).searchParams.get("state")!;
    clock.now = now + 3600;
    await expect(app.finish_manifest("the-code", old)).rejects.toThrow(/over an hour old/);
    clock.now = now;
    await expect(app.finish_manifest("bad code!", fresh)).rejects.toThrow(/no usable code/);
    expect(() => app.start_manifest("http://nix.example", null)).toThrow(/https address/);
  });

  it("forgets the App when disconnected", async () => {
    const { app, folder } = page_app();
    const state = new URL(app.start_manifest("https://nix.example", null).action).searchParams.get("state")!;
    await app.finish_manifest("the-code", state);

    app.disconnect();

    expect(existsSync(join(folder, "github-app.pem"))).toBe(false);
    expect(app.credentials()).toBeNull();
  });
});

// ── Routes ───────────────────────────────────────────────────────────────────

describe("/api/github/app", () => {
  const password = "correct horse battery staple";
  let server: FastifyInstance | null = null;

  afterEach(async () => {
    await server?.close();
    server = null;
  });

  async function start(github_app: GithubApp) {
    const store = new Store(":memory:");
    server = await build_app({
      serve_web: false, logger: false, accounts: new Map([["admin", hash_password(password)]]), store, poller: new Poller([], null), github_app,
    });
    const login = await server.inject({ method: "POST", url: "/api/login", payload: { name: "admin", password } });
    const cookie = String(login.headers["set-cookie"]).split(";")[0]!;
    const own = server;
    return (method: "GET" | "POST", url: string, payload?: object) => own.inject({ method, url, headers: { cookie }, payload });
  }

  it("makes an App through GitHub and sends the browser on to install it, with no sign-in on GitHub's way back", async () => {
    const folder = mkdtempSync(join(tmpdir(), "x-nix-github-app-"));
    const github = fake_github({ "POST /app-manifests/the-code/conversions": { id: 1, slug: "x", html_url: "https://github.com/apps/x", pem } });
    const inject = await start(new GithubApp({ environment: null, state_directory: folder, server_name: "fleet", fetcher: github.fetcher }));

    expect((await inject("GET", "/api/github/app")).json()).toMatchObject({ connected: false, source: null });
    const started = await inject("POST", "/api/github/app/manifest", { origin: "https://nix.example", organization: " " });
    expect(started.statusCode).toBe(200);
    const state = new URL(started.json().action).searchParams.get("state")!;

    const back = await server!.inject({ method: "GET", url: `/api/github/app/created?code=the-code&state=${state}` });
    expect(back.statusCode).toBe(302);
    expect(back.headers.location).toBe("https://github.com/apps/x/installations/new");

    const again = await server!.inject({ method: "GET", url: `/api/github/app/created?code=the-code&state=${state}` });
    expect(again.statusCode).toBe(400);
    expect(again.body).toContain("not asked for from this server");

    expect((await inject("POST", "/api/github/app/disconnect")).json()).toEqual({ ok: true });
    expect(existsSync(join(folder, "github-app.json"))).toBe(false);
  });

  it("refuses the page's making or disconnecting an App the environment names, with 409", async () => {
    const { app } = environment_app({});
    const inject = await start(app);

    expect((await inject("POST", "/api/github/app/manifest", { origin: "https://nix.example" })).statusCode).toBe(409);
    expect((await inject("POST", "/api/github/app/disconnect")).statusCode).toBe(409);
  });

  it("answers 502 when GitHub will not convert the code", async () => {
    const folder = mkdtempSync(join(tmpdir(), "x-nix-github-app-"));
    const failing = (async () => { throw new Error("network down"); }) as unknown as typeof fetch;
    const app = new GithubApp({ environment: null, state_directory: folder, server_name: "fleet", fetcher: failing });
    const inject = await start(app);
    const state = new URL((await inject("POST", "/api/github/app/manifest", { origin: "https://nix.example" })).json().action).searchParams.get("state")!;

    const back = await server!.inject({ method: "GET", url: `/api/github/app/created?code=the-code&state=${state}` });
    expect(back.statusCode).toBe(502);
    expect(back.body).toContain("network down");
  });
});

// ── Comparing commits ────────────────────────────────────────────────────────

describe("comparing two commits", () => {
  const base = "a".repeat(40);
  const head = "b".repeat(40);
  const path = `/repos/someone/config/compare/${base}...${head}?per_page=1`;
  const installed = {
    "GET /repos/someone/config/installation": { id: 11 },
    "GET /app/installations?per_page=100": installations_answer,
    "POST /app/installations/11/access_tokens": token_answer,
    "POST /graphql": { data: { repository: null }, errors: [{ message: "Could not resolve" }] },
  };

  it("asks GitHub's compare with the installation's token, reading only how far ahead and behind the head is", async () => {
    const { app, github } = environment_app({ ...installed, [`GET ${path}`]: { status: "diverged", ahead_by: 2, behind_by: 3, files: [] } });

    expect(await app.compare("someone/config", base, head)).toEqual({ status: "diverged", ahead_by: 2, behind_by: 3 });
    expect(github.calls.find((call) => call.path === path)?.authorization).toBe("Bearer ghs_installation");
  });

  it("answers null when no token reaches the repository, and fails on an answer it cannot read", async () => {
    const { app } = environment_app({ ...installed, [`GET ${path}`]: { status: "sideways", ahead_by: 0, behind_by: 0 } });
    expect(await app.compare("elsewhere/config", base, head)).toBeNull();
    await expect(app.compare("someone/config", base, head)).rejects.toThrow("unknown comparison status sideways");
  });
});

// ── Workflow runs ────────────────────────────────────────────────────────────

describe("a commit's workflow runs", () => {
  const commit = "c".repeat(40);
  const runs = (repository: string) => `GET /repos/${repository}/actions/runs?head_sha=${commit}&per_page=100`;
  const installed = {
    "GET /repos/someone/config/installation": { id: 11 },
    "GET /app/installations?per_page=100": installations_answer,
    "POST /app/installations/11/access_tokens": token_answer,
    "POST /graphql": { data: { repository: null }, errors: [{ message: "Could not resolve" }] },
  };
  const answer = { total_count: 1, workflow_runs: [{ id: 7, name: "Nix cache", path: ".github/workflows/nix-cache.yml", status: "completed", conclusion: "success", created_at: "2026-12-18T10:00:00Z" }] };
  const expected = [{ name: "Nix cache", path: ".github/workflows/nix-cache.yml", status: "completed", conclusion: "success", created_at: "2026-12-18T10:00:00Z" }];

  it("asks with the installation's token where the App reaches the repository", async () => {
    const { app, github } = environment_app({ ...installed, [runs("someone/config")]: answer });
    expect(await app.workflow_runs("someone/config", commit)).toEqual(expected);
    expect(github.calls.find((call) => call.path.includes("/actions/runs"))?.authorization).toBe("Bearer ghs_installation");
  });

  it("asks anonymously where no token reaches the repository, and throws when GitHub will not answer", async () => {
    const { app, github } = environment_app({ ...installed, [runs("elsewhere/x-de")]: answer });
    expect(await app.workflow_runs("elsewhere/x-de", commit)).toEqual(expected);
    expect(github.calls.find((call) => call.path.includes("/actions/runs"))?.authorization).toBeNull();
    await expect(app.workflow_runs("elsewhere/private", commit)).rejects.toThrow(/404/);
  });
});
