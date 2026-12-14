import { DatabaseSync } from "node:sqlite";

import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import type { RouteSpec } from "@x-tech-laboratories/x-app/api_spec";
import { build_server } from "@x-tech-laboratories/x-app/app/server";
import type { HostServices } from "@x-tech-laboratories/x-app/app/services";
import { AccountStore } from "@x-tech-laboratories/x-app/server/account_store";
import { EventStream } from "@x-tech-laboratories/x-app/server/events";

import { app as nix_app } from "../src/app.ts";
import { roles } from "../src/server/auth.ts";
import { route_schema, serve } from "../src/server/route_schema.ts";
import { nix_routes } from "../src/server/routes.ts";
import { Poller } from "../src/server/poller.ts";
import { nix_api } from "../src/shared/nix_api.ts";
import { build_app, hash_password } from "./helpers/nix_app.ts";
import { make_deployment } from "./fake_agent.ts";

const password = "correct horse battery staple";
const accounts = new Map([["admin", hash_password(password)]]);

let server: FastifyInstance | null = null;

afterEach(async () => {
  await server?.close();
  server = null;
});

// The base app's server with X-Nix's routes before its services have started, so `own` is still unset.
async function starting_server(): Promise<{ app: FastifyInstance; services: HostServices }> {
  const database = new DatabaseSync(":memory:");
  nix_app.open_store(database);
  const services: HostServices = { own: undefined, stop: () => undefined };
  server = await build_server(nix_app, {
    database: () => database, web_folder: "/nonexistent", changes: new EventStream(), services: () => services, routes: nix_routes,
    accounts: new AccountStore({ database: new DatabaseSync(":memory:"), app_name: "X-Nix", roles: [...roles], token_prefix: "xn", declared: accounts }),
    backup_methods: {
      list_backups: async () => [], restore_backup: async () => undefined, remove_backup: async () => undefined,
      create_backup: async () => ({ name: "x", taken_at: "2026-01-01T00:00:00Z", is_automatic: false, size_bytes: 0 }),
      get_backup_schedule: () => ({ automatic: true, to_keep: 14 }), set_backup_schedule: () => undefined,
    },
  });
  return { app: server, services };
}

async function signed_in_cookie(app: FastifyInstance): Promise<string> {
  const login = await app.inject({ method: "POST", url: "/api/login", payload: { name: "admin", password } });
  expect(login.statusCode).toBeLessThan(300);
  return String(login.headers["set-cookie"]).split(";")[0] ?? "";
}

// ── nix_routes ───────────────────────────────────────────────────────────────

describe("X-Nix's routes", () => {
  it("let the health and readiness checks, the agents' socket, the webhook and GitHub's way back in without signing in, and nothing else", async () => {
    const harness = make_deployment();
    server = await build_app({ accounts, store: harness.store, poller: new Poller([harness.deployment], null, [], [], [], []) });

    expect(nix_routes.open_paths).toEqual(["/api/health", "/api/ready", "/api/agent", "/api/webhook", "/api/github/app/created"]);
    expect((await server.inject({ method: "GET", url: "/api/health" })).statusCode).toBe(200);
    // Ready or not, the readiness check answers what it found rather than asking for a session.
    expect([200, 503]).toContain((await server.inject({ method: "GET", url: "/api/ready" })).statusCode);
    const webhook = await server.inject({ method: "POST", url: "/api/webhook", payload: {} });
    expect([webhook.statusCode, webhook.json()]).toEqual([404, { message: "The push webhook is off" }]);
    expect((await server.inject({ method: "GET", url: "/api/deployments" })).statusCode).toBe(401);
    expect((await server.inject({ method: "GET", url: "/api/metrics" })).statusCode).toBe(401);
  });

  it("answer 503 saying X-Nix is still starting while the services have not started", async () => {
    const { app } = await starting_server();
    const cookie = await signed_in_cookie(app);

    const deployments = await app.inject({ method: "GET", url: "/api/deployments", headers: { cookie } });
    const health = await app.inject({ method: "GET", url: "/api/health" });
    const ready = await app.inject({ method: "GET", url: "/api/ready" });

    expect(deployments.statusCode).toBe(503);
    expect(deployments.body).toContain("X-Nix is still starting; try again in a moment.");
    expect(health.statusCode).toBe(503);
    expect([ready.statusCode, ready.json()]).toEqual([503, { ready: false, problems: ["X-Nix is still starting; try again in a moment."], last_tick_epoch: null }]);
  });

  it("close before the services have started, with no webhook to close", async () => {
    const { app } = await starting_server();
    server = null;

    await expect(app.close()).resolves.toBeUndefined();
  });
});

// ── route_schema ─────────────────────────────────────────────────────────────

describe("route_schema", () => {
  const word = { type: "string" } as const;
  const spec = (route: string): RouteSpec => ({
    route, description: "test", params: [{ name: "id", schema: word }, { name: "mode", schema: word }, { name: "note", schema: word, optional: true }],
  });

  it("puts path arguments in params and the rest in the query of a GET or DELETE and the body of any other verb", () => {
    const params = { type: "object", properties: { id: word }, required: ["id"] };
    const rest = { type: "object", properties: { mode: word, note: word }, required: ["mode"] };

    expect(route_schema(spec("GET /things/:id"))).toEqual({ params, querystring: rest });
    expect(route_schema(spec("DELETE /things/:id"))).toEqual({ params, querystring: rest });
    expect(route_schema(spec("POST /things/:id"))).toEqual({ params, body: rest });
    expect(route_schema(spec("PUT /things/:id"))).toEqual({ params, body: rest });
  });

  it("leaves out what a route has no arguments for", () => {
    expect(route_schema({ route: "GET /api/health", description: "", params: [] })).toEqual({});
    expect(route_schema({ route: "POST /things/:id", description: "", params: [{ name: "id", schema: word }] })).toEqual({
      params: { type: "object", properties: { id: word }, required: ["id"] },
    });
    expect(route_schema({ route: "POST /things", description: "", params: [{ name: "id", schema: word, optional: true }] })).toEqual({
      body: { type: "object", properties: { id: word }, required: [] },
    });
  });

  it("matches the route table's own routes", () => {
    expect(Object.keys(route_schema(nix_api.get_job))).toEqual(["params", "querystring"]);
    expect(Object.keys(route_schema(nix_api.roll_back_deployment))).toEqual(["params", "body"]);
    expect(Object.keys(route_schema(nix_api.list_samples))).toEqual(["querystring"]);
  });
});

// ── serve ────────────────────────────────────────────────────────────────────

describe("serve", () => {
  // A bare Fastify server serving routes of the table with handlers that echo what they were given.
  async function echo_server(): Promise<FastifyInstance> {
    const app = Fastify();
    serve(app, "get_job", async (request) => ({ params: request.params, query: request.query }));
    serve(app, "roll_back_deployment", async (request) => ({ params: request.params, body: request.body }));
    serve(app, "pin_deployment", async (request) => ({ body: request.body }));
    serve(app, "run_deployment_action", async (request) => ({ params: request.params }));
    await app.ready();
    server = app;
    return app;
  }

  const refusal = async (app: FastifyInstance, method: "GET" | "POST", url: string, payload?: unknown) => {
    const response = await app.inject({ method, url, ...(payload === undefined ? {} : { payload: JSON.stringify(payload), headers: { "content-type": "application/json" } }) });
    return [response.statusCode, response.json<{ error: string }>().error];
  };

  it("hands the handler a request typed by the schemas, numbers in the path and query read as numbers", async () => {
    const app = await echo_server();

    const job = await app.inject({ method: "GET", url: "/api/jobs/7?from=10" });
    const rollback = await app.inject({ method: "POST", url: "/api/deployments/web/rollback", payload: { generation: 3, reason: "bad" } });

    expect(job.json()).toEqual({ params: { id: 7 }, query: { from: 10 } });
    expect(rollback.json()).toEqual({ params: { id: "web" }, body: { generation: 3, reason: "bad" } });
  });

  it("answers 400 naming a missing body field, a field of the wrong type, and a path argument outside its values", async () => {
    const app = await echo_server();

    expect(await refusal(app, "POST", "/api/deployments/web/rollback", { reason: "bad" })).toEqual([400, "The body's generation is missing"]);
    expect(await refusal(app, "POST", "/api/deployments/web/rollback", { generation: "third" })).toEqual([400, "The body's generation must be integer"]);
    expect(await refusal(app, "POST", "/api/deployments/web/actions/explode")).toEqual([400, "The path's action must be equal to one of the allowed values"]);
    expect(await refusal(app, "GET", "/api/jobs/first")).toEqual([400, "The path's id must be integer"]);
    expect(await refusal(app, "GET", "/api/jobs/7?cuts=-1")).toEqual([400, "The query's cuts must be >= 0"]);
  });

  it("names the body itself when it is not an object", async () => {
    const app = await echo_server();

    expect(await refusal(app, "POST", "/api/deployments/web/pin", ["v1"])).toEqual([400, "The body must be object"]);
  });

  it("checks a POST sent without a body as an empty one", async () => {
    const app = await echo_server();

    const pin = await app.inject({ method: "POST", url: "/api/deployments/web/pin" });

    expect([pin.statusCode, pin.json()]).toEqual([200, { body: {} }]);
    expect(await refusal(app, "POST", "/api/deployments/web/rollback")).toEqual([400, "The body's generation is missing"]);
  });
});
