// X-Nix's own GitHub App, in place of personal tokens: one App the server holds, either named by its environment
// (X_NIX_GITHUB_APP_ID and X_NIX_GITHUB_APP_KEY_FILE, for an App that already exists) or made from the page through
// GitHub's manifest flow, whose id and private key are then kept in the state folder beside the database. The server
// signs a JWT with the App's key and trades it for an installation token, good for an hour, whenever it needs to call
// GitHub. Whether such a token also reads public repositories the App is not installed on, such as nixpkgs, GitHub does
// not document, so the server tries it on nixpkgs and says what it found; where it is refused, reads fall back to
// anonymous `git ls-remote`.

// ── Imports ──────────────────────────────────────────────────────────────────

import { createSign, randomBytes } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { GithubAppView, GithubInstallation, PublicRead } from "../shared/api_types.ts";
import type { Comparison } from "./revisions.ts";

// ── Shapes ───────────────────────────────────────────────────────────────────

export type { GithubAppView, GithubInstallation, PublicRead } from "../shared/api_types.ts";

// The token a flake's job is handed for one run: `repository` when it is the token of the App's installation on the
// flake's own repository, so it may push the lock and open the update's pull request; `nix` when nix may fetch every
// github.com input with it, because such a token reads public repositories outside the installation too.
export interface JobToken {
  token: string;
  repository: boolean;
  nix: boolean;
}

export interface GithubAppCredentials {
  app_id: string;
  private_key: string;
  // Where the App came from: the server's environment, or made on the page.
  source: "environment" | "page";
}

// What a manifest's conversion answers, as far as X-Nix keeps it.
interface Conversion {
  id: number;
  slug: string;
  html_url: string;
  pem: string;
}

export interface GithubAppOptions {
  // The App the environment names, or null.
  environment: { app_id: string; key_file: string } | null;
  // The folder the page-made App's files are kept in.
  state_directory: string;
  // The App's name when the page makes it.
  server_name: string;
  fetcher?: typeof fetch;
  now?: () => number;
}

// GitHub's API root, and the header every call sends.
const api = "https://api.github.com";
const api_version = { accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" };

// The public repository the token's reach is tried on: one no one installs their App on.
const probe_repository = { owner: "NixOS", name: "nixpkgs" };

// How long a probe's answer stands, and how long a manifest's state may wait for GitHub to send the browser back.
const probe_lifetime_in_seconds = 600;
const manifest_lifetime_in_seconds = 3600;

// How long the App's installations, and the installation found on a repository, are known before GitHub is asked again.
const installations_lifetime_in_seconds = 300;

// An installation token is renewed this long before GitHub says it expires, unless the caller needs it longer.
const token_margin_in_seconds = 300;

// The longest an installation token can be asked to last: GitHub gives each one an hour.
const token_lifetime_in_seconds = 3600;

// The files a page-made App is kept in.
const app_file = "github-app.json";
const key_file = "github-app.pem";

// ── Errors ───────────────────────────────────────────────────────────────────

export class GithubAppError extends Error {}

// ── JWT ──────────────────────────────────────────────────────────────────────

// A JWT the App signs, back-dated a minute for clock drift and good for nine, under GitHub's ten-minute limit.
export function app_jwt(app_id: string, private_key: string, now: number): string {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const unsigned = `${part({ alg: "RS256", typ: "JWT" })}.${part({ iat: now - 60, exp: now + 540, iss: app_id })}`;
  return `${unsigned}.${createSign("RSA-SHA256").update(unsigned).sign(private_key, "base64url")}`;
}

// ── Manifest ─────────────────────────────────────────────────────────────────

// The App the page asks GitHub to make: private, with no webhook, allowed to read and write contents and pull requests
// (to push the flake's lock and open its update's pull request) and to read checks.
export function app_manifest(server_name: string, origin: string): Record<string, unknown> {
  return {
    name: `X-Nix ${server_name}`.slice(0, 34),
    url: origin,
    redirect_url: `${origin}/api/github/app/created`,
    setup_url: `${origin}/#/settings`,
    public: false,
    default_permissions: { contents: "write", pull_requests: "write", checks: "read", metadata: "read" },
    default_events: [],
  };
}

// Where the browser posts the manifest: the person's own account, or an organisation they administer.
export function manifest_action(organization: string | null, state: string): string {
  const where = organization === null ? "https://github.com/settings/apps/new" : `https://github.com/organizations/${encodeURIComponent(organization)}/settings/apps/new`;
  return `${where}?state=${encodeURIComponent(state)}`;
}

// Whether an origin the page sends may be GitHub's way back: https, or plain http to this computer only.
export function usable_origin(origin: string): boolean {
  try {
    const url = new URL(origin);
    if (url.origin !== origin) return false;
    return url.protocol === "https:" || (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname));
  } catch {
    return false;
  }
}

// ── App ──────────────────────────────────────────────────────────────────────

export class GithubApp {
  private readonly options: GithubAppOptions;
  private readonly fetcher: typeof fetch;
  private readonly now: () => number;
  // Manifest states handed out and not yet used, with when each was made.
  private readonly states = new Map<string, number>();
  // Installation tokens by installation id, with when each must be renewed.
  private readonly tokens = new Map<number, { token: string; expires_epoch: number }>();
  private probe: PublicRead | null = null;
  // The installations last listed, and the installation found on each repository, null where there is none, with when each was asked.
  private listed: { installations: GithubInstallation[]; epoch: number } | null = null;
  private readonly repositories = new Map<string, { installation: number | null; epoch: number }>();

  constructor(options: GithubAppOptions) {
    this.options = options;
    this.fetcher = options.fetcher ?? fetch;
    this.now = options.now ?? (() => Math.floor(Date.now() / 1000));
  }

  // The App the server holds: the environment's when it names one, else the one made on the page, else null.
  credentials(): GithubAppCredentials | null {
    const environment = this.options.environment;
    if (environment !== null) {
      return { app_id: environment.app_id, private_key: read_key(environment.key_file), source: "environment" };
    }
    const stored = this.stored();
    return stored === null ? null : { app_id: String(stored.id), private_key: read_key(join(this.options.state_directory, key_file)), source: "page" };
  }

  // Whether the server holds an App, read without asking GitHub or reading its key.
  connected(): boolean {
    return this.options.environment !== null || this.stored() !== null;
  }

  private stored(): Omit<Conversion, "pem"> | null {
    const path = join(this.options.state_directory, app_file);
    if (!existsSync(path)) return null;
    return JSON.parse(readFileSync(path, "utf8")) as Omit<Conversion, "pem">;
  }

  // ── Calls ──

  private async call<Answer>(path: string, init: { method?: string; bearer?: string; body?: unknown } = {}): Promise<Answer> {
    const answer = await this.fetcher(`${api}${path}`, {
      method: init.method ?? "GET",
      headers: { ...api_version, "content-type": "application/json", ...(init.bearer === undefined ? {} : { authorization: `Bearer ${init.bearer}` }) },
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    });
    if (!answer.ok) throw new GithubAppError(`GitHub answered ${answer.status} to ${init.method ?? "GET"} ${path}: ${(await answer.text()).slice(0, 300)}`);
    return (await answer.json()) as Answer;
  }

  private jwt(): string {
    const credentials = this.credentials();
    if (credentials === null) throw new GithubAppError("No GitHub App is connected");
    try {
      return app_jwt(credentials.app_id, credentials.private_key, this.now());
    } catch (error) {
      throw new GithubAppError(`The GitHub App's private key cannot sign: ${(error as Error).message}`);
    }
  }

  // An installation token, from the cache while it has more than a few minutes left, or `lasting` seconds when asked,
  // up to the hour GitHub gives each token.
  async installation_token(installation_id: number, lasting = token_margin_in_seconds): Promise<string> {
    const kept = this.tokens.get(installation_id);
    const needed = Math.min(Math.max(lasting, token_margin_in_seconds), token_lifetime_in_seconds - token_margin_in_seconds);
    if (kept !== undefined && kept.expires_epoch - this.now() > needed) return kept.token;
    const taken = await this.call<{ token: string; expires_at: string }>(`/app/installations/${installation_id}/access_tokens`, { method: "POST", bearer: this.jwt() });
    const expires = Math.floor(Date.parse(taken.expires_at) / 1000);
    this.tokens.set(installation_id, { token: taken.token, expires_epoch: Number.isNaN(expires) ? this.now() + token_lifetime_in_seconds : expires });
    return taken.token;
  }

  // A token for a repository's owner, when the App is installed there; null when it is not.
  async token_for(owner: string): Promise<string | null> {
    const installation = (await this.installations()).find((candidate) => candidate.account.toLowerCase() === owner.toLowerCase());
    return installation === undefined ? null : this.installation_token(installation.id);
  }

  // The token a flake's job is handed, taken just before each run and lasting at least `lasting` seconds where GitHub
  // allows: the installation's on the flake's repository when the App is installed there, else, when installation tokens
  // read public repositories, any installation's for nix to fetch with; null when the server holds no App or neither
  // applies, so the flake's own settings are used as before.
  async job_token(repository: string | null, lasting = token_margin_in_seconds): Promise<JobToken | null> {
    if (!this.connected()) return null;
    const own = repository === null ? null : await this.installation_on(repository);
    const installations = await this.known_installations();
    const nix = (await this.public_read(installations))?.works === true;
    const chosen = own ?? (nix ? (installations[0]?.id ?? null) : null);
    if (chosen === null) return null;
    return { token: await this.installation_token(chosen, lasting), repository: own !== null, nix };
  }

  // How a head commit of a repository follows a base commit, as GitHub's compare says, or null when the server holds no
  // App or none of its tokens reaches the repository. Only the counts are read: one commit is asked for, so GitHub
  // sends back as little of the comparison as it can.
  async compare(repository: string, base: string, head: string): Promise<Comparison | null> {
    const token = await this.job_token(repository);
    if (token === null) return null;
    const path = `/repos/${repository.split("/").map(encodeURIComponent).join("/")}/compare/${encodeURIComponent(base)}...${encodeURIComponent(head)}?per_page=1`;
    const answer = await this.call<{ status: string; ahead_by: number; behind_by: number }>(path, { bearer: token.token });
    if (!["ahead", "behind", "identical", "diverged"].includes(answer.status)) throw new GithubAppError(`GitHub answered an unknown comparison status ${answer.status}`);
    return { status: answer.status as Comparison["status"], ahead_by: answer.ahead_by, behind_by: answer.behind_by };
  }

  // The App's installation on a repository, such as "x-tech-laboratories/X-Nix", or null when it is not installed there.
  private async installation_on(repository: string): Promise<number | null> {
    const known = this.repositories.get(repository.toLowerCase());
    if (known !== undefined && this.now() - known.epoch < installations_lifetime_in_seconds) return known.installation;
    const answer = await this.fetcher(`${api}/repos/${repository.split("/").map(encodeURIComponent).join("/")}/installation`, { headers: { ...api_version, authorization: `Bearer ${this.jwt()}` } });
    if (!answer.ok && answer.status !== 404) throw new GithubAppError(`GitHub answered ${answer.status} to GET /repos/${repository}/installation: ${(await answer.text()).slice(0, 300)}`);
    const installation = answer.ok ? ((await answer.json()) as { id: number }).id : null;
    this.repositories.set(repository.toLowerCase(), { installation, epoch: this.now() });
    return installation;
  }

  private async known_installations(): Promise<GithubInstallation[]> {
    if (this.listed !== null && this.now() - this.listed.epoch < installations_lifetime_in_seconds) return this.listed.installations;
    const installations = await this.installations();
    this.listed = { installations, epoch: this.now() };
    return installations;
  }

  async installations(): Promise<GithubInstallation[]> {
    const found = await this.call<{ id: number; account: { login: string } | null; repository_selection: string; html_url: string }[]>("/app/installations?per_page=100", { bearer: this.jwt() });
    return found.map((installation) => ({
      id: installation.id,
      account: installation.account?.login ?? "",
      repository_selection: installation.repository_selection === "all" ? "all" : "selected",
      html_url: installation.html_url,
    }));
  }

  // Whether an installation token reads a public repository the App is not installed on, tried on nixpkgs with the
  // first installation's token and kept for ten minutes.
  async public_read(installations: GithubInstallation[]): Promise<PublicRead | null> {
    if (this.probe !== null && this.now() - this.probe.checked_epoch < probe_lifetime_in_seconds) return this.probe;
    const first = installations[0];
    if (first === undefined) return null;
    const query = `query { repository(owner: "${probe_repository.owner}", name: "${probe_repository.name}") { defaultBranchRef { name target { oid } } } }`;
    let probe: PublicRead;
    try {
      const token = await this.installation_token(first.id);
      const answer = await this.call<{ data?: { repository: { defaultBranchRef: { name: string; target: { oid: string } } | null } | null }; errors?: { message: string }[] }>(
        "/graphql", { method: "POST", bearer: token, body: { query } },
      );
      const head = answer.data?.repository?.defaultBranchRef ?? null;
      probe = head === null
        ? { works: false, detail: answer.errors?.map((error) => error.message).join("; ") || "GitHub answered without the repository", checked_epoch: this.now() }
        : { works: true, detail: `${probe_repository.owner}/${probe_repository.name} ${head.name} is at ${head.target.oid.slice(0, 12)}`, checked_epoch: this.now() };
    } catch (error) {
      probe = { works: false, detail: (error as Error).message, checked_epoch: this.now() };
    }
    this.probe = probe;
    return probe;
  }

  // What the page shows: the App, where it is installed, and whether its tokens read public repositories.
  async view(): Promise<GithubAppView> {
    let credentials: GithubAppCredentials | null;
    try {
      credentials = this.credentials();
    } catch (error) {
      return { connected: false, source: this.options.environment === null ? null : "environment", app: null, installations: [], public_read: null, error: (error as Error).message };
    }
    if (credentials === null) return { connected: false, source: null, app: null, installations: [], public_read: null, error: null };
    try {
      const app = await this.call<{ name: string; slug: string; html_url: string; owner: { login: string } | null }>("/app", { bearer: this.jwt() });
      const installations = await this.installations();
      return {
        connected: true,
        source: credentials.source,
        app: { id: credentials.app_id, name: app.name, slug: app.slug, html_url: app.html_url, owner: app.owner?.login ?? null, install_url: `${app.html_url}/installations/new` },
        installations,
        public_read: await this.public_read(installations),
        error: null,
      };
    } catch (error) {
      return { connected: false, source: credentials.source, app: null, installations: [], public_read: null, error: (error as Error).message };
    }
  }

  // ── Making one from the page ──

  // Starts the manifest flow: the state GitHub hands back, and where the browser posts the manifest.
  start_manifest(origin: string, organization: string | null): { action: string; manifest: string } {
    if (this.options.environment !== null) throw new GithubAppError("The server's environment names its GitHub App (X_NIX_GITHUB_APP_ID), so the page cannot make another");
    if (!usable_origin(origin)) throw new GithubAppError(`GitHub can only send the browser back to an https address, not ${origin}`);
    for (const [state, made] of this.states) if (this.now() - made >= manifest_lifetime_in_seconds) this.states.delete(state);
    const state = randomBytes(24).toString("base64url");
    this.states.set(state, this.now());
    return { action: manifest_action(organization, state), manifest: JSON.stringify(app_manifest(this.options.server_name, origin)) };
  }

  // Finishes it: trades GitHub's one-time code for the App's id and key, keeps them, and answers where to install it.
  async finish_manifest(code: string, state: string): Promise<string> {
    const made = this.states.get(state);
    this.states.delete(state);
    if (made === undefined || this.now() - made >= manifest_lifetime_in_seconds) throw new GithubAppError("This GitHub App was not asked for from this server, or the request is over an hour old; start again from Settings");
    if (!/^[A-Za-z0-9_-]{1,200}$/.test(code)) throw new GithubAppError("GitHub sent back no usable code");
    const conversion = await this.call<Conversion>(`/app-manifests/${code}/conversions`, { method: "POST" });
    writeFileSync(join(this.options.state_directory, key_file), conversion.pem, { mode: 0o600 });
    writeFileSync(join(this.options.state_directory, app_file), JSON.stringify({ id: conversion.id, slug: conversion.slug, html_url: conversion.html_url }), { mode: 0o600 });
    this.forget();
    return `${conversion.html_url}/installations/new`;
  }

  // Forgets the App made on the page; it stays on GitHub until deleted there.
  disconnect(): void {
    if (this.options.environment !== null) throw new GithubAppError("The server's environment names its GitHub App; remove X_NIX_GITHUB_APP_ID to disconnect it");
    rmSync(join(this.options.state_directory, key_file), { force: true });
    rmSync(join(this.options.state_directory, app_file), { force: true });
    this.forget();
  }

  // Forgets every token and answer kept from the App the server held before.
  private forget(): void {
    this.tokens.clear();
    this.probe = null;
    this.listed = null;
    this.repositories.clear();
  }
}

function read_key(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    throw new GithubAppError(`The GitHub App's private key ${path} cannot be read: ${(error as NodeJS.ErrnoException).code ?? (error as Error).message}`);
  }
}
