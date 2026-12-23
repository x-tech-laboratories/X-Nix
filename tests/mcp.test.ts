import { afterEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";

import { build_app, hash_password } from "./helpers/nix_app.ts";
import { nix_api as routes } from "../src/shared/nix_api.ts";
import { Poller } from "../src/server/poller.ts";
import { make_deployment } from "./fake_agent.ts";

// ── Setup ────────────────────────────────────────────────────────────────────

const password = "correct horse battery staple";
const protocol_version = "2025-06-18";

let app: FastifyInstance | null = null;

afterEach(async () => {
  await app?.close();
  app = null;
});

async function sign_in(given: string): Promise<string> {
  const login = await app!.inject({ method: "POST", url: "/api/login", payload: { password: given } });
  return String(login.headers["set-cookie"]).split(";")[0]!;
}

// The app with its one owner's cookie, and a read-only token of theirs.
async function start_app() {
  const harness = make_deployment();
  app = await build_app({ serve_web: false, logger: false, accounts: new Map([["admin", hash_password(password)]]), store: harness.store, poller: new Poller([harness.deployment]) });
  const owner = await sign_in(password);
  const made = await app.inject({ method: "POST", url: "/api/account/tokens", headers: { cookie: owner }, payload: { name: "assistant", read_only: true } });
  const reader = `Bearer ${made.json<{ token: string }>().token}`;
  return { owner: { cookie: owner }, reader: { authorization: reader }, id: harness.deployment.id };
}

// Sends one JSON-RPC request with the credential and reads the answer out of the event stream or the JSON body.
async function rpc(credential: Record<string, string>, method: string, params: unknown = {}): Promise<Record<string, unknown>> {
  const reply = await app!.inject({
    method: "POST",
    url: "/api/mcp",
    headers: { ...credential, "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": protocol_version },
    payload: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  expect(reply.statusCode).toBe(200);
  const data = reply.headers["content-type"]?.includes("text/event-stream") ? /^data: (.+)$/m.exec(reply.body)![1]! : reply.body;
  return (JSON.parse(data) as { result: Record<string, unknown> }).result;
}

// ── MCP ──────────────────────────────────────────────────────────────────────

describe("/api/mcp", () => {
  it("offers the routes as tools, marking the ones that only read", async () => {
    const { reader } = await start_app();

    const { tools } = (await rpc(reader, "tools/list")) as { tools: { name: string; annotations: { readOnlyHint: boolean } }[] };
    const read_only = Object.fromEntries(tools.map((tool) => [tool.name, tool.annotations.readOnlyHint]));
    expect(read_only).toMatchObject({ list_deployments: true, get_job: true, stop_job: false, list_host_runs: true, run_host_run_action: false, run_deployment_action: false, update_flake: false });
    // The backups are the base app's: the owner lists, makes and reads their schedule over MCP, and restores at the page.
    expect(read_only).toMatchObject({ get_health: true, list_backups: true, create_backup: false, get_backup_schedule: true });
    expect(read_only).not.toHaveProperty("restore_backup");
  });

  it("answers the server's own calls, such as who the caller is", async () => {
    const { reader } = await start_app();

    const me = await rpc(reader, "tools/call", { name: "get_me", arguments: {} });
    expect(JSON.parse((me.content as { text: string }[])[0]!.text)).toMatchObject({ via: "token", read_only: true });
  });

  it("runs the owner's action and answers in the route's own words", async () => {
    const { owner } = await start_app();

    const missing = await rpc(owner, "tools/call", { name: "refresh_deployment", arguments: { id: "nowhere" } });
    expect(missing).toEqual({ isError: true, content: [{ type: "text", text: "No deployment named 'nowhere'" }] });
  });

  it("lets a read-only token read and nothing more, even the owner's", async () => {
    const { reader, id } = await start_app();

    const shown = await rpc(reader, "tools/call", { name: "get_deployment", arguments: { id } });
    expect(JSON.parse((shown.content as { text: string }[])[0]!.text)).toMatchObject({ id });

    const refused = await rpc(reader, "tools/call", { name: "refresh_deployment", arguments: { id } });
    expect(refused).toEqual({ isError: true, content: [{ type: "text", text: "This token may not do refresh_deployment: it needs data:use. Change what the token may do on the account page." }] });
  });
});

// ── OpenAPI ──────────────────────────────────────────────────────────────────

describe("/api/openapi.json", () => {
  it("describes every route the tools run, to a signed-in caller only", async () => {
    const { reader } = await start_app();

    expect((await app!.inject({ method: "GET", url: "/api/openapi.json" })).statusCode).toBe(401);
    const reply = await app!.inject({ method: "GET", url: "/api/openapi.json", headers: reader });
    const document = reply.json<{ openapi: string; info: { title: string }; paths: Record<string, Record<string, { operationId: string }>> }>();
    expect(document).toMatchObject({ openapi: "3.1.0", info: { title: "X-Nix" } });
    const operations = Object.values(document.paths).flatMap((verbs) => Object.values(verbs).map((operation) => operation.operationId));
    // Every route the tools run, beside the base app's own calls: settings, transfer, devices' permissions added plugins and About.
    expect(operations).toEqual(expect.arrayContaining(Object.keys(routes)));
    expect(operations.filter((operation) => !Object.hasOwn(routes, operation)).every((operation) => /_settings?$|transfer|catalogue|_preview$|device|plugin|^get_about$/.test(operation))).toBe(true);
    expect(document.paths["/api/deployments/{id}/actions/{action}"]!.post).toMatchObject({ operationId: "run_deployment_action" });
  });
});
