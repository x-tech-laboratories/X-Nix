import { afterEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";

import { Cache } from "../src/server/cache.ts";
import { cache_settings, flake_settings } from "../src/server/config.ts";
import { Flake } from "../src/server/flake.ts";
import { Poller } from "../src/server/poller.ts";
import { flake_rollouts, revision_rollout } from "../src/server/rollouts.ts";
import { Store } from "../src/server/store.ts";
import type { FlakeRevisionView, FlakeRollout } from "../src/shared/api_types.ts";
import { clock, make_deployment, target_closure } from "./fake_agent.ts";
import { build_app, hash_password } from "./helpers/nix_app.ts";

let app: FastifyInstance | null = null;

afterEach(async () => {
  await app?.close();
  app = null;
});

const commit_a = "a".repeat(40);
const commit_b = "b".repeat(40);
const out_a = "/nix/store/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-nixos-system-a";
const out_b = "/nix/store/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb-nixos-system-b";

function record_revision(store: Store, flake_id: string, commit: string, position: number, seen_by_job_id: number | null = null) {
  const rev = store.upsert_revision({
    flake_id, commit, nar_hash: null, last_modified_epoch: null, committed_epoch: clock.now - 10, parent_commit: null, seen_by: "push", seen_by_job_id,
  }, clock.now);
  store.place_revision(rev.id, position);
  return rev;
}

describe("revision_rollout", () => {
  it("marks downstream stages skipped when no deployments follow the flake, and marks abandoned revisions blocked", () => {
    const store = new Store(":memory:");
    const rev = record_revision(store, "infra", commit_a, 1);
    store.abandon_revisions_after("infra", 0);
    const abandoned = store.revision(rev.id)!;

    const rollout = revision_rollout(abandoned, [], store);
    expect(rollout.recorded.state).toBe("blocked");
    expect(rollout.recorded.href_kind).toBe("flake");
    expect(rollout.recorded.href_id).toBe("infra");
    expect(rollout.evaluated.state).toBe("skipped");
    expect(rollout.built.state).toBe("skipped");
    expect(rollout.cached.state).toBe("skipped");
    expect(rollout.switched.state).toBe("skipped");
  });

  it("tracks running, failed, held, and completed stages with direct click-through targets", () => {
    const store = new Store(":memory:");
    const flakes = new Map([["infra", flake_settings({ id: "infra", url: "github:owner/infra" })]]);
    const alpha = make_deployment(
      { id: "alpha", host: "alpha", flake: "infra", configuration: "alpha", cache_url: "https://cache.example", direct_on: "host", auto_switch: true },
      { store, flakes },
    );
    const cache = new Cache(
      cache_settings({ id: "main", name: "Main", flake: "infra", configurations: ["alpha", "beta"], cache_url: "https://cache.example" }),
      { agents: alpha.agents, store, now: () => clock.now },
    );
    alpha.deployment.caches.push(cache);
    const beta = make_deployment(
      { id: "beta", host: "beta", flake: "infra", configuration: "beta", cache_url: "https://cache.example", direct_on: "host", auto_switch: true },
      { store, flakes, caches: [cache] },
    );

    const seen_job = store.create_job({ deployment_id: "infra", kind: "update", command: "{}", agent: null, run_id: null, trigger: "schedule", started_epoch: clock.now });
    const rev = record_revision(store, "infra", commit_a, 1, seen_job);

    // Stage 1: evaluation running on alpha, failed on beta
    const eval_alpha = store.create_job({ deployment_id: "alpha", kind: "eval", command: "{}", agent: null, run_id: null, trigger: "revision", started_epoch: clock.now, revision_id: rev.id });
    const eval_beta = store.create_job({ deployment_id: "beta", kind: "eval", command: "{}", agent: null, run_id: null, trigger: "revision", started_epoch: clock.now, revision_id: rev.id });
    store.start_revision_evaluation({ revision_id: rev.id, deployment_id: "alpha", operation_hash: "h1" }, eval_alpha, clock.now);
    store.finish_revision_evaluation({ revision_id: rev.id, deployment_id: "beta", operation_hash: "h1" }, {
      state: "failed", job_id: eval_beta, error: "attribute missing", counted: true, started_epoch: clock.now, finished_epoch: clock.now,
    });

    const evaluating = revision_rollout(rev, [alpha.deployment, beta.deployment], store);
    expect(evaluating.recorded).toMatchObject({ state: "done", job_id: seen_job, href_kind: "job", href_id: String(seen_job) });
    expect(evaluating.evaluated).toMatchObject({ done: 0, total: 2, running: 1, failed: 1, state: "running", job_id: eval_alpha, href_kind: "job", href_id: String(eval_alpha) });
    expect(evaluating.built.state).toBe("waiting");
    expect(evaluating.cached).toMatchObject({ done: 0, total: 2, state: "waiting", href_kind: "cache", href_id: "main" });
    expect(evaluating.switched.state).toBe("waiting");

    // Stage 2: both evaluations succeed; alpha build running, beta build failed
    store.finish_revision_evaluation({ revision_id: rev.id, deployment_id: "alpha", operation_hash: "h1" }, {
      state: "succeeded", drv_path: "/nix/store/a.drv", out_path: out_a, job_id: eval_alpha, counted: false, started_epoch: clock.now, finished_epoch: clock.now,
    });
    store.finish_revision_evaluation({ revision_id: rev.id, deployment_id: "beta", operation_hash: "h1" }, {
      state: "succeeded", drv_path: "/nix/store/b.drv", out_path: out_b, job_id: eval_beta, counted: false, started_epoch: clock.now, finished_epoch: clock.now,
    });
    const build_alpha = store.create_job({ deployment_id: "alpha", kind: "build", command: "{}", agent: "alpha", run_id: null, trigger: "revision", started_epoch: clock.now, revision_id: rev.id });
    const build_beta = store.create_job({ deployment_id: "beta", kind: "build", command: "{}", agent: "beta", run_id: null, trigger: "revision", started_epoch: clock.now, revision_id: rev.id });
    store.start_system_build(out_a, "alpha", "/nix/store/a.drv", build_alpha, clock.now);
    store.finish_system_build(out_b, "beta", { state: "failed", job_id: build_beta, error: "build failed", started_epoch: clock.now, finished_epoch: clock.now });

    const building = revision_rollout(rev, [alpha.deployment, beta.deployment], store);
    expect(building.evaluated).toMatchObject({ done: 2, total: 2, state: "done" });
    expect(building.built).toMatchObject({ done: 0, total: 2, running: 1, failed: 1, state: "running", job_id: build_alpha, href_kind: "job", href_id: String(build_alpha) });

    // Stage 3: both built; alpha cached (present), beta cache push running; alpha switched (confirmed), beta held (waiting)
    store.finish_system_build(out_a, "alpha", { state: "succeeded", job_id: build_alpha, started_epoch: clock.now, finished_epoch: clock.now });
    store.finish_system_build(out_b, "beta", { state: "succeeded", job_id: build_beta, started_epoch: clock.now, finished_epoch: clock.now });
    const push_beta = store.create_job({ deployment_id: "main", kind: "push", command: "{}", agent: "beta", run_id: null, trigger: "revision", started_epoch: clock.now, revision_id: rev.id });
    store.set_cache_entry("main", out_a, "present", null, clock.now);
    store.set_cache_entry("main", out_b, "pushing", push_beta, clock.now);
    const switch_alpha = store.create_job({ deployment_id: "alpha", kind: "switch", command: "{}", agent: "alpha", run_id: null, trigger: "automatic", started_epoch: clock.now, revision_id: rev.id });
    store.add_host_deployment({
      deployment_id: "alpha", revision_id: rev.id, out_path: out_a, kind: "switch", trigger: "automatic", state: "confirmed",
      job_id: switch_alpha, reason: null, started_epoch: clock.now, available_epoch: clock.now, activated_epoch: clock.now, finished_epoch: clock.now,
    });
    store.add_host_deployment({
      deployment_id: "beta", revision_id: rev.id, out_path: out_b, kind: "switch", trigger: "automatic", state: "waiting",
      job_id: null, reason: "Waiting for maintenance window", started_epoch: clock.now, available_epoch: clock.now, activated_epoch: null, finished_epoch: null,
    });

    const rolling = revision_rollout(rev, [alpha.deployment, beta.deployment], store);
    expect(rolling.built).toMatchObject({ done: 2, total: 2, state: "done" });
    expect(rolling.cached).toMatchObject({ done: 1, total: 2, running: 1, state: "running", job_id: push_beta, href_kind: "job", href_id: String(push_beta) });
    expect(rolling.switched).toMatchObject({ done: 1, total: 2, held: 1, state: "blocked", href_kind: "host", href_id: "beta" });
    expect(rolling.switched.note).toContain("Waiting for maintenance window");

    // Stage 4: beta cache failed, beta switch failed -> failed states with job click-through
    store.set_cache_entry("main", out_b, "failed", push_beta, clock.now, "403 forbidden");
    const switch_beta = store.create_job({ deployment_id: "beta", kind: "switch", command: "{}", agent: "beta", run_id: null, trigger: "automatic", started_epoch: clock.now, revision_id: rev.id });
    store.add_host_deployment({
      deployment_id: "beta", revision_id: rev.id, out_path: out_b, kind: "switch", trigger: "automatic", state: "failed",
      job_id: switch_beta, reason: "switch failed", started_epoch: clock.now, available_epoch: clock.now, activated_epoch: null, finished_epoch: clock.now,
    });

    const failed = revision_rollout(rev, [alpha.deployment, beta.deployment], store);
    expect(failed.cached).toMatchObject({ state: "failed", failed: 1, job_id: push_beta });
    expect(failed.cached.note).toContain("403 forbidden");
    expect(failed.switched).toMatchObject({ state: "failed", failed: 1, job_id: switch_beta });
    expect(failed.switched.note).toContain("switch failed");

    // Stage 5: beta cache present and beta switching -> running, then confirmed -> all done
    store.set_cache_entry("main", out_b, "present", push_beta, clock.now);
    const switch_beta_2 = store.create_job({ deployment_id: "beta", kind: "switch", command: "{}", agent: "beta", run_id: null, trigger: "automatic", started_epoch: clock.now, revision_id: rev.id });
    const switching_id = store.add_host_deployment({
      deployment_id: "beta", revision_id: rev.id, out_path: out_b, kind: "switch", trigger: "automatic", state: "switching",
      job_id: switch_beta_2, reason: null, started_epoch: clock.now, available_epoch: clock.now, activated_epoch: null, finished_epoch: null,
    });
    expect(revision_rollout(rev, [alpha.deployment, beta.deployment], store).switched).toMatchObject({
      done: 1, total: 2, running: 1, state: "running", job_id: switch_beta_2,
    });

    store.update_host_deployment(switching_id, { state: "confirmed", finished_epoch: clock.now });
    const complete = revision_rollout(rev, [alpha.deployment, beta.deployment], store);
    expect(complete.recorded.state).toBe("done");
    expect(complete.evaluated.state).toBe("done");
    expect(complete.built.state).toBe("done");
    expect(complete.cached.state).toBe("done");
    expect(complete.switched).toMatchObject({ done: 2, total: 2, state: "done" });
  });
});

describe("/api/rollouts and /api/flakes/:id/revisions", () => {
  it("returns latest flake rollouts on /api/rollouts and attaches rollout to each flake revision", async () => {
    const store = new Store(":memory:");
    const flakes_map = new Map([["infra", flake_settings({ id: "infra", name: "Infra", url: "github:owner/infra" })]]);
    const harness = make_deployment({ id: "alpha", host: "alpha", flake: "infra", configuration: "alpha" }, { store, flakes: flakes_map });
    const flake = new Flake(flakes_map.get("infra")!, { agents: harness.agents, store, now: () => clock.now });
    const poller = new Poller([harness.deployment], null, [], [], [flake], []);

    // Before any revision is recorded, /api/rollouts is empty
    expect(flake_rollouts(poller, store)).toEqual([]);

    const rev = record_revision(store, "infra", commit_b, 1);
    store.finish_revision_evaluation({ revision_id: rev.id, deployment_id: "alpha", operation_hash: "h1" }, {
      state: "succeeded", drv_path: null, out_path: target_closure, job_id: null, counted: false, started_epoch: clock.now, finished_epoch: clock.now,
    });

    const password = "correct horse battery staple";
    app = await build_app({
      serve_web: false, logger: false, server_name: "workstation",
      accounts: new Map([["admin", hash_password(password)]]), store, poller,
    });
    const login = await app.inject({ method: "POST", url: "/api/login", payload: { name: "admin", password } });
    const cookie = String(login.headers["set-cookie"]).split(";")[0];

    const rollouts_res = await app.inject({ method: "GET", url: "/api/rollouts", headers: { cookie } });
    expect(rollouts_res.statusCode).toBe(200);
    const rollouts = rollouts_res.json<FlakeRollout[]>();
    expect(rollouts).toHaveLength(1);
    expect(rollouts[0]).toMatchObject({
      flake_id: "infra",
      flake_name: "Infra",
      revision: { id: rev.id, commit: commit_b },
      rollout: {
        recorded: { state: "done" },
        evaluated: { done: 1, total: 1, state: "done" },
        cached: { state: "skipped" },
      },
    });

    const revisions_res = await app.inject({ method: "GET", url: "/api/flakes/infra/revisions", headers: { cookie } });
    expect(revisions_res.statusCode).toBe(200);
    const revisions = revisions_res.json<FlakeRevisionView[]>();
    expect(revisions).toHaveLength(1);
    expect(revisions[0]?.rollout?.evaluated).toMatchObject({ done: 1, total: 1, state: "done" });
  });
});
