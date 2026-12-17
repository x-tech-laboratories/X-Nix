// X-Nix's server as the tests build it: the base app's server with X-Nix's routes, on parts a test makes, signed in
// as the install's one owner, from an accounts list as the old server took one.

// ── Imports ──────────────────────────────────────────────────────────────────

import { DatabaseSync } from "node:sqlite";

import type { FastifyInstance } from "fastify";
import { build_server } from "@x-tech-laboratories/x-app/app/server";
import type { BackupMethods } from "@x-tech-laboratories/x-app/backups";
import { AccountStore } from "@x-tech-laboratories/x-app/server/account_store";
import { read_declared_tokens } from "@x-tech-laboratories/x-app/server/declared_tokens";
import { EventStream } from "@x-tech-laboratories/x-app/server/events";

import { app } from "../../src/app.ts";
import type { AgentPool } from "../../src/server/agents/agent.ts";
import { create_hub, type Hub } from "../../src/server/agents/hub.ts";
import { fleet_settings } from "../../src/server/config.ts";
import { Fleet } from "../../src/server/fleet.ts";
import type { Poller } from "../../src/server/poller.ts";
import { Provisioner } from "../../src/server/provisioning.ts";
import { nix_routes } from "../../src/server/routes.ts";
import { stop_job } from "../../src/server/runs.ts";
import type { NixWorld } from "../../src/server/services.ts";
import type { Store } from "../../src/server/store.ts";
import type { GithubApp } from "../../src/server/github_app.ts";
import type { Webhook } from "../../src/server/webhook.ts";

export { hash_password, parse_accounts } from "@x-tech-laboratories/x-app/server/passwords";

// ── Options ──────────────────────────────────────────────────────────────────

export interface TestAppOptions {
  serve_web?: boolean;
  logger?: boolean;
  server_name?: string;
  accounts: Map<string, string>;
  sign_in?: { session_seconds?: number | null; remembered_seconds?: number | null; token_days?: number | null; second_factor_required?: boolean };
  store: Store;
  poller: Poller;
  hub?: Hub;
  provisioner?: Provisioner;
  agents?: AgentPool;
  fleet?: Fleet;
  webhook?: Webhook;
  github_app?: GithubApp;
  backups?: BackupMethods;
  // The config's `tokens` list, read as the server reads it.
  tokens?: unknown;
}

const no_backups: BackupMethods = {
  list_backups: async () => [],
  create_backup: async () => ({ name: "x-nix-test.sqlite", taken_at: "2026-11-29T00:00:00Z", is_automatic: false, size_bytes: 0 }),
  restore_backup: async () => undefined,
  remove_backup: async () => undefined,
  get_backup_schedule: () => ({ automatic: true, to_keep: 14 }),
  set_backup_schedule: () => undefined,
};

// ── App ──────────────────────────────────────────────────────────────────────

// The install's one owner from an accounts list of `name → hash`, as the accounts file's first line gives it.
export function owner_password_of(accounts: Map<string, string>): { hash: string; identity: string } | null {
  const [first] = accounts;
  return first === undefined ? null : { hash: first[1], identity: first[0] };
}

export async function build_app(options: TestAppOptions): Promise<FastifyInstance> {
  const { store, poller, agents } = options;
  const server_name = options.server_name ?? "workstation";
  const fleet = options.fleet ?? new Fleet(poller.deployments, {
    store, settings: fleet_settings(undefined), poke: (deployment) => poller.soon(deployment),
    stop_job: agents === undefined ? undefined : (job_id, by) => stop_job(store, agents, job_id, by, () => Math.floor(Date.now() / 1000)),
  });
  const world = {
    store, poller, fleet, server_name,
    hub: options.hub,
    agents: options.agents,
    provisioner: options.provisioner,
    ...(options.webhook ? { webhook: options.webhook } : {}),
    ...(options.github_app ? { github_app: options.github_app } : {}),
  } as unknown as NixWorld;
  const accounts = new AccountStore({
    database: new DatabaseSync(":memory:"), app_name: "X-Nix", token_prefix: "xn", owner_password: owner_password_of(options.accounts),
    declared_tokens: read_declared_tokens(options.tokens, { scopes: app.declared_tokens!.scopes }).filter((token) => token.signs_in),
    ...(options.sign_in?.token_days !== undefined ? { longest_token_days: options.sign_in.token_days } : {}),
  });
  const database = new DatabaseSync(":memory:");
  app.open_store(database);
  // The pages hear of each change to the store, as the services tell them.
  const changes = new EventStream();
  store.on_change(() => changes.announce_change());
  const server = await build_server(app, {
    database: () => database, accounts, web_folder: "/nonexistent", changes, backup_methods: options.backups ?? no_backups,
    services: () => ({ own: world, stop: () => undefined }),
    routes: nix_routes,
    ...(options.sign_in?.session_seconds !== undefined ? { session_seconds: options.sign_in.session_seconds } : {}),
    ...(options.sign_in?.remembered_seconds !== undefined ? { remembered_seconds: options.sign_in.remembered_seconds } : {}),
    ...(options.sign_in?.second_factor_required ? { second_factor_required: true } : {}),
  });
  return server;
}

// A hub for the tests that need one without agents dialling in.
export function quiet_hub(agents: AgentPool): Hub {
  return create_hub(agents, null, { server_key: null, on_pulls: () => [] });
}
