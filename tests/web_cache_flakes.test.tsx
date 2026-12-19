import { afterEach, describe, expect, it, vi } from "vitest";

import type { CacheReading, TargetRow } from "../src/web/api.ts";
import { CacheView, CachesView } from "../src/web/views/cache.tsx";
import { FlakesView, FlakeView } from "../src/web/views/flakes.tsx";
import { cache, flake, job, now, revision } from "./helpers/web_fixtures.ts";
import { buttons_of, render_loaded, serve, text_of } from "./helpers/web_render.ts";

vi.mock("@x-tech-laboratories/x-app/web/react/states", async (original) => ({
  ...(await original<typeof import("@x-tech-laboratories/x-app/web/react/states")>()),
  use_resource: (await import("./helpers/web_render.ts")).fake_use_resource,
}));

afterEach(() => void vi.unstubAllGlobals());

const row = (name: string, values: Partial<TargetRow> = {}): TargetRow => ({
  name, target: `/nix/store/x-${name}`, built: true, local: true, own: null, missing_count: 0, missing: [], pushed_ok: true, pushed: "All 12", status: "online",
  summary: "Built and pushed", eval_error: null, ...values,
});

const checked = (rows: TargetRow[], values: Partial<CacheReading> = {}): CacheReading => ({
  status: "warning", checked_epoch: now - 60, messages: [{ level: "warning", text: "One target is not pushed" }], revision: "0123456789abcdef", rows, ...values,
});

const target = (name: string, refusals: { build: string | null; push: string | null } = { build: null, push: null }) => ({
  name, installable: `.#nixosConfigurations.${name}.config.system.build.toplevel`, build_link: `/var/lib/x-nix/roots/${name}`, kept_only_in_cache: true, refusals,
});

// ── Caches ───────────────────────────────────────────────────────────────────

describe("the Cache list", () => {
  it("draws each cache as a card with what is built and pushed, its server and its running job", async () => {
    serve({ "/api/caches": [
      cache("main", {
        host: "odin", reading: checked([row("orbit"), row("tide", { pushed_ok: false, built: true })]),
        server: { status: "online", checked_epoch: now, messages: [], info: null, healthy: true, size_bytes: null, metrics: [] },
        running_job: job(5, { kind: "push", state: "running", progress: "copying 3 paths" }),
      }),
      cache("spare"),
    ] });
    const html = await render_loaded(<CachesView />);
    const text = text_of(html);
    expect(text).toContain("Main Warning odin");
    expect(text).toContain("Built 2 / 2");
    expect(text).toContain("Pushed 1 / 2");
    expect(text).toContain("Server Healthy");
    expect(text).toContain("Running push: copying 3 paths");
    expect(text).toContain("Spare Not checked this server");
    expect(html).toContain("href=\"#/cache/main\"");
    expect(html).toContain("tone-edge-warn");
  });

  it("says when there are no caches", async () => {
    serve({ "/api/caches": [] });
    expect(text_of(await render_loaded(<CachesView />))).toContain("No caches yet.");
  });
});

describe("one cache", () => {
  it("shows its tiles, targets with their buttons, server, last Build all and missing paths", async () => {
    const calls = serve({
      "/api/caches/main": cache("main", {
        hosts: ["odin", "orbit"], build_at: "02:00", deployments: [{ id: "orbit", name: "Orbit" }, { id: "tide", name: "Tide" }],
        targets: [target("orbit"), target("tide", { build: "A build is running", push: "Nothing built to push" })],
        reading: checked([
          row("orbit"),
          row("tide", { pushed_ok: false, built: false, missing_count: 2, missing: ["/nix/store/m1", "/nix/store/m2"], status: "warning", summary: "Not built" }),
          row("gone", { built: null, pushed_ok: false, target: null }),
        ], { build_all: { job_id: 50, finished_epoch: now - 600, results: [
          { name: "orbit", result: "ok", seconds: 90, job_id: 52 }, { name: "tide", result: "eval_failed", seconds: null }, { name: "x", result: "odd", seconds: 1 },
          { name: "y", result: "present", seconds: null, job_id: null },
        ] } }),
        server_urls: { info: "https://cache.example/main/nix-cache-info", health: "https://cache.example/_health", metrics: "https://cache.example/metrics" },
        server: {
          status: "online", checked_epoch: now, messages: [], info: { StoreDir: "/nix/store", Priority: "41" }, healthy: false, size_bytes: 5 * 2 ** 30,
          metrics: [{ name: "attic_storage_bytes", value: 5 * 2 ** 30 }, { name: "attic_requests_total", value: 12345 }],
        },
      }),
      "/api/jobs": [job(51, { kind: "build-all", deployment_id: "main" }), job(52, { kind: "build-target", deployment_id: "main", parent_job_id: 51, target: "orbit" })],
      "/api/caches/main/events": [{ id: 1, deployment_id: "main", epoch: now, level: "info", message: "Checked 3 targets" }],
      "/api/samples": [{ owner_id: "main", metric: "cache_size_bytes", epoch: now - 86400, value: 4 * 2 ** 30 }],
    });
    const html = await render_loaded(<CacheView id="main" />);
    const text = text_of(html);
    expect(text).toContain("Built 1 / 3");
    expect(text).toContain("Pushed 1 / 3");
    expect(text).toContain("Missing paths 2");
    expect(text).toContain("Revision 01234567");
    expect(text).toContain("Server Answering");
    expect(text).toContain("Cache size 5 GiB");
    expect(text).toContain("One target is not pushed");
    expect(text).toContain("Cache size, last 30 days");
    expect(text).toContain("1 of 3");
    expect(text).toContain("Builds on odin, then orbit");
    expect(text).toContain("Daily Build all at 02:00");
    expect(text).toContain("Checked every 30 minutes");
    expect(text).toContain("rooted at /var/lib/x-nix/roots/orbit, dropped once pushed");
    expect(text).toContain("StoreDir /nix/store");
    expect(text).toContain("not healthy");
    expect(text).toContain("attic_requests_total 12,345");
    expect(text).toContain("Last build all job #50");
    expect(text).toContain("build-target #52 orbit");
    expect(text).toContain("orbit Built 90s job #52");
    expect(html).toContain('href="#/jobs/52"');
    expect(text).toContain("tide Evaluation failed — —");
    expect(text).toContain("y Already in the cache — —");
    expect(text).toContain("x Odd");
    expect(text).toContain("Paths not in the cache");
    expect(text).toContain("/nix/store/m2");
    expect(text).toContain("Checked 3 targets");
    expect(html).toContain("href=\"#/builds?owner=main\"");
    expect(html).toContain("href=\"#/deployments/tide\"");
    expect(html).toContain("title=\"A build is running\"");
    expect(html).toContain("title=\"Nothing built to push\"");
    expect(buttons_of(html)).toMatchObject({ "Check now": false, "Build all": false });
    expect(calls.map((call) => call.url)).toContain("/api/jobs?deployment=main&evaluations=1&limit=10");
  });

  it("lists the store paths the cache holds or lacks, with the revisions that name them", async () => {
    const entry = (out_path: string, values: Record<string, unknown>) => ({ cache_id: "main", out_path, state: "present", job_id: null, error: null, attempts: 0, checked_epoch: now - 120, name: null, revisions: [], ...values });
    const calls = serve({
      "/api/caches/main": cache("main"), "/api/jobs": [], "/api/caches/main/events": [], "/api/samples": [],
      "/api/caches/main/entries": [
        entry("/nix/store/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb-nixos-system-orbit", { name: "orbit", job_id: 61, revisions: [
          { id: 7, commit: "b".repeat(40), deployment_id: "orbit" }, { id: 7, commit: "b".repeat(40), deployment_id: "tide" }, { id: 6, commit: "a".repeat(40), deployment_id: "orbit" },
        ] }),
        entry("/nix/store/cccccccccccccccccccccccccccccccc-nixos-system-tide", { state: "failed", attempts: 2, error: "upload refused" }),
      ],
    });
    const html = await render_loaded(<CacheView id="main" />);
    const text = text_of(html);
    expect(text).toContain("bbbbbbbb…-nixos-system-orbit orbit bbbbbbbb , aaaaaaaa present");
    expect(text).toContain("cccccccc…-nixos-system-tide — failed 2 failed pushes");
    expect(html).toContain("title=\"upload refused\"");
    expect(html).toContain("href=\"#/jobs?revision=7\"");
    expect(html).toContain("href=\"#/jobs/61\"");
    expect(calls.map((call) => call.url)).toContain("/api/caches/main/entries?limit=50");

    serve({ "/api/caches/main": cache("main"), "/api/jobs": [], "/api/caches/main/events": [], "/api/samples": [], "/api/caches/main/entries": [] });
    expect(text_of(await render_loaded(<CacheView id="main" />))).toContain("No store path checked yet.");
  });

  it("disables Check now while a job runs and Build all when refused, and says what is not checked yet", async () => {
    serve({
      "/api/caches/main": cache("main", { running_job: job(5, { state: "running" }), build_all_refusal: "A Build all is running", can_push: false }),
      "/api/jobs": [], "/api/caches/main/events": [], "/api/samples": [],
    });
    const html = await render_loaded(<CacheView id="main" />);
    const text = text_of(html);
    expect(buttons_of(html)).toMatchObject({ "Check now": true, "Build all": true });
    expect(text).toContain("Not checked yet.");
    expect(text).toContain("no deployment names it");
    expect(text).toContain("Daily Build all off");
    expect(text).toContain("No jobs yet.");
    expect(text).toContain("No events yet.");
  });

  it("calls an unreachable or unhealthy server so", async () => {
    const server = { status: "unavailable" as const, checked_epoch: now, messages: [], info: null, healthy: null, size_bytes: null, metrics: [] };
    serve({ "/api/caches/main": cache("main", { server }), "/api/jobs": [], "/api/caches/main/events": [], "/api/samples": [] });
    expect(text_of(await render_loaded(<CacheView id="main" />))).toContain("Server Unreachable");
    serve({ "/api/caches/main": cache("main", { server: { ...server, healthy: false } }), "/api/jobs": [], "/api/caches/main/events": [], "/api/samples": [] });
    expect(text_of(await render_loaded(<CacheView id="main" />))).toContain("Server Unhealthy");
  });

  it("shows the server's storage and last collection, with Collect now", async () => {
    const gc = { unit: "attic-gc.service", running: false, result: "exit-code", started_epoch: now - 3600, finished_epoch: now - 3000, exit_status: 1 };
    const storage = { retention: "30 days", used_bytes: 28e9, size_bytes: 44e9, gc, error: "The filesystem of /srv cannot be read" };
    const server = {
      status: "warning" as const, checked_epoch: now, messages: [{ level: "warning" as const, text: "Garbage collection last failed: exit-code" }], info: null, healthy: null,
      size_bytes: 28e9, metrics: [], storage,
    };
    serve({ "/api/caches/main": cache("main", { server, gc_unit: "attic-gc.service" }), "/api/jobs": [], "/api/caches/main/events": [], "/api/samples": [] });
    let html = await render_loaded(<CacheView id="main" />);
    let text = text_of(html);
    expect(text).toContain("Server Collection failed");
    expect(text).toContain("Size 26 GiB of 40.9 GiB (64%)");
    expect(text).toContain("Retention 30 days");
    expect(text).toContain("failed: exit-code, status 1");
    expect(text).toContain("took 10m");
    expect(text).toContain("The filesystem of /srv cannot be read");
    expect(buttons_of(html)).toMatchObject({ "Collect now": false });

    const running = { ...storage, error: null, size_bytes: null, gc: { ...gc, running: true, finished_epoch: null } };
    serve({ "/api/caches/main": cache("main", { server: { ...server, storage: running }, gc_unit: "attic-gc.service", collect_refusal: "A job is already running for this cache" }), "/api/jobs": [], "/api/caches/main/events": [], "/api/samples": [] });
    html = await render_loaded(<CacheView id="main" />);
    text = text_of(html);
    expect(text).toContain("running, started");
    expect(buttons_of(html)).toMatchObject({ "Collect now": true });

    const never = { ...storage, error: null, used_bytes: null, gc: { ...gc, result: "success", started_epoch: null, finished_epoch: null } };
    serve({ "/api/caches/main": cache("main", { server: { ...server, status: "online", messages: [], storage: never } }), "/api/jobs": [], "/api/caches/main/events": [], "/api/samples": [] });
    html = await render_loaded(<CacheView id="main" />);
    expect(text_of(html)).toContain("never run");
    expect(buttons_of(html)["Collect now"]).toBeUndefined();
    const ok = { ...storage, error: null, gc: { ...gc, result: "success", exit_status: 0 } };
    serve({ "/api/caches/main": cache("main", { server: { ...server, status: "online", messages: [], storage: ok } }), "/api/jobs": [], "/api/caches/main/events": [], "/api/samples": [] });
    expect(text_of(await render_loaded(<CacheView id="main" />))).toContain("succeeded");
  });
});

// ── Flakes ───────────────────────────────────────────────────────────────────

describe("the Flakes list", () => {
  it("draws each flake as a card with its revision, last update and users", async () => {
    serve({ "/api/flakes": [
      flake("infra", {
        last_update: { job_id: 9, succeeded: false, finished_epoch: now - 3600, summary: "push refused" },
        deployments: [{ id: "orbit", name: "Orbit" }], caches: [{ id: "main", name: "Main" }],
        running_job: job(10, { kind: "update", state: "running", progress: null }),
      }),
      flake("spare", { reading: null }),
    ] });
    const text = text_of(await render_loaded(<FlakesView />));
    expect(text).toContain("Infra Online github:me/infra");
    expect(text).toContain("Revision fedcba98");
    expect(text).toMatch(/Updated Failed 60m ago/);
    expect(text).toContain("Used by 2");
    expect(text).toContain("Running update");
    expect(text).toContain("Spare Not checked");
  });

  it("says when there are no flakes", async () => {
    serve({ "/api/flakes": [] });
    expect(text_of(await render_loaded(<FlakesView />))).toContain("No flakes yet.");
  });
});

describe("one flake", () => {
  it("shows its tiles, details, users, inputs and their ages against the limit", async () => {
    const base = flake("infra");
    serve({
      "/api/flakes/infra": flake("infra", {
        pushes_to: "git@github.com:me/infra.git", max_input_age: 30 * 86400, update_at: "05:00",
        last_update: { job_id: 9, succeeded: true, finished_epoch: now - 3600, summary: "Pushed 1a2b3c" },
        deployments: [{ id: "orbit", name: "Orbit" }], caches: [{ id: "main", name: "Main" }],
        input_heads: [{ name: "nixpkgs", revision: "1234567890abcdef1234567890abcdef12345678", committed_epoch: now - 4 * 3600, seen_epoch: now - 3 * 3600, moved_epoch: now - 3 * 3600, locked: "abcdef0123456789", via: "graphql", moved: true, pace: "scheduled", due_epoch: now + 9 * 3600, held: null },
          { name: "local", revision: "9".repeat(40), committed_epoch: now - 3600, seen_epoch: now - 3600, moved_epoch: now - 3600, locked: null, via: "graphql", moved: true, pace: "at_once", due_epoch: null,
            held: { state: "running", reason: "cross.yml running on 999999999999", since_epoch: now - 3600, until_epoch: now + 5 * 3600 } }],
        head_watch: { state: "watching", detail: null, interval: 10, polled_epoch: now - 5, next_epoch: now + 5, branches: 3, refused: ["NixOS/nixpkgs"], rate_remaining: 4900 },
        reading: {
          ...base.reading!, inputs_last_modified_epoch: now - 60 * 86400, metadata_error: "lock unreadable",
          inputs: [
            { name: "nixpkgs", source: "github:NixOS/nixpkgs", follows: null, revision: "abcdef0123456789", last_modified_epoch: now - 60 * 86400 },
            { name: "home-manager", source: null, follows: "nixpkgs", revision: null, last_modified_epoch: now - 86400 },
            { name: "local", source: null, follows: null, revision: null, last_modified_epoch: null },
          ],
        },
      }),
      "/api/jobs": [job(9, { kind: "update", deployment_id: "infra" })],
      "/api/flakes/infra/events": [],
      "/api/flakes/infra/revisions": [
        revision(3, "c".repeat(40), { position: 12, committed_epoch: now - 2 * 3600, seen_by: "head_watch", job_count: 4, evaluations_succeeded: 2, evaluations_failed: 1, evaluations_running: 1 }),
        revision(2, "b".repeat(40), { position: 11, abandoned: true, seen_by: "update", seen_by_job_id: 9, job_count: 1 }),
        revision(1, "sha256-0123456789abcdefghij", { position: null, job_count: 0 }),
      ],
    });
    const html = await render_loaded(<FlakeView id="infra" />);
    const text = text_of(html);
    expect(text).toContain("Revision fedcba98");
    expect(html).toContain("tone-edge-warn");
    expect(html).toContain("title=\"Pushed 1a2b3c\"");
    expect(text).toContain("Daily update at 05:00");
    expect(text).toContain("pushes to git@github.com:me/infra.git");
    expect(text).toContain("Commit author X-Nix <x-nix@localhost>");
    expect(text).toContain("Input age limit 30d");
    expect(text).toContain("Last update changed Pushed 1a2b3c");
    expect(text).toContain("Read error lock unreadable");
    expect(text).toContain("Orbit Deployment");
    expect(text).toContain("Main Cache");
    expect(text).toContain("follows nixpkgs");
    expect(text).toContain("abcdef01");
    expect(text).toMatch(/moved 3h ago to 12345678 ; updates in 9h/);
    expect(text).toMatch(/moved 60m ago to 99999999 ; waiting for its cache: cross\.yml running on 999999999999, taken in 5h at the latest/);
    expect(text).toContain("Branch heads every 10s through the GitHub App");
    expect(text).toContain("NixOS/nixpkgs asked with git ls-remote");
    expect(text).toContain("Moved inputs updated at 05:00");
    expect(html).toContain("title=\"Older than the flake&#x27;s max_input_age\"");
    expect(text).toContain("No events yet.");
    expect(buttons_of(html)).toMatchObject({ "Read now": false, Update: false });
    expect(text).toContain("cccccccc 12 2h ago 10m ago the head watch 2 succeeded 1 failed 1 running 4 jobs");
    expect(text).toContain("bbbbbbbb Abandoned 11");
    expect(text).toContain("an update none 1 job");
    expect(text).toContain("sha256-01234567");
    expect(text).toContain("a read none");
    expect(html).toContain("href=\"#/jobs?revision=3\"");
    expect(html).toContain("href=\"#/jobs/9\"");
  });

  it("disables Update when refused and tells why, and says what nothing names it", async () => {
    serve({
      "/api/flakes/infra": flake("infra", { update_refusal: "The flake is a path, so it cannot be updated", running_job: job(3, { state: "running" }) }),
      "/api/jobs": [], "/api/flakes/infra/events": [{ id: 1, deployment_id: "infra", epoch: now, level: "info", message: "Read revision fedcba98" }],
      "/api/flakes/infra/revisions": [],
    });
    const html = await render_loaded(<FlakeView id="infra" />);
    const text = text_of(html);
    expect(buttons_of(html)).toMatchObject({ "Read now": true, Update: true });
    expect(text).toContain("Nothing names this flake.");
    expect(text).toContain("No updates yet.");
    expect(text).toContain("Not read yet.");
    expect(text).toContain("No revisions recorded yet.");
    expect(text).toContain("Read revision fedcba98");
    expect(text).toContain("Daily update off");
    expect(text).toContain("Moved inputs updated together every 1d");
    expect(text).toContain("Branch heads off: No GitHub App is connected");
  });
});
