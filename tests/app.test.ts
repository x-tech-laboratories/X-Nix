import { connect } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";

import { sample_bucket_seconds, type CacheView, type DeploymentView, type FlakeView, type HealthAnswer, type HostView } from "../src/server/app.ts";
import { build_app, hash_password, parse_accounts } from "./helpers/nix_app.ts";
import { Cache } from "../src/server/cache.ts";
import { AgentPool } from "../src/server/agents/agent.ts";
import { cache_settings, flake_settings } from "../src/server/config.ts";
import { Flake } from "../src/server/flake.ts";
import type { Host } from "../src/server/host.ts";
import { Poller } from "../src/server/poller.ts";
import { stop_overdue_rollbacks, type AgentRunView } from "../src/server/runs.ts";
import { Store, type FlakeRevisionView, type Job } from "../src/server/store.ts";
import { switch_mark } from "../src/shared/operations.ts";
import { job_loader } from "../src/web/views/jobs.tsx";
import { clock, collect, current_closure, FakeAgent, generations_result, make_deployment, metadata, result, target_closure, type Harness } from "./fake_agent.ts";
import type { CoverageEntry, DriftEntry } from "../src/server/summaries.ts";
import { defined } from "./helpers/defined.ts";
import { before } from "../src/shared/text.ts";
import type { CacheEntryView, DeploymentEvaluations, DeploymentTarget, JobWithOutputFrom, ListedJob } from "../src/shared/api_types.ts";

// ── Setup ────────────────────────────────────────────────────────────────────

const password = "correct horse battery staple";
const accounts = new Map([["admin", hash_password(password)], ["operator", hash_password("another password")]]);

let app: FastifyInstance | null = null;

// The app, and a request helper carrying a logged-in session.
async function start_app(harness: Harness = make_deployment(), caches: Cache[] = [], flakes: Flake[] = [], hosts: Host[] = [], agents?: AgentPool) {
  const poller = new Poller([harness.deployment], null, caches, [], flakes, hosts);
  app = await build_app({ serve_web: false, logger: false, server_name: "workstation", accounts, store: harness.store, poller, agents });
  const login = await app.inject({ method: "POST", url: "/api/login", payload: { name: "admin", password } });
  const cookie = String(login.headers["set-cookie"]).split(";")[0];
  const server = app;
  return {
    server,
    inject: (method: "GET" | "POST", url: string, payload?: object) => server.inject({ method, url, headers: { cookie }, payload }),
  };
}

afterEach(async () => {
  await app?.close();
  app = null;
});

// ── Health ───────────────────────────────────────────────────────────────────

describe("/api/health", () => {
  it("names the app, its version and the machine it runs on", async () => {
    const { server } = await start_app();

    const response = await server.inject({ method: "GET", url: "/api/health" });

    expect(response.statusCode).toBe(200);
    const answer = response.json<HealthAnswer>();
    expect(answer.name).toBe("X-Nix");
    expect(answer.version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(answer.server_name).toBe("workstation");
  });

  it("keeps the page to its own scripts and out of other sites' frames", async () => {
    const { server } = await start_app();

    const response = await server.inject({ method: "GET", url: "/api/health" });

    expect(response.headers["content-security-policy"]).toContain("script-src 'self'");
    expect(response.headers["x-frame-options"]).toBe("DENY");
  });
});

describe("sign-in limits", () => {
  it("has an admin without a second factor only read, and gives tokens the longest lifetime", async () => {
    const harness = make_deployment();
    const poller = new Poller([harness.deployment], null, [], [], [], []);
    app = await build_app({
      serve_web: false, logger: false, server_name: "workstation", accounts, store: harness.store, poller,
      sign_in: { session_seconds: 3600, remembered_seconds: 86400, token_days: 90, admin_second_factor: true },
    });
    const login = await app.inject({ method: "POST", url: "/api/login", payload: { name: "admin", password } });
    const headers = { cookie: String(login.headers["set-cookie"]).split(";")[0] };

    expect((await app.inject({ method: "GET", url: "/api/deployments", headers })).statusCode).toBe(200);
    expect((await app.inject({ method: "POST", url: "/api/deployments/host-deploy/actions/reboot", headers })).json()).toEqual({
      error: "Set up a second factor on your account page before making changes.",
    });
    expect((await app.inject({ method: "GET", url: "/api/me", headers })).json()).toMatchObject({ second_factor_needed: true, longest_token_days: 90 });
  });
});

// ── Flakes ───────────────────────────────────────────────────────────────────

describe("/api/flakes", () => {
  const settings = (values: Record<string, unknown> = {}) => flake_settings({ id: "config", url: "github:owner/config", ...values });

  function make_flake(harness: Harness, values: Record<string, unknown> = {}) {
    const agent = new FakeAgent();
    agent.answers.push(["flake metadata", metadata()]);
    return new Flake(settings(values), { store: harness.store, agents: new AgentPool("host", agent), now: () => clock.now });
  }

  it("lists each flake with what names it and why it cannot update", async () => {
    const harness = make_deployment({ flake: "config" }, { flakes: new Map([["config", settings()]]) });
    const { inject } = await start_app(harness, [], [make_flake(harness)]);

    const [flake] = (await inject("GET", "/api/flakes")).json<FlakeView[]>();

    expect(flake).toMatchObject({ id: "config", url: "github:owner/config", pushes_to: null, deployments: [{ id: "host-deploy", name: "host-deploy" }] });
    expect(flake?.update_refusal).toContain("push_ssh_key");
    expect((await inject("POST", "/api/flakes/config/update")).statusCode).toBe(409);
  });

  it("starts an update, reads the flake on refresh, and answers 404 for an unknown flake", async () => {
    const harness = make_deployment();
    const { inject } = await start_app(harness, [], [make_flake(harness, { push_ssh_key: "/var/lib/x-nix/deploy_key" })]);

    const started = await inject("POST", "/api/flakes/config/update");
    const refreshed = (await inject("POST", "/api/flakes/config/refresh")).json<FlakeView>();

    expect(started.statusCode).toBe(200);
    expect(refreshed.pushes_to).toBe("git@github.com:owner/config.git");
    expect(refreshed.running_job?.kind).toBe("update");
    expect((await inject("GET", "/api/flakes/missing")).statusCode).toBe(404);
  });
  it("lists a flake's revisions newest first with their jobs, which the jobs list filters by and a job names", async () => {
    const harness = make_deployment();
    const { inject } = await start_app(harness, [], [make_flake(harness)]);
    const seen = (letter: string, position: number) => {
      const revision = harness.store.upsert_revision({
        flake_id: "config", commit: letter.repeat(40), nar_hash: null, last_modified_epoch: null, committed_epoch: null, parent_commit: null, seen_by: "read", seen_by_job_id: null,
      }, clock.now);
      harness.store.place_revision(revision.id, position);
      return revision.id;
    };
    const older = seen("a", 1);
    seen("b", 2);
    const job_id = harness.store.create_job({ deployment_id: "host-deploy", kind: "eval", command: "{}", agent: null, run_id: null, trigger: "schedule", started_epoch: clock.now, revision_id: older });

    const listed = (await inject("GET", "/api/flakes/config/revisions")).json<FlakeRevisionView[]>();
    expect(listed.map((revision) => [revision.commit[0], revision.position, revision.job_count])).toEqual([["b", 2, 0], ["a", 1, 1]]);
    expect((await inject("GET", "/api/flakes/config/revisions?limit=1")).json<FlakeRevisionView[]>()).toHaveLength(1);
    expect((await inject("GET", `/api/jobs?revision=${older}`)).json<Job[]>().map((job) => job.id)).toEqual([job_id]);
    expect((await inject("GET", `/api/jobs/${job_id}`)).json()).toMatchObject({ revision_id: older, revision: { commit: "a".repeat(40) } });
    expect((await inject("GET", "/api/flakes/missing/revisions")).statusCode).toBe(404);
  });
});

// ── Deployments ──────────────────────────────────────────────────────────────

describe("/api/deployments", () => {
  it("lists a deployment's evaluations per revision with the revision it targets", async () => {
    const store = new Store(":memory:");
    const flakes = new Map([["config", flake_settings({ id: "config", url: "github:owner/config" })]]);
    const harness = make_deployment({ flake: "config", configuration: "host" }, { store, flakes });
    const revision = store.upsert_revision({
      flake_id: "config", commit: "a".repeat(40), nar_hash: null, last_modified_epoch: null, committed_epoch: null, parent_commit: null, seen_by: "read", seen_by_job_id: null,
    }, clock.now);
    store.place_revision(revision.id, 1);
    const hash = harness.deployment.evaluations().operation_hash!;
    store.finish_revision_evaluation({ revision_id: revision.id, deployment_id: "host-deploy", operation_hash: hash }, {
      state: "succeeded", out_path: target_closure, job_id: null, counted: false, started_epoch: clock.now, finished_epoch: clock.now,
    });
    const { inject } = await start_app(harness);

    const answer = (await inject("GET", "/api/deployments/host-deploy/evaluations")).json<DeploymentEvaluations>();

    expect(answer).toMatchObject({ mode: "revision", target: { commit: "a".repeat(40) }, operation_hash: hash, evaluations: [{ commit: "a".repeat(40), state: "succeeded", out_path: target_closure }] });
    expect((await inject("GET", "/api/deployments/host-deploy/evaluations?limit=1")).json<DeploymentEvaluations>().evaluations).toHaveLength(1);
    expect((await inject("GET", "/api/deployments/missing/evaluations")).statusCode).toBe(404);
  });

  it("shows what a deployment's target revision has come to, and lists a cache's entries", async () => {
    const store = new Store(":memory:");
    const flakes = new Map([["config", flake_settings({ id: "config", url: "github:owner/config" })]]);
    const cache = new Cache(cache_settings({ id: "fleet", flake: "config", configurations: ["host"], cache_url: "https://cache.example/fleet/", info_url: false }, 0, flakes), {
      store, agents: new AgentPool("host", new FakeAgent()), now: () => clock.now,
    });
    const harness = make_deployment({ flake: "config", configuration: "host", cache_url: "https://cache.example/fleet/" }, { store, flakes, caches: [cache] });
    const revision = store.upsert_revision({
      flake_id: "config", commit: "a".repeat(40), nar_hash: null, last_modified_epoch: null, committed_epoch: null, parent_commit: null, seen_by: "read", seen_by_job_id: null,
    }, clock.now);
    store.place_revision(revision.id, 1);
    store.finish_revision_evaluation({ revision_id: revision.id, deployment_id: "host-deploy", operation_hash: harness.deployment.evaluations().operation_hash! }, {
      state: "succeeded", out_path: target_closure, job_id: null, counted: false, started_epoch: clock.now, finished_epoch: clock.now,
    });
    store.finish_system_build(target_closure, "host", { state: "succeeded", job_id: null, started_epoch: clock.now, finished_epoch: clock.now });
    store.set_cache_entry("fleet", target_closure, "absent", null, clock.now);
    const { inject } = await start_app(harness, [cache]);

    const target = (await inject("GET", "/api/deployments/host-deploy/target")).json<DeploymentTarget>();
    expect(target).toMatchObject({
      revision: { commit: "a".repeat(40) }, evaluation: { out_path: target_closure }, build_hosts: ["host"], builds: [{ builder_host: "host", state: "succeeded" }],
      caches: [{ cache_id: "fleet", entry: { state: "absent" } }],
    });
    expect(target.host).toMatchObject({ relation: null, auto_switch: false, switch: { state: "none" } });
    expect((await inject("GET", "/api/deployments/missing/target")).statusCode).toBe(404);
    store.add_host_deployment({
      deployment_id: "host-deploy", revision_id: revision.id, out_path: target_closure, kind: "switch", trigger: "manual", state: "confirmed", job_id: null, reason: null,
      started_epoch: clock.now, available_epoch: null, activated_epoch: clock.now, finished_epoch: clock.now,
    });
    expect((await inject("GET", "/api/deployments/host-deploy/deployments?limit=5")).json()).toMatchObject([{ state: "confirmed", commit: "a".repeat(40), position: 1 }]);
    expect((await inject("GET", "/api/deployments/missing/deployments")).statusCode).toBe(404);
    const unevaluated = await inject("POST", "/api/deployments/host-deploy/switch-attempts/clear");
    expect([unevaluated.statusCode, unevaluated.json().message]).toEqual([409, "The deployment has no evaluated target yet"]);
    store.save_evaluation("host-deploy", { ...harness.deployment.evaluation(), target: target_closure });
    const cleared = await inject("POST", "/api/deployments/host-deploy/switch-attempts/clear");
    expect([cleared.statusCode, cleared.json()]).toEqual([200, { ok: true, message: "Cleared; the host is switched to the target automatically again", job_id: null }]);
    expect(harness.deployment.evaluation().switch_attempts_from).toEqual({ out_path: target_closure, after_id: store.last_host_deployment_id("host-deploy") });
    expect((await inject("POST", "/api/deployments/missing/switch-attempts/clear")).statusCode).toBe(404);
    const entries = (await inject("GET", "/api/caches/fleet/entries?limit=5")).json<CacheEntryView[]>();
    expect(entries).toMatchObject([{ out_path: target_closure, state: "absent", name: null, revisions: [{ commit: "a".repeat(40), deployment_id: "host-deploy" }] }]);
    expect((await inject("GET", "/api/caches/nope/entries")).statusCode).toBe(404);
  });

  it("lists each deployment with its actions", async () => {
    const { inject } = await start_app(make_deployment({ flake: "github:owner/config" }));

    const [deployment] = (await inject("GET", "/api/deployments")).json<DeploymentView[]>();

    expect(deployment?.id).toBe("host-deploy");
    expect(deployment?.actions.map((action) => action.id)).toEqual(["build", "switch", "reboot", "boot", "test", "dry-activate"]);
    expect(deployment?.actions[2]?.confirm).toContain("Reboot");
    expect(deployment?.host_name).toBe("host");
  });

  it("starts an action, then refuses a second one with 409", async () => {
    const harness = make_deployment();
    const { inject } = await start_app(harness);

    const started = await inject("POST", "/api/deployments/host-deploy/actions/switch");
    const refused = await inject("POST", "/api/deployments/host-deploy/actions/build");

    expect(started.statusCode).toBe(200);
    expect(refused.statusCode).toBe(409);
    const jobs = (await inject("GET", "/api/jobs?deployment=host-deploy")).json<{ id: number; kind: string; trigger: string }[]>();
    expect(jobs.map((job) => job.kind)).toEqual(["switch"]);
    expect(jobs[0]?.trigger).toBe("admin");
    expect((await inject("GET", `/api/jobs/${defined(jobs[0]).id}`)).json()).toHaveProperty("output");
    expect((await inject("GET", "/api/jobs?kind=collect")).json()).toEqual([]);
  });

  it("lists with parents 1 the chain of jobs each listed job descends from, marked context, though the filter leaves them out", async () => {
    const harness = make_deployment();
    const { inject } = await start_app(harness);
    const job = (kind: "check" | "build" | "switch" | "update", parent_job_id: number | null) => harness.store.create_job({
      deployment_id: "host-deploy", kind, command: "{}", agent: null, run_id: null, trigger: "schedule", started_epoch: 1, parent_job_id,
    });
    const update = job("update", null);
    const check = job("check", update);
    const build = job("build", check);
    const alone = job("switch", null);

    const plain = (await inject("GET", "/api/jobs?limit=2")).json<ListedJob[]>();
    expect(plain.map((listed) => listed.id)).toEqual([alone, build]);
    const nested = (await inject("GET", "/api/jobs?limit=2&parents=1")).json<ListedJob[]>();
    expect(nested.map((listed) => [listed.id, listed.context ?? false])).toEqual([[alone, false], [build, false], [check, true], [update, true]]);
  });

  it("answers 404 for an unknown deployment, and 400 for an unknown action", async () => {
    const { inject } = await start_app();

    expect((await inject("GET", "/api/deployments/nowhere")).statusCode).toBe(404);
    expect((await inject("POST", "/api/deployments/host-deploy/actions/explode")).statusCode).toBe(400);
  });
});

describe("request validation", () => {
  it("refuses a path, query or body that does not fit the route table's schemas before the route runs, saying what is wrong", async () => {
    const harness = make_deployment();
    const { inject } = await start_app(harness);
    const refused = async (method: "GET" | "POST", url: string, payload?: object) => {
      const response = await inject(method, url, payload);
      expect(response.statusCode).toBe(400);
      return response.json<{ error: string }>().error;
    };

    expect(await refused("POST", "/api/deployments/host-deploy/actions/explode")).toBe("The path's action must be equal to one of the allowed values");
    expect(await refused("POST", "/api/hosts/host/next-boot", {})).toBe("The body's entry is missing");
    expect(await refused("POST", "/api/deployments/host-deploy/rollback", { generation: 1.5 })).toBe("The body's generation must be integer");
    expect(await refused("POST", "/api/fleet/runs", { action: "explode", selector: "*" })).toBe("The body's action must be equal to one of the allowed values");
    expect(await refused("POST", "/api/fleet/runs", { action: "build", ids: ["host-deploy", { id: 3 }] })).toBe("The body's ids.1 must be string");
    expect(await refused("GET", "/api/deployments/host-deploy/closure?generation=latest")).toBe("The query's generation must be integer");
    expect(await refused("GET", "/api/jobs/first")).toBe("The path's id must be integer");
    expect(await refused("GET", "/api/samples")).toBe("The query's metrics is missing");
    expect(harness.agent.operations).toEqual([]);
  });

  it("takes a POST with no body as an empty one, and numbers in the path and query as numbers", async () => {
    const { inject } = await start_app();

    expect((await inject("POST", "/api/fleet/runs/7/stop")).statusCode).toBe(404);
    expect((await inject("GET", "/api/jobs?limit=2&since=0")).statusCode).toBe(200);
    expect((await inject("POST", "/api/deployments/host-deploy/pin")).json()).toEqual({ error: "Give the pin as `pin`, null to follow the branch head, or `reset`" });
  });
});

describe("/api/fleet/select", () => {
  it("lists what a selector picks, and refuses one over the limits with 400", async () => {
    const { inject } = await start_app();

    expect((await inject("GET", "/api/fleet/select?selector=host-*")).json()).toEqual(["host-deploy"]);
    const refused = await inject("GET", `/api/fleet/select?selector=${"*".repeat(2000)}`);
    expect(refused.statusCode).toBe(400);
    expect(refused.json().error).toContain("characters");
  });
});

describe("/api/fleet/freeze", () => {
  it("lets an admin freeze the fleet with a reason, shown on the fleet and in each deployment's history, and thaw it", async () => {
    const harness = make_deployment();
    const { inject } = await start_app(harness);

    const frozen = await inject("POST", "/api/fleet/freeze", { frozen: true, reason: " release week " });
    expect(frozen.statusCode).toBe(200);
    expect((await inject("GET", "/api/fleet")).json().freeze).toMatchObject({ reason: "release week", by: "admin" });
    // Freezing again keeps when it began and notes nothing new.
    const since = harness.store.fleet_freeze()!.since_epoch;
    await inject("POST", "/api/fleet/freeze", { frozen: true, reason: "still release week" });
    expect(harness.store.fleet_freeze()).toMatchObject({ reason: "still release week", since_epoch: since });

    await inject("POST", "/api/fleet/freeze", { frozen: false });
    expect((await inject("GET", "/api/fleet")).json().freeze).toBeNull();
    expect(harness.store.events("host-deploy").map((event) => event.message)).toEqual(["Fleet thawed by admin", "Fleet frozen by admin: release week"]);
    expect((await inject("POST", "/api/fleet/freeze", { reason: "no flag" })).statusCode).toBe(400);
  });
});

// ── Jobs ─────────────────────────────────────────────────────────────────────

describe("/api/jobs/:id", () => {
  it("answers only the output after a point, which the job page adds to what it has, and the whole again after a cut", async () => {
    const harness = make_deployment({}, { store: new Store(":memory:", { max_length: 16_000, head_length: 2_000, tail_length: 8_000 }) });
    const id = harness.store.create_job({ deployment_id: "host-deploy", kind: "build", command: "{}", agent: null, run_id: null, trigger: "manual", started_epoch: 1 });
    harness.store.append_output(id, "one\n");
    const { inject } = await start_app(harness);

    expect((await inject("GET", `/api/jobs/${id}?from=2&cuts=0`)).json()).toMatchObject({ output: "e\n", output_from: 2, output_length: 4 });
    expect((await inject("GET", `/api/jobs/${id}?from=2&cuts=1`)).json()).toMatchObject({ output: "one\n", output_from: 0 });

    const requested: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      requested.push(url);
      const answer = await inject("GET", url);
      return new Response(answer.body, { status: answer.statusCode, headers: { "content-type": "application/json" } });
    });
    try {
      const load = job_loader(id);
      expect((await load()).output).toBe("one\n");
      harness.store.append_output(id, "two\n");
      expect((await load()).output).toBe("one\ntwo\n");
      harness.store.append_output(id, "x".repeat(harness.store.output_limits.max_length));
      const cut = await load();
      expect(cut.output).toBe(harness.store.job(id)!.output);
      expect(requested).toEqual([`/api/jobs/${id}`, `/api/jobs/${id}?from=4&cuts=0`, `/api/jobs/${id}?from=8&cuts=0`]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("names the job that started it, and lists the jobs it started, as the jobs list names their parents", async () => {
    const harness = make_deployment();
    const create = (kind: "update" | "build", parent_job_id: number | null) => harness.store.create_job({
      deployment_id: "host-deploy", kind, command: "{}", agent: null, run_id: null, trigger: "manual", started_epoch: 1, parent_job_id,
    });
    const parent = create("update", null);
    const child = create("build", parent);
    const { inject } = await start_app(harness);

    expect((await inject("GET", `/api/jobs/${parent}`)).json()).toMatchObject({
      parent_job_id: null, children: [{ id: child, deployment_id: "host-deploy", kind: "build", state: "running", trigger: "manual", started_epoch: 1, finished_epoch: null }],
    });
    expect((await inject("GET", `/api/jobs/${child}`)).json()).toMatchObject({ parent_job_id: parent, children: [] });
    expect((await inject("GET", "/api/jobs")).json()).toEqual(expect.arrayContaining([expect.objectContaining({ id: child, parent_job_id: parent })]));
  });
});

describe("/api/jobs/:id/force-start", () => {
  it("refuses a job that is not waiting to start, and answers 404 for none", async () => {
    const { inject } = await start_app();
    const { job_id } = (await inject("POST", "/api/deployments/host-deploy/actions/build")).json<{ job_id: number }>();

    const refused = await inject("POST", `/api/jobs/${job_id}/force-start`);
    expect(refused.statusCode).toBe(409);
    expect(refused.json<{ message: string }>().message).toContain("only a held Build or a switch waiting to build can be force started");
    expect((await inject("POST", "/api/jobs/999/force-start")).statusCode).toBe(404);
  });
});

describe("/api/jobs/:id/stop", () => {
  it("stops a running job's run, and the job fails as stopped by whoever asked", async () => {
    const harness = make_deployment();
    const { inject } = await start_app(harness, [], [], [], harness.agents);
    const { job_id } = (await inject("POST", "/api/deployments/host-deploy/actions/build")).json<{ job_id: number }>();

    const stopped = await inject("POST", `/api/jobs/${job_id}/stop`);
    await harness.deployment.cycle();

    expect(stopped.statusCode).toBe(200);
    expect(harness.agent.last_run("build")?.stopped).toBe(true);
    expect(harness.store.job(job_id)).toMatchObject({ state: "failed", exit_code: 143, error: "Stopped by admin" });
    expect(harness.store.events("host-deploy").map((event) => event.message)).toContain(`admin stopped job #${job_id} (build)`);
    expect((await inject("POST", `/api/jobs/${job_id}/stop`)).statusCode).toBe(409);
    expect((await inject("POST", "/api/jobs/999/stop")).statusCode).toBe(404);
  });

  it("stops an update building its candidate through its flake, which stops its Builds", async () => {
    const harness = make_deployment();
    const flake = new Flake(flake_settings({ id: "config", url: "github:owner/config", push_ssh_key: "/k", check_update: "build", input_check_interval: null }), {
      store: harness.store, agents: harness.agents, now: () => clock.now, checked_attributes: () => ["host"],
      candidate_builders: () => [{ id: "host-deploy", agent: () => null, host_name: () => "host", operation: () => ({ kind: "programs", steps: [{ argv: ["nix", "build"] }] }), ended: () => {} }],
    });
    harness.agent.answers.push(["flake metadata", metadata()]);
    const { inject } = await start_app(harness, [], [flake], [], harness.agents);
    const job_id = (await flake.update()).job_id!;
    harness.agent.end(harness.agent.last_run('"kind":"github_update"')!, `Candidate ${"c".repeat(40)} on x-nix/flake-update\n`, 0);
    await flake.cycle();

    const stopped = await inject("POST", `/api/jobs/${job_id}/stop`);
    expect(stopped.json()).toMatchObject({ ok: true, job_id });
    expect(harness.agent.last_run("nix build")?.stopped).toBe(true);
  });

  it("stops a Build held behind another system's build before its run starts", async () => {
    const harness = make_deployment();
    harness.store.create_job({ deployment_id: "other", kind: "build", command: "{}", agent: "host", run_id: "other-build", trigger: "automatic", started_epoch: 0 });
    const { inject } = await start_app(harness, [], [], [], harness.agents);
    const { job_id } = (await inject("POST", "/api/deployments/host-deploy/actions/build")).json<{ job_id: number }>();

    const stopped = await inject("POST", `/api/jobs/${job_id}/stop`);

    expect(stopped.statusCode).toBe(200);
    expect(harness.store.job(job_id)).toMatchObject({ state: "failed", error: "admin stopped it before it started" });
    expect(harness.agent.last_run("build")).toBeUndefined();
  });

  it("leaves a run that ended on its own with its own outcome", async () => {
    const harness = make_deployment();
    const { inject } = await start_app(harness, [], [], [], harness.agents);
    const { job_id } = (await inject("POST", "/api/deployments/host-deploy/actions/build")).json<{ job_id: number }>();
    harness.agent.end(harness.agent.last_run("build")!, "", 0);

    const refused = await inject("POST", `/api/jobs/${job_id}/stop`);
    await harness.deployment.cycle();

    expect(refused.statusCode).toBe(409);
    expect(harness.store.job(job_id)?.error).not.toBe("Stopped by admin");
  });
});

describe("stopping a guarded switch", () => {
  // A guarded switch started from the page, its run having printed the given marker lines, and the poll that copied them.
  async function guarded_switch(markers: string[]) {
    const harness = make_deployment({ magic_rollback: true });
    const app_session = await start_app(harness, [], [], [], harness.agents);
    const { job_id } = (await app_session.inject("POST", "/api/deployments/host-deploy/actions/switch")).json<{ job_id: number }>();
    const run = harness.agent.last_run("nixos-rebuild")!;
    harness.agent.write(run, markers.map((marker) => `${switch_mark} ${marker}\n`).join(""));
    await harness.deployment.cycle();
    return { harness, inject: app_session.inject, job_id, run };
  }

  it("after the activation tells the watchdog to roll back, letting the run end with its outcome", async () => {
    const { harness, inject, job_id, run } = await guarded_switch(["activated"]);

    const stopped = await inject("POST", `/api/jobs/${job_id}/stop`);

    expect(stopped.statusCode).toBe(200);
    expect(stopped.json().message).toContain("watchdog was told to roll back");
    const signal = harness.agent.operations.find((operation) => operation.kind === "signal_rollback");
    expect(signal).toMatchObject({ reason: "Stopped by admin after the activation" });
    expect(run.alive).toBe(true);
    expect((await inject("POST", `/api/jobs/${job_id}/stop`)).json().message).toContain("is rolling back");

    harness.agent.end(run, `${switch_mark} outcome rolled-back Stopped by admin after the activation\n`, 1);
    await harness.deployment.cycle();
    expect(harness.store.job(job_id)).toMatchObject({ state: "failed", exit_code: 1 });
    expect(harness.store.job(job_id)!.output).toContain("told its watchdog to roll back");
  });

  it("is stopped outright once no outcome came in the watchdog's window", async () => {
    const { harness, inject, job_id, run } = await guarded_switch(["activated", "awaiting-confirmation"]);
    await inject("POST", `/api/jobs/${job_id}/stop`);

    await stop_overdue_rollbacks(() => clock.now + 3600);

    expect(run.stopped).toBe(true);
    expect(harness.store.events("host-deploy")[0]?.message).toContain("its watchdog gave no outcome in its window");
  });

  it("is stopped outright when the signal cannot reach the watchdog, saying nothing will roll it back", async () => {
    const { harness, inject, job_id, run } = await guarded_switch(["activated"]);
    harness.agent.answers.push(["signal_rollback", result(1, "", "the watch folder is gone")]);

    const stopped = await inject("POST", `/api/jobs/${job_id}/stop`);

    expect(stopped.json().message).toContain("nothing will roll the host back");
    expect(run.stopped).toBe(true);
    expect(harness.store.job(job_id)!.output).toContain("the watch folder is gone");
  });

  it("once its watchdog has started, before the activation ends, tells the watchdog to roll back too", async () => {
    const { harness, inject, job_id, run } = await guarded_switch(["phase watch", "phase switch"]);

    const stopped = await inject("POST", `/api/jobs/${job_id}/stop`);

    expect(stopped.json().message).toContain("was switching under its watchdog, so the watchdog was told to roll back");
    expect(harness.agent.operations.find((operation) => operation.kind === "signal_rollback")).toMatchObject({ reason: "Stopped by admin before the activation ended" });
    expect(run.alive).toBe(true);
    expect(harness.store.job(job_id)!.output).toContain("stopped the switch under its watchdog");
  });

  it("before its watchdog starts is a plain stop", async () => {
    const { harness, inject, job_id, run } = await guarded_switch([]);

    expect((await inject("POST", `/api/jobs/${job_id}/stop`)).json().message).toBe(`Stopped job #${job_id}`);
    expect(run.stopped).toBe(true);
    expect(harness.agent.operations.some((operation) => operation.kind === "signal_rollback")).toBe(false);
  });
});

describe("/api/hosts/:name/runs", () => {
  it("lists the agent's runs with the job following each, and stops or removes one nothing follows", async () => {
    const harness = make_deployment();
    const { inject } = await start_app(harness, [], [], [harness.host], harness.agents);
    const { job_id } = (await inject("POST", "/api/deployments/host-deploy/actions/build")).json<{ job_id: number }>();
    await harness.agent.start("left-behind", { kind: "probe" });

    const runs = (await inject("GET", "/api/hosts/host/runs")).json<AgentRunView[]>();
    const followed = runs.find((run) => run.job !== null)!;

    expect(runs).toHaveLength(2);
    expect(followed.job).toMatchObject({ id: job_id, kind: "build", state: "running" });
    expect(runs.find((run) => run.run_id === "left-behind")!.job).toBeNull();
    expect((await inject("POST", `/api/hosts/host/runs/${followed.run_id}/forget`)).statusCode).toBe(409);
    expect((await inject("POST", "/api/hosts/host/runs/left-behind/forget")).statusCode).toBe(409);
    expect((await inject("POST", "/api/hosts/host/runs/left-behind/stop")).json()).toMatchObject({ ok: true, job_id: null });
    expect((await inject("POST", "/api/hosts/host/runs/left-behind/forget")).statusCode).toBe(200);
    expect((await harness.agent.runs()).map((run) => run.run_id)).toEqual([followed.run_id]);
    expect((await inject("POST", "/api/hosts/host/runs/left-behind/explode")).statusCode).toBe(400);
  });

  it("says why the runs could not be read or acted on", async () => {
    const harness = make_deployment();
    const { inject } = await start_app(harness, [], [], [harness.host], harness.agents);
    await harness.agent.start("ended", { kind: "probe" });
    harness.agent.end(harness.agent.last_run()!, "", 0);

    expect((await inject("GET", "/api/hosts/host/runs")).statusCode).toBe(200);
    expect((await inject("POST", "/api/hosts/host/runs/ended/stop")).json()).toMatchObject({ ok: false, message: "The run ended had already ended" });
    expect((await inject("POST", "/api/hosts/host/runs/missing/stop")).json()).toMatchObject({ ok: false, message: expect.stringContaining("Could not stop the run missing") });
    harness.agent.forget = async () => {
      throw new Error("disk is read-only");
    };
    expect((await inject("POST", "/api/hosts/host/runs/ended/forget")).json()).toMatchObject({ ok: false, message: "Could not remove the run ended: disk is read-only" });
    expect((await inject("GET", "/api/hosts/nowhere/runs")).statusCode).toBe(404);
  });

  it("answers 502 when the host's agent is away, and 503 without agents", async () => {
    const harness = make_deployment();
    const away = new AgentPool("server", new FakeAgent());
    const { inject } = await start_app(harness, [], [], [harness.host], away);

    expect((await inject("GET", "/api/hosts/host/runs")).json()).toEqual({ error: "No agent named 'host' is connected" });
    await app!.close();
    const { inject: without } = await start_app(harness, [], [], [harness.host]);
    expect((await without("GET", "/api/hosts/host/runs")).statusCode).toBe(503);
    expect((await without("POST", "/api/hosts/host/runs/x/stop")).statusCode).toBe(503);
  });

  it("stops a run a job follows as that job, so it fails as stopped", async () => {
    const harness = make_deployment();
    const { inject } = await start_app(harness, [], [], [harness.host], harness.agents);
    const { job_id } = (await inject("POST", "/api/deployments/host-deploy/actions/build")).json<{ job_id: number }>();

    const stopped = await inject("POST", `/api/hosts/host/runs/${harness.agent.last_run("build")!.run_id}/stop`);
    await harness.deployment.cycle();

    expect(stopped.json()).toMatchObject({ ok: true, job_id });
    expect(harness.store.job(job_id)).toMatchObject({ state: "failed", error: "Stopped by admin" });
  });
});

// ── Login ────────────────────────────────────────────────────────────────────

describe("logging in", () => {
  it("is needed for every API route but the health check", async () => {
    const { server } = await start_app();

    expect((await server.inject({ method: "GET", url: "/api/deployments" })).statusCode).toBe(401);
    expect((await server.inject({ method: "POST", url: "/api/deployments/host-deploy/actions/reboot" })).statusCode).toBe(401);
    expect((await server.inject({ method: "GET", url: "/api/health" })).statusCode).toBe(200);
  });

  it("refuses a wrong password, and every try from an address after five in five minutes, right or wrong", async () => {
    // Signing in to start the app is the first of the five.
    const { server } = await start_app();
    const attempt = (guess: string) => server.inject({ method: "POST", url: "/api/login", payload: { name: "admin", password: guess } });

    for (let count = 0; count < 4; count++) expect((await attempt("wrong")).statusCode).toBe(401);
    const refused = await attempt(password);

    expect(refused.statusCode).toBe(429);
    expect(refused.json()).toMatchObject({ error: "Too many tries; wait a few minutes." });
  });

  it("refuses every try from an address after twenty failures in five minutes, whatever names they give", async () => {
    const { server } = await start_app();
    const attempt = (name: string, guess: string) => server.inject({ method: "POST", url: "/api/login", payload: { name, password: guess } });

    for (let count = 0; count < 20; count++) expect((await attempt(`guess-${count}`, "wrong")).statusCode).toBe(401);
    const refused = await attempt("operator", "another password");

    expect(refused.statusCode).toBe(429);
    expect(Number(refused.headers["retry-after"])).toBeGreaterThan(0);
    expect(refused.json()).toEqual({ error: "Too many tries; wait a few minutes." });
  });

  it("signs each user in with their own password and tells the page who they are", async () => {
    const { server } = await start_app();
    const attempt = (name: string, guess: string) => server.inject({ method: "POST", url: "/api/login", payload: { name, password: guess } });

    const login = await attempt("Operator", "another password");
    const cookie = String(login.headers["set-cookie"]).split(";")[0];

    expect(login.statusCode).toBe(204);
    expect((await server.inject({ method: "GET", url: "/api/me", headers: { cookie } })).json()).toMatchObject({ name: "operator", role: "admin" });
    expect((await attempt("operator", password)).statusCode).toBe(401);
    expect((await attempt("nobody", password)).statusCode).toBe(401);
  });

  it("lets a viewer added on the Users page read but change nothing", async () => {
    const { server, inject } = await start_app();
    expect((await inject("POST", "/api/users", { name: "vera", role: "viewer", access: null, password: "a long viewer password" })).statusCode).toBe(201);
    const login = await server.inject({ method: "POST", url: "/api/login", payload: { name: "vera", password: "a long viewer password" } });
    const headers = { cookie: String(login.headers["set-cookie"]).split(";")[0] };

    expect((await server.inject({ method: "GET", url: "/api/deployments", headers })).statusCode).toBe(200);
    expect((await server.inject({ method: "POST", url: "/api/deployments/host-deploy/actions/reboot", headers })).statusCode).toBe(403);
    expect((await server.inject({ method: "GET", url: "/api/builds/1/products/0", headers })).statusCode).toBe(403);
    expect((await server.inject({ method: "GET", url: "/api/provisioning/media/1/download?path=nixos.iso", headers })).statusCode).toBe(403);
  });

  it("lets an operator run the day-to-day actions but change no settings, pins, accounts or tokens", async () => {
    const { server, inject } = await start_app();
    expect((await inject("POST", "/api/users", { name: "otto", role: "operator", access: null, password: "a long operator password" })).statusCode).toBe(201);
    const login = await server.inject({ method: "POST", url: "/api/login", payload: { name: "otto", password: "a long operator password" } });
    const headers = { cookie: String(login.headers["set-cookie"]).split(";")[0] };

    expect((await server.inject({ method: "GET", url: "/api/me", headers })).json()).toMatchObject({ name: "otto", role: "operator" });
    expect((await server.inject({ method: "POST", url: "/api/deployments/host-deploy/refresh", headers })).statusCode).toBe(200);
    expect((await server.inject({ method: "POST", url: "/api/deployments/host-deploy/pin", headers, payload: { pin: null } })).statusCode).toBe(403);
    expect((await server.inject({ method: "POST", url: "/api/users", headers, payload: { name: "eve", role: "admin", access: null, password: "a long other password" } })).statusCode).toBe(403);
    expect((await server.inject({ method: "GET", url: "/api/users", headers })).statusCode).toBe(403);
    expect((await server.inject({ method: "GET", url: "/api/builds/1/products/0", headers })).statusCode).toBe(403);
    expect((await server.inject({ method: "POST", url: "/api/fleet/freeze", headers, payload: { frozen: true } })).statusCode).toBe(403);
  });

  it("ends the session on signing out", async () => {
    const { inject } = await start_app();

    await inject("POST", "/api/logout");

    expect((await inject("GET", "/api/deployments")).statusCode).toBe(401);
  });
});

describe("a path not spelled canonically", () => {
  // Sends one raw request line over a socket, as a client may send a target the test injector would rewrite.
  async function raw_request(server: FastifyInstance, target: string): Promise<string> {
    const address = new URL(await server.listen({ host: "127.0.0.1", port: 0 }));
    const socket = connect(Number(address.port), address.hostname);
    socket.end(`GET ${target} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n`);
    let answer = "";
    for await (const chunk of socket) answer += String(chunk);
    return before(answer, "\r\n");
  }

  it("is refused without a session before any route runs", async () => {
    const harness = make_deployment();
    const { server } = await start_app(harness, [], [], [harness.host]);
    const targets: ["GET" | "POST", string][] = [
      ["GET", "/%61pi/hosts"], ["POST", "/%61pi/hosts/host/actions/reboot"], ["POST", "/%61pi/deployments/host-deploy/actions/switch"],
      ["GET", "/%61pi/users"], ["GET", "/api/%68osts"], ["GET", "//api/hosts"], ["GET", "/api;x/hosts"], ["GET", "/%2561pi/hosts"],
      ["GET", "/%61Pi/hosts"], ["GET", "/%41pi/hosts"], ["POST", "/api/hosts/host/actions/%72eboot"], ["GET", "/api/./hosts"],
    ];

    for (const [method, url] of targets) {
      const response = await server.inject({ method, url });
      expect([400, 401], `${method} ${url}`).toContain(response.statusCode);
    }
    expect(harness.store.jobs()).toEqual([]);
    expect(harness.agent.commands).toEqual([]);
  });

  it("is refused when sent as an absolute URL", async () => {
    const { server } = await start_app();

    expect(await raw_request(server, "http://localhost/api/hosts")).toBe("HTTP/1.1 400 Bad Request");
  });

  it("does not let a viewer download", async () => {
    const { server, inject } = await start_app();
    await inject("POST", "/api/users", { name: "vera", role: "viewer", access: null, password: "a long viewer password" });
    const login = await server.inject({ method: "POST", url: "/api/login", payload: { name: "vera", password: "a long viewer password" } });
    const headers = { cookie: String(login.headers["set-cookie"]).split(";")[0] };

    for (const url of ["/api/builds/1/%70roducts/0", "/api/provisioning/media/1/%64ownload?path=nixos.iso", "/api/builds/1/products/%30%2F"]) {
      const response = await server.inject({ method: "GET", url, headers });
      expect([400, 403], url).toContain(response.statusCode);
    }
    expect((await server.inject({ method: "GET", url: "/api/hosts", headers })).statusCode).toBe(200);
  });

  it("lets a viewer read a name holding an escape, but refuses an escaped slash in it, which X-Libs alone would let through", async () => {
    const { server, inject } = await start_app();
    await inject("POST", "/api/users", { name: "vera", role: "viewer", access: null, password: "a long viewer password" });
    const login = await server.inject({ method: "POST", url: "/api/login", payload: { name: "vera", password: "a long viewer password" } });
    const headers = { cookie: String(login.headers["set-cookie"]).split(";")[0] };

    const spaced = await server.inject({ method: "GET", url: "/api/hosts/no%20such%20host", headers });
    const questioned = await server.inject({ method: "GET", url: "/api/hosts/a%3Fb", headers });
    const slashed = await server.inject({ method: "GET", url: "/api/hosts/a%2Fb", headers });
    const download = await server.inject({ method: "GET", url: "/api/builds/1/products/0%3F", headers });

    expect(spaced.json()).toEqual({ error: "No host named 'no such host'" });
    expect(questioned.json()).toEqual({ error: "No host named 'a?b'" });
    expect([slashed.statusCode, slashed.json()]).toEqual([400, { error: "The path escapes a character that needs no escaping." }]);
    expect(download.statusCode).toBe(403);
  });

  it("leaves canonical paths, escaped names and query strings as they were", async () => {
    const harness = make_deployment();
    const { server, inject } = await start_app(harness, [], [], [harness.host]);

    expect((await server.inject({ method: "GET", url: "/api/health?x=%61" })).statusCode).toBe(200);
    expect((await server.inject({ method: "POST", url: "/api/webhook" })).statusCode).toBe(404);
    expect((await server.inject({ method: "GET", url: "/api/hosts" })).statusCode).toBe(401);
    expect((await inject("GET", "/api/hosts/host")).statusCode).toBe(200);
    expect((await inject("GET", "/api/hosts/no%20such%20host")).json()).toEqual({ error: "No host named 'no such host'" });
    expect((await inject("GET", "/api/hosts/h%C3%B6st")).json()).toEqual({ error: "No host named 'höst'" });
    expect((await inject("GET", "/api/deployments/host-deploy?view=%61")).statusCode).toBe(200);
  });
});

describe("the accounts file", () => {
  it("reads one user per line, and a bare hash as admin", () => {
    const hash = hash_password("unused");

    const accounts = parse_accounts(`# the operators\n${hash}\n\nalice:${hash}\n`);

    expect([...accounts.keys()]).toEqual(["admin", "alice"]);
  });

  it("refuses a user named twice or a line without a hash", () => {
    const hash = hash_password("unused");

    expect(() => parse_accounts(`alice:${hash}\nalice:${hash}`)).toThrow("second time");
    expect(() => parse_accounts("alice:hunter2")).toThrow("does not hold a hash");
  });
});

// ── Unknown paths ────────────────────────────────────────────────────────────

describe("an unknown path", () => {
  it("answers 404 as JSON under /api", async () => {
    const { inject } = await start_app();

    const response = await inject("GET", "/api/nothing-here");

    expect(response.statusCode).toBe(404);
  });
});

describe("/api/hosts", () => {
  it("lists each host with its store's collection and its deployments", async () => {
    const harness = make_deployment();
    const { inject } = await start_app(harness, [], [], [harness.host]);

    const [host] = (await inject("GET", "/api/hosts")).json<HostView[]>();

    expect(host).toMatchObject({ name: "host", deployments: [{ id: "host-deploy" }] });
    expect(host?.gc?.command).toBe("sudo -n nix-collect-garbage --delete-older-than 7d");
    expect(host?.actions.map((action) => action.id)).toEqual(["collect", "reboot"]);
    expect((await inject("POST", "/api/hosts/host/actions/collect")).statusCode).toBe(200);
    expect((await inject("POST", "/api/hosts/host/actions/collect")).statusCode).toBe(409);
    expect((await inject("GET", "/api/hosts/missing")).statusCode).toBe(404);
  });

  it("sets the next boot to a known entry and refuses others", async () => {
    const harness = make_deployment();
    harness.agent.boot_probe_result = result(0, JSON.stringify({
      loader: "efi", default: "0001", next: null,
      entries: [{ id: "0001", title: "Linux Boot Manager", default: true, next: false }, { id: "0003", title: "Windows Boot Manager", default: false, next: false }],
    }));
    await harness.host.cycle();
    const { server, inject } = await start_app(harness, [], [], [harness.host]);
    const cookie = String((await server.inject({ method: "POST", url: "/api/login", payload: { name: "admin", password } })).headers["set-cookie"]).split(";")[0];
    const post = (payload: unknown) => server.inject({ method: "POST", url: "/api/hosts/host/next-boot", headers: { cookie }, payload: payload as object });

    expect((await inject("GET", "/api/hosts/host")).json<HostView>().next_boot_refusal).toBeNull();
    expect((await post({ entry: "0003" })).statusCode).toBe(200);
    expect(harness.agent.ran("sudo -n efibootmgr --bootnext 0003")).toBe(true);
    expect((await post({ entry: "9999" })).statusCode).toBe(409);
    expect((await post({})).statusCode).toBe(400);
  });
  it("refuses a body that is not JSON before the route takes it for an empty one", async () => {
    const harness = make_deployment();
    const { server } = await start_app(harness);
    const cookie = String((await server.inject({ method: "POST", url: "/api/login", payload: { name: "admin", password } })).headers["set-cookie"]).split(";")[0];

    const reply = await server.inject({ method: "POST", url: "/api/deployments/host/diff", headers: { cookie, "content-type": "application/json" }, payload: "{force" });

    expect(reply.statusCode).toBe(400);
    expect(reply.body).toContain("The request body is not JSON");
    expect(harness.agent.commands).toEqual([]);
  });
});

// ── Caches ───────────────────────────────────────────────────────────────────

describe("rollback, generations and closures", () => {
  const generations = generations_result([
    { generation: 1, path: "/nix/store/a-system" },
    { generation: 2, path: "/nix/store/b-system", current: true, profile: true },
  ]);

  it("lists generations and rolls back to one, refusing a malformed request", async () => {
    const harness = make_deployment();
    harness.agent.answers.push(['"kind":"generations"', generations]);
    const { inject } = await start_app(harness);

    const listed = (await inject("GET", "/api/deployments/host-deploy/generations")).json<{ generations: { generation: number }[] }>();
    const bad = await inject("POST", "/api/deployments/host-deploy/rollback", { generation: "one" });
    const started = await inject("POST", "/api/deployments/host-deploy/rollback", { generation: 1, reason: "broken wifi" });

    expect(listed.generations.map((generation) => generation.generation)).toEqual([2, 1]);
    expect(bad.statusCode).toBe(400);
    expect(started.statusCode).toBe(200);
    expect(harness.deployment.running_job()?.command).toContain("broken wifi");
  });

  it("sizes each generation's closure in one read", async () => {
    const [first, second] = ["a", "b"].map((letter) => `/nix/store/${letter.repeat(32)}-nixos-system`) as [string, string];
    const harness = make_deployment();
    harness.agent.answers.push(['"kind":"generations"', generations_result([{ generation: 1, path: first }, { generation: 2, path: second, current: true }])]);
    harness.agent.answers.push(['"--closure-size"', result(0, JSON.stringify({ [first]: { closureSize: 100 }, [second]: { closureSize: 250 } }))]);
    const { inject } = await start_app(harness);

    const answer = (await inject("GET", "/api/deployments/host-deploy/generations/sizes")).json<{ sizes: unknown[] }>();

    expect(answer.sizes).toEqual([{ generation: 2, closure_size_bytes: 250 }, { generation: 1, closure_size_bytes: 100 }]);
  });

  it("refuses a closure for a generation that is not a number", async () => {
    const { inject } = await start_app();

    expect((await inject("GET", "/api/deployments/host-deploy/closure?generation=1;rm")).statusCode).toBe(400);
    expect((await inject("GET", "/api/deployments/host-deploy/closure")).statusCode).toBe(502);
  });
});

describe("/api/samples", () => {
  it("answers the named metrics oldest first, and refuses none", async () => {
    const harness = make_deployment();
    const now = Math.floor(Date.now() / 1000);
    harness.store.add_sample("host:host", "store_paths", now - 600, 2);
    harness.store.add_sample("host:host", "store_paths", now - 1200, 1);
    harness.store.add_sample("host:other", "store_used_percent", now - 600, 50);
    const { inject } = await start_app(harness);

    const answer = (await inject("GET", `/api/samples?owner=host:host&metrics=store_paths,store_used_percent&since=${now - 3600}`)).json<{ value: number }[]>();

    expect(answer.map((sample) => sample.value)).toEqual([1, 2]);
    expect((await inject("GET", "/api/samples?metrics=nonsense")).statusCode).toBe(400);
  });

  it("averages a long period's readings over spans that keep each series to a chart's points, keeping each collection as it was", async () => {
    const harness = make_deployment();
    const now = Math.floor(Date.now() / 1000);
    const start = now - 30 * 86400;
    for (let epoch = start; epoch < now; epoch += 300) harness.store.add_sample("host:host", "store_used_percent", epoch, 50 + (epoch % 7));
    harness.store.add_sample("host:host", "collection_freed_bytes", now - 3601, 7);
    harness.store.add_sample("host:host", "collection_freed_bytes", now - 3599, 9);
    const { inject } = await start_app(harness);

    const answer = (await inject("GET", `/api/samples?metrics=store_used_percent,collection_freed_bytes&since=${start}`)).json<{ metric: string; epoch: number; value: number }[]>();

    const used = answer.filter((sample) => sample.metric === "store_used_percent");
    expect(sample_bucket_seconds(30 * 86400)).toBe(7200);
    expect(used.length).toBeLessThanOrEqual(361);
    expect(used.every((sample) => sample.epoch % 7200 === 0 && sample.value >= 50 && sample.value <= 56)).toBe(true);
    expect(answer.filter((sample) => sample.metric === "collection_freed_bytes").map((sample) => sample.value)).toEqual([7, 9]);
    expect(answer.map((sample) => sample.epoch)).toEqual(answer.map((sample) => sample.epoch).sort((a, b) => a - b));
  });

  it("keeps the newest readings when there are more than an answer holds", () => {
    const harness = make_deployment();
    for (let epoch = 1; epoch <= 5; epoch++) harness.store.add_sample("host:host", "store_paths", epoch, epoch);
    expect(harness.store.samples({ metrics: ["store_paths"], since_epoch: 0, limit: 2 }).map((sample) => sample.value)).toEqual([4, 5]);
    const plan = harness.store.sql.prepare("EXPLAIN QUERY PLAN SELECT owner_id FROM samples WHERE metric IN ('store_paths') AND epoch >= 0").all() as { detail: string }[];
    expect(plan.map((row) => row.detail).join(" ")).toContain("samples_by_metric");
  });
});

describe("/api/caches", () => {
  it("lists each cache with its targets, and starts a build on one", async () => {
    const harness = make_deployment();
    const cache = new Cache(cache_settings({ id: "fleet", cache_url: "https://cache.example/fleet", configurations: ["Alpha"] }), { store: harness.store, agents: harness.agents, now: () => clock.now });
    const { inject } = await start_app(harness, [cache]);

    const view = defined((await inject("GET", "/api/caches")).json<CacheView[]>()[0]);
    expect(view.targets.map((target) => [target.name, target.refusals.push])).toEqual([["Alpha", "No push_command is set, so X-Nix cannot push"]]);

    expect(view.build_all_refusal).toBeNull();
    const started = await inject("POST", "/api/caches/fleet/targets/Alpha/build");
    expect(started.statusCode).toBe(200);
    expect((await inject("POST", "/api/caches/fleet/build-all")).statusCode).toBe(409);
    expect((await inject("POST", "/api/caches/fleet/targets/Gamma/build")).statusCode).toBe(409);
    expect((await inject("POST", "/api/caches/fleet/targets/Alpha/delete")).statusCode).toBe(400);
    expect((await inject("GET", "/api/caches/nope")).statusCode).toBe(404);
  });

  it("starts Build all as a job of Builds, and stops it through the job's stop", async () => {
    const harness = make_deployment();
    const cache = new Cache(cache_settings({ id: "fleet", cache_url: "https://cache.example/fleet", configurations: ["Alpha", "Beta"] }), { store: harness.store, agents: harness.agents, now: () => clock.now });
    const { inject } = await start_app(harness, [cache]);

    const started = await inject("POST", "/api/caches/fleet/build-all");
    expect(started.statusCode).toBe(200);
    const parent = defined(started.json<{ job_id: number }>().job_id);
    expect(harness.store.child_jobs(parent).map((child) => child.kind)).toEqual(["build-target"]);
    const answered = (await inject("GET", `/api/jobs/${parent}`)).json<JobWithOutputFrom>();
    expect(answered.for).toEqual({ kind: "cache", name: "fleet", target_deployment: null });
    expect(answered.children.map((child) => [child.target, child.for?.kind])).toEqual([["Alpha", "cache"]]);
    expect((await inject("GET", "/api/jobs?limit=5")).json<Job[]>().map((job) => job.for?.kind)).toContain("cache");

    const stopped = await inject("POST", `/api/jobs/${parent}/stop`);
    expect(stopped.json()).toMatchObject({ ok: true, job_id: parent });
    expect(harness.store.job(parent)?.state).toBe("failed");
  });

  it("starts a cache's gc_unit with Collect now, refusing one without it", async () => {
    const harness = make_deployment();
    const values = { cache_url: "https://cache.example/fleet", configurations: ["Alpha"], info_url: false };
    const collecting = new Cache(cache_settings({ ...values, id: "fleet", gc_unit: "attic-gc.service" }), { store: harness.store, agents: harness.agents, now: () => clock.now });
    const plain = new Cache(cache_settings({ ...values, id: "plain" }), { store: harness.store, agents: harness.agents, now: () => clock.now });
    const { inject } = await start_app(harness, [collecting, plain]);

    const view = (await inject("GET", "/api/caches/fleet")).json<CacheView>();
    expect([view.gc_unit, view.collect_refusal]).toEqual(["attic-gc.service", null]);
    const started = await inject("POST", "/api/caches/fleet/collect");
    expect(started.statusCode).toBe(200);
    expect(collecting.running_job()?.kind).toBe("collect");
    expect((await inject("POST", "/api/caches/fleet/collect")).statusCode).toBe(409);
    const refused = await inject("POST", "/api/caches/plain/collect");
    expect([refused.statusCode, refused.json<{ message: string }>().message]).toEqual([409, "No gc_unit is set, so X-Nix cannot collect this cache's garbage"]);
    expect((await inject("POST", "/api/caches/nope/collect")).statusCode).toBe(404);
  });
});

describe("tokens the config declares", () => {
  it("let a read-only token read drift and coverage, but act on nothing", async () => {
    const harness = make_deployment();
    const secret = "xn_" + "a".repeat(64);
    app = await build_app({ serve_web: false, logger: false, accounts, store: harness.store, poller: new Poller([harness.deployment], null), tokens: [{ name: "x-monitor", scope: "read", token: secret }] });
    const headers = { authorization: `Bearer ${secret}` };

    expect((await app.inject({ method: "GET", url: "/api/drift", headers })).statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url: "/api/coverage", headers })).statusCode).toBe(200);
    expect((await app.inject({ method: "POST", url: "/api/deployments/host-deploy/refresh", headers })).statusCode).toBe(403);
    expect((await app.inject({ method: "GET", url: "/api/drift", headers: { authorization: `Bearer xn_${"b".repeat(64)}` } })).statusCode).toBe(401);
  });
});

describe("/api/drift", () => {
  it("answers unknown before a reading, then drifted with both systems and since when", async () => {
    const harness = make_deployment();
    const { inject } = await start_app(harness);
    expect((await inject("GET", "/api/drift")).json<DriftEntry[]>()).toMatchObject([{ id: "host-deploy", host: "host", state: "unknown", status: null }]);

    await collect(harness);

    const [entry] = (await inject("GET", "/api/drift")).json<DriftEntry[]>();
    expect(entry).toMatchObject({ state: "drifted", status: "warning", running: current_closure, target: target_closure, drift_since_epoch: clock.now, in_sync_since_epoch: null });
  });

  it("answers in_sync once the host runs the flake's system", async () => {
    const harness = make_deployment();
    const { inject } = await start_app(harness);

    await collect(harness, { evaluation: result(0, `${current_closure}\n`) });

    expect((await inject("GET", "/api/drift")).json<DriftEntry[]>()).toMatchObject([{ state: "in_sync", running: current_closure, target: current_closure, drift_since_epoch: null }]);
  });

  it("answers eval_failed when the flake did not evaluate", async () => {
    const harness = make_deployment();
    const { inject } = await start_app(harness);

    await collect(harness, { evaluation: result(1, "", "error: attribute missing") });

    expect((await inject("GET", "/api/drift")).json<DriftEntry[]>()[0]).toMatchObject({ state: "eval_failed", eval_error: expect.stringContaining("attribute missing") });
  });
});

describe("/api/coverage", () => {
  it("counts each target's state, listing one no check reached as unchecked", async () => {
    const harness = make_deployment();
    const cache = new Cache(cache_settings({ id: "fleet", cache_url: "https://cache.example/fleet", configurations: ["Alpha", "Beta", "Gamma", "Delta"] }), { store: harness.store, agents: harness.agents, now: () => clock.now });
    const row = { local: true, own: 10, missing: [], pushed: "", status: "online", summary: "", eval_error: null };
    harness.store.save_cache_reading("fleet", {
      status: "warning", checked_epoch: clock.now, messages: [], revision: "abc", evaluated_epoch: clock.now,
      rows: [
        { ...row, name: "Alpha", target: "/nix/store/a", built: true, missing_count: 0, pushed_ok: true },
        { ...row, name: "Beta", target: "/nix/store/b", built: true, missing_count: 2, pushed_ok: false },
        { ...row, name: "Gamma", target: null, built: null, missing_count: 0, pushed_ok: false, eval_error: "error: boom" },
      ],
    });
    const { inject } = await start_app(harness, [cache]);

    const [entry] = (await inject("GET", "/api/coverage")).json<CoverageEntry[]>();

    expect(entry).toMatchObject({ id: "fleet", status: "warning", revision: "abc", counts: { pushed: 1, partly_pushed: 1, not_built: 0, eval_failed: 1, unchecked: 1 } });
    expect(entry?.targets.map((target) => [target.name, target.state, target.missing_count])).toEqual([
      ["Alpha", "pushed", 0], ["Beta", "partly_pushed", 2], ["Gamma", "eval_failed", 0], ["Delta", "unchecked", 0],
    ]);
  });
});

// ── Change feed ──────────────────────────────────────────────────────────────

describe("/api/events", () => {
  it("needs a session", async () => {
    const { server } = await start_app();

    expect((await server.inject({ method: "GET", url: "/api/events" })).statusCode).toBe(401);
  });

  it("tells an open page once the store changes", async () => {
    const harness = make_deployment();
    const { server } = await start_app(harness);
    const login = await server.inject({ method: "POST", url: "/api/login", payload: { name: "admin", password } });
    const address = await server.listen({ host: "127.0.0.1", port: 0 });
    const response = await fetch(`${address}/api/events`, { headers: { cookie: before(String(login.headers["set-cookie"]), ";") } });
    const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
    let seen = "";
    while (!seen.includes("event: hello")) seen += (await reader.read()).value ?? "";

    harness.store.add_event(harness.deployment.id, 1, "info", "Something changed");
    while (!seen.includes("event: changed")) seen += (await reader.read()).value ?? "";
    await reader.cancel();

    expect(seen).toContain("event: changed");
  });
});

describe("a person's dashboards", () => {
  it("are kept with their account by page, a viewer's too, cleaned of what is not a dashboard", async () => {
    const { server, inject } = await start_app();
    await inject("POST", "/api/users", { name: "vera", role: "viewer", access: null, password: "a long viewer password" });
    const login = await server.inject({ method: "POST", url: "/api/login", payload: { name: "vera", password: "a long viewer password" } });
    const headers = { cookie: String(login.headers["set-cookie"]).split(";")[0] };
    const dashboard = { id: "main", name: "Main", cards: [{ id: "map", kind: "ready", name: "map" }], places: [{ id: "map", x: 0, y: 0, w: 12, h: 10 }] };
    const address = "/api/account/prefs/dashboards";

    expect((await server.inject({ method: "GET", url: address, headers })).json().value).toBeNull();
    const saved = await server.inject({ method: "PUT", url: address, headers, payload: { value: { overview: [dashboard, "nonsense"] } } });
    expect(saved.statusCode).toBe(200);
    expect((await server.inject({ method: "GET", url: address, headers })).json().value).toEqual({ overview: [dashboard] });
    expect((await inject("GET", address)).json().value).toBeNull();
    expect((await server.inject({ method: "PUT", url: "/api/account/prefs/theme", headers, payload: { value: "dark" } })).statusCode).toBe(404);
  });
});
