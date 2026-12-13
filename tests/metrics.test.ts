import { afterEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";

import type { Watched } from "@x-tech-laboratories/x-app/server/poller";
import { render_metrics } from "@x-tech-laboratories/x-app/server/prometheus";

import { metric_families, readiness } from "../src/server/metrics.ts";
import { Poller } from "../src/server/poller.ts";
import { rolled_back_error, rollback_failed_error, Store } from "../src/server/store.ts";
import { make_deployment } from "./fake_agent.ts";
import { build_app, hash_password } from "./helpers/nix_app.ts";

// ── Setup ────────────────────────────────────────────────────────────────────

const password = "correct horse battery staple";

let app: FastifyInstance | null = null;

afterEach(async () => {
  vi.useRealTimers();
  await app?.close();
  app = null;
});

// A watched thing whose cycle does nothing, or throws.
function watched(id: string, interval = 60, fails = false): Watched {
  return {
    id, settings: { interval, job_poll: 5 }, busy: () => false,
    cycle: async () => {
      if (fails) throw new Error("no");
    },
  };
}

function finished_job(store: Store, owner: string, kind: "switch" | "rollback" | "build", state: "succeeded" | "failed", seconds: number, error: string | null = null): void {
  const id = store.create_job({ deployment_id: owner, kind, command: kind, agent: "host", run_id: null, trigger: "manual", started_epoch: 1000 });
  store.finish_job(id, state, state === "succeeded" ? 0 : 1, error, 1000 + seconds);
}

// ── Metrics ──────────────────────────────────────────────────────────────────

describe("metric_families", () => {
  it("counts jobs by kind and outcome with their total seconds, the running ones apart, and rollbacks by how", () => {
    const harness = make_deployment();
    const { store } = harness;
    finished_job(store, "host-deploy", "build", "succeeded", 30);
    finished_job(store, "host-deploy", "build", "succeeded", 50);
    finished_job(store, "host-deploy", "switch", "failed", 12, `${rolled_back_error} the health check failed`);
    finished_job(store, "host-deploy", "switch", "failed", 9, `${rollback_failed_error} no previous system`);
    finished_job(store, "host-deploy", "rollback", "succeeded", 4);
    store.create_job({ deployment_id: "host-deploy", kind: "build", command: "build", agent: "host", run_id: null, trigger: "manual", started_epoch: 1000 });
    store.create_fleet_run("running", {});

    const text = render_metrics(metric_families({ store, poller: new Poller([harness.deployment], null) }));

    expect(text).toContain('x_nix_job_duration_seconds_sum{kind="build",outcome="succeeded"} 80');
    expect(text).toContain('x_nix_job_duration_seconds_count{kind="build",outcome="succeeded"} 2');
    expect(text).toContain('x_nix_jobs_running{kind="build"} 1');
    expect(text).toContain('x_nix_rollbacks{deployment="host-deploy",how="automatic",outcome="succeeded"} 1');
    expect(text).toContain('x_nix_rollbacks{deployment="host-deploy",how="automatic",outcome="failed"} 1');
    expect(text).toContain('x_nix_rollbacks{deployment="host-deploy",how="manual",outcome="succeeded"} 1');
    expect(text).toContain('x_nix_fleet_runs{state="running"} 1');
    expect(text).toContain('x_nix_fleet_runs{state="stopped"} 0');
    expect(text).toContain("x_nix_fleet_frozen 0");
    expect(text).toContain("# TYPE x_nix_job_duration_seconds summary");
  });

  it("marks each deployment's one drift state, and lists no agents without a hub", () => {
    const harness = make_deployment();

    const text = render_metrics(metric_families({ store: harness.store, poller: new Poller([harness.deployment], null) }));

    expect(text).toContain('x_nix_deployment_drift{deployment="host-deploy",host="host",state="unknown"} 1');
    expect(text).toContain('x_nix_deployment_drift{deployment="host-deploy",host="host",state="drifted"} 0');
    expect(text).not.toContain("x_nix_agents{");
  });

  it("gives each owner the time its last cycle ended well, and none to one whose cycles throw", async () => {
    vi.useFakeTimers({ now: 5_000_000, toFake: ["Date"] });
    const store = new Store(":memory:");
    const good = watched("good");
    const bad = watched("bad", 60, true);
    const poller = new Poller([], null, [], [good, bad]);

    await poller.refresh(good);
    await poller.refresh(bad);
    const text = render_metrics(metric_families({ store, poller }));

    expect(text).toContain('x_nix_last_successful_poll_timestamp_seconds{owner="good",kind="other"} 5000');
    expect(text).not.toContain('owner="bad"');
    expect(text).toContain("x_nix_poller_last_tick_timestamp_seconds 5000");
    store.close();
  });
});

// ── Readiness ────────────────────────────────────────────────────────────────

describe("readiness", () => {
  it("is ready while the poller began a cycle within three of its shortest intervals and five minutes", async () => {
    vi.useFakeTimers({ now: 1_000_000, toFake: ["Date"] });
    const store = new Store(":memory:");
    const item = watched("item", 60);
    const poller = new Poller([], null, [], [item]);

    expect(readiness({ store, poller }, 1000)).toMatchObject({ ready: false, problems: ["The poller has not begun a cycle yet"] });
    await poller.refresh(item);
    expect(readiness({ store, poller }, 1000 + 480)).toMatchObject({ ready: true, problems: [], last_tick_epoch: 1000 });
    expect(readiness({ store, poller }, 1000 + 481).ready).toBe(false);
    store.close();
  });

  it("is not ready once the store cannot be read", () => {
    const store = new Store(":memory:");
    store.close();

    const answer = readiness({ store, poller: new Poller([], null) }, 0);

    expect(answer.ready).toBe(false);
    expect(answer.problems[0]).toMatch(/^The store cannot be read/);
  });
});

// ── Routes ───────────────────────────────────────────────────────────────────

describe("/api/metrics and /api/ready", () => {
  async function start() {
    const harness = make_deployment();
    app = await build_app({ serve_web: false, logger: false, accounts: new Map([["admin", hash_password(password)]]), store: harness.store, poller: new Poller([harness.deployment], null) });
    const login = await app.inject({ method: "POST", url: "/api/login", payload: { name: "admin", password } });
    const cookie = String(login.headers["set-cookie"]).split(";")[0];
    const made = await app.inject({ method: "POST", url: "/api/account/tokens", headers: { cookie }, payload: { name: "prometheus", read_only: true } });
    return { server: app, reader: `Bearer ${made.json<{ token: string }>().token}` };
  }

  it("serves the metrics in Prometheus' format to a read-only token, and to no one signed out", async () => {
    const { server, reader } = await start();

    const refused = await server.inject({ method: "GET", url: "/api/metrics" });
    const answer = await server.inject({ method: "GET", url: "/api/metrics", headers: { authorization: reader } });

    expect(refused.statusCode).toBe(401);
    expect(answer.statusCode).toBe(200);
    expect(answer.headers["content-type"]).toContain("text/plain; version=0.0.4");
    expect(answer.body).toContain("# TYPE x_nix_deployment_drift gauge");
  });

  it("answers the readiness check without signing in, 503 while the poller has not cycled", async () => {
    const { server } = await start();

    const answer = await server.inject({ method: "GET", url: "/api/ready" });

    expect(answer.statusCode).toBe(503);
    expect(answer.json()).toMatchObject({ ready: false, problems: ["The poller has not begun a cycle yet"] });
  });
});
