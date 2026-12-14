import { afterEach, describe, expect, it, vi } from "vitest";

import type { ClosureTree } from "../src/web/api.ts";
import { data_sources } from "../src/web/dashboard_sources.ts";
import { nix_pages } from "../src/web/pages.tsx";
import { ClosureView } from "../src/web/views/closure.tsx";
import { OverviewView } from "../src/web/views/overview.tsx";
import { needs_attention, ready_cards, reasons } from "../src/web/views/overview_cards.tsx";
import { general_sections } from "../src/web/views/settings.tsx";
import { defined } from "./helpers/defined.ts";
import { cache, deployment, evaluation, flake, host, job, now, reading } from "./helpers/web_fixtures.ts";
import { render_loaded, serve, text_of } from "./helpers/web_render.ts";

vi.mock("@x-tech-laboratories/x-app/web/react/states", async (original) => ({
  ...(await original<typeof import("@x-tech-laboratories/x-app/web/react/states")>()),
  use_resource: (await import("./helpers/web_render.ts")).fake_use_resource,
}));

afterEach(() => void vi.unstubAllGlobals());

const health = { name: "X-Nix", version: "0.3.0", server_name: "odin", started_epoch: now - 3600 };

// ── Needs attention ──────────────────────────────────────────────────────────

describe("what needs attention", () => {
  it("names an offline agent, drift, a needed reboot and a troubled collection", () => {
    const offline = host("orbit", { agent: null, agent_gone_epoch: now - 86400, state: { last_collection: { epoch: now - 60, succeeded: false, deleted: null, freed_bytes: null, error: "x" } } });
    expect(reasons({ host: offline, deployment: deployment("orbit", { reading: reading({ up_to_date: false, reboot_required: true }) }) })).toEqual([
      ["Agent offline", "warn"], ["Drifting", "warn"], ["Reboot needed", "warn"],
    ]);
    const collected = host("orbit", { state: { last_collection: { epoch: now - 60, succeeded: false, deleted: null, freed_bytes: null, error: "x" } } });
    expect(reasons({ host: collected, deployment: deployment("orbit", { evaluation: evaluation({ eval_error: "boom" }) }) })).toEqual([
      ["Evaluation failed", "bad"], ["Garbage collection", "bad"],
    ]);
  });

  it("puts a host on the list for a reason or a troubled status, and leaves a healthy one off", () => {
    const healthy = host("orbit", { state: { last_collection: { epoch: now - 60, succeeded: true, deleted: 1, freed_bytes: 1, error: null } } });
    expect(needs_attention({ host: healthy, deployment: deployment("orbit") })).toBe(false);
    expect(needs_attention({ host: healthy, deployment: deployment("orbit", { reading: reading({ status: "warning" }) }) })).toBe(true);
    expect(needs_attention({ host: host("orbit", { gc: null }), deployment: null })).toBe(false);
  });
});

// ── Cards ────────────────────────────────────────────────────────────────────

const card = (name: string) => defined(ready_cards.find((each) => each.name === name)).render();

describe("the overview's cards", () => {
  it("lists the hosts that need attention, with why", async () => {
    serve({
      "/api/hosts": [host("orbit"), host("tide", { state: { last_collection: { epoch: now - 60, succeeded: true, deleted: 1, freed_bytes: 1, error: null } } })],
      "/api/deployments": [deployment("orbit", { reading: reading({ up_to_date: false }) }), deployment("tide")],
    });
    const html = await render_loaded(<>{card("attention")}</>);
    const text = text_of(html);
    expect(text).toContain("ORBIT");
    expect(text).toContain("Drifting");
    expect(text).toContain("Garbage collection");
    expect(text).not.toContain("TIDE");
  });

  it("says when no host needs attention, or there are no hosts", async () => {
    serve({ "/api/hosts": [host("tide", { gc: null })], "/api/deployments": [deployment("tide")] });
    expect(text_of(await render_loaded(<>{card("attention")}</>))).toContain("Nothing needs attention.");
    serve({ "/api/hosts": [], "/api/deployments": [] });
    expect(text_of(await render_loaded(<>{card("attention")}</>))).toContain("No hosts yet.");
  });

  it("lists the running jobs, and counts each owner's latest job by how it went", async () => {
    const calls = serve({ "/api/jobs": [
      job(5, { deployment_id: "orbit", state: "running", kind: "switch" }), job(4, { deployment_id: "orbit", state: "failed" }), job(3, { deployment_id: "tide", state: "failed" }),
    ] });
    const running = text_of(await render_loaded(<>{card("running")}</>));
    expect(running).toContain("switch #5");
    expect(running).not.toContain("#4");
    const latest = text_of(await render_loaded(<>{card("latest_jobs")}</>));
    expect(latest).toContain("Latest job of each");
    expect(latest).toContain("succeeded 0");
    expect(latest).toContain("failed 1");
    expect(latest).toContain("running 1");
    expect(calls.map((call) => call.url)).toEqual(["/api/jobs?limit=500", "/api/jobs?limit=500"]);
  });

  it("says when nothing runs", async () => {
    serve({ "/api/jobs": [job(1)] });
    expect(text_of(await render_loaded(<>{card("running")}</>))).toContain("Nothing is running.");
  });

  it("draws the jobs of the last week on a timeline by default", async () => {
    const calls = serve({ "/api/jobs": [job(1, { deployment_id: "orbit" })] });
    const text = text_of(await render_loaded(<>{card("timeline")}</>));
    expect(text).toContain("Last 7 days");
    expect(text).toContain("Jobs by owner");
    const since = Number(new URL(defined(calls[0]).url, "http://x").searchParams.get("since"));
    expect(Math.abs(since - (now - 7 * 86400))).toBeLessThan(5);
  });
});

describe("the overview and settings", () => {
  it("names the X-Nix and the server it runs on", async () => {
    serve({ "/api/health": health });
    expect(text_of(await render_loaded(<OverviewView />))).toContain("X-Nix 0.3.0 on odin, started 60m ago");
  });

  it("shows what the server runs, how AI clients reach it, the GitHub App and the button that clears the history", async () => {
    serve({ "/api/health": health, "/api/github/app": { connected: false, source: null, app: null, installations: [], public_read: null, error: null } });
    vi.stubGlobal("window", { innerHeight: 800, location: { origin: "https://nix.example" } });
    const sections = general_sections({ settings: {}, set_setting: async () => {} });
    expect(sections.map((section) => section.id)).toEqual(["about", "ai-clients", "github", "history"]);
    const text = text_of(await render_loaded(<>{sections.map((section) => <div key={section.id}>{section.content}</div>)}</>));
    expect(text).toContain("Version 0.3.0");
    expect(text).toContain("Server odin");
    expect(text).toContain("https://nix.example/api/mcp");
    expect(text).toContain("Make a token");
    expect(text).toContain("Clear history");
    expect(text).toContain("Make GitHub App");
  });

  it("shows a connected App, where it is installed and what its token read, or why it cannot be used", async () => {
    const app = { id: "1", name: "X-Nix fleet", slug: "x-nix-fleet", html_url: "https://github.com/apps/x-nix-fleet", owner: "someone", install_url: "https://github.com/apps/x-nix-fleet/installations/new" };
    serve({ "/api/github/app": {
      connected: true, source: "environment", app, installations: [{ id: 1, account: "someone", repository_selection: "all", html_url: "https://github.com" }],
      public_read: { works: false, detail: "Could not resolve", checked_epoch: now - 60 }, error: null,
    } });
    const [, , github] = general_sections({ settings: {}, set_setting: async () => {} });
    const text = text_of(await render_loaded(<>{github!.content}</>));
    expect(text).toContain("X-Nix fleet");
    expect(text).toContain("The server's environment (X_NIX_GITHUB_APP_ID)");
    expect(text).toContain("someone (all repositories)");
    expect(text).toContain("Refused, so they are read anonymously with git ls-remote: Could not resolve");
    expect(text).not.toContain("Disconnect");

    serve({ "/api/github/app": { connected: true, source: "page", app, installations: [], public_read: null, error: null } });
    const made = text_of(await render_loaded(<>{github!.content}</>));
    expect(made).toContain("Nowhere yet");
    expect(made).toContain("Not tried yet");
    expect(made).toContain("Disconnect");

    serve({ "/api/github/app": { connected: false, source: "environment", app: null, installations: [], public_read: null, error: "The key cannot be read" } });
    const broken = text_of(await render_loaded(<>{github!.content}</>));
    expect(broken).toContain("The key cannot be read");
    expect(broken).not.toContain("Make GitHub App");
  });
});

// ── Closure ──────────────────────────────────────────────────────────────────

const tree: ClosureTree = {
  root: "/nix/store/aaa-nixos-system-orbit",
  paths: [
    { path: "/nix/store/aaa-nixos-system-orbit", nar_size: 10_000, closure_size: 2_000_000, references: [1, 2] },
    { path: "/nix/store/bbb-firefox-134.0", nar_size: 1_500_000, closure_size: 1_800_000, references: [2] },
    { path: "/nix/store/ccc-glibc-2.40", nar_size: 300_000, closure_size: 300_000, references: [] },
  ],
};

describe("the closure browser", () => {
  it("finds the host's deployment and shows its closure's size, tree and largest paths", async () => {
    const calls = serve({ "/api/hosts/orbit": host("orbit", { deployments: [{ id: "orbit-dep", name: "Orbit" }] }), "/api/deployments/orbit-dep/closure": { tree } });
    const html = await render_loaded(<ClosureView host_name="orbit" generation={null} which="target" />);
    const text = text_of(html);
    expect(text).toContain("The flake's closure");
    expect(text).toContain("Paths 3");
    expect(text).toContain("Closure size 1.9 MiB");
    expect(text).toContain("firefox-134.0");
    expect(text).toContain("2 references");
    expect(text).toContain("Largest 3 paths by own size");
    expect(text).toContain("75.0%");
    expect(calls.map((call) => call.url)).toEqual(["/api/hosts/orbit", "/api/deployments/orbit-dep/closure?which=target"]);
  });

  it("asks for a generation's closure and adds its tab", async () => {
    const calls = serve({ "/api/hosts/orbit": host("orbit"), "/api/deployments/orbit/closure": { tree: { root: "/nix/store/x", paths: [] } } });
    const html = await render_loaded(<ClosureView host_name="orbit" generation="40" which="current" />);
    expect(text_of(html)).toContain("Generation 40");
    expect(text_of(html)).toContain("The closure has no paths.");
    expect(html).toContain("href=\"#/hosts/orbit/closure?generation=40\"");
    expect(defined(calls[1]).url).toBe("/api/deployments/orbit/closure?generation=40");
  });

  it("says when nothing is deployed to the host", async () => {
    serve({ "/api/hosts/orbit": host("orbit", { deployments: [] }) });
    expect(text_of(await render_loaded(<ClosureView host_name="orbit" generation={null} which="current" />))).toContain("Nothing is deployed to orbit");
  });
});

// ── Data sources and the page table ──────────────────────────────────────────

const source = (id: string) => defined(data_sources.find((each) => each.id === id));

describe("the dashboards' data", () => {
  it("loads hosts, deployments, flakes, caches and builds as rows", async () => {
    serve({
      "/api/hosts": [host("orbit")], "/api/deployments": [deployment("orbit")], "/api/flakes": [flake("infra")], "/api/caches": [cache("main")],
      "/api/builds": { builds: [{ id: 1, job_id: 2, owner_id: "main", target: "orbit", agent: null, store_path: null, succeeded: true, started_epoch: now - 10, finished_epoch: now, products: [] }], targets: [] },
    });
    for (const id of ["hosts", "deployments", "flakes", "caches", "builds"]) expect(await source(id).load({ since: null })).toHaveLength(1);
  });

  it("asks for jobs and samples since the card's period, or everything kept", async () => {
    const calls = serve({ "/api/jobs": [job(1)], "/api/samples": [{ owner_id: "host:orbit", metric: "store_paths", epoch: now, value: 5 }] });
    expect(await source("jobs").load({ since: 1_700_000_000_500 })).toHaveLength(1);
    await source("jobs").load({ since: null });
    expect(await source("store_history").load({ since: null })).toHaveLength(1);
    await source("cache_history").load({ since: 86_400_000 });
    expect(calls.map((call) => decodeURIComponent(call.url))).toEqual([
      "/api/jobs?since=1700000000&limit=5000",
      "/api/jobs?since=1&limit=5000",
      "/api/samples?metrics=store_used_percent,store_used_bytes,store_paths,collection_freed_bytes&since=1",
      "/api/samples?metrics=cache_size_bytes&since=86400",
    ]);
  });

  it("offers each flake, cache and host as a row under its page", async () => {
    serve({ "/api/flakes": [flake("infra")], "/api/caches": [cache("main")], "/api/hosts": [host("orbit")] });
    const page = (id: string) => defined(nix_pages.pages.find((each) => each.id === id));
    function Rows({ id }: { id: string }) {
      const rows = defined(page(id).use_items)() ?? [];
      return <ul>{rows.map((row) => <li key={row.id}>{`${row.id}=${row.label}`}</li>)}</ul>;
    }
    const text = text_of(await render_loaded(<><Rows id="flakes" /><Rows id="cache" /><Rows id="hosts" /></>));
    expect(text).toBe("infra=Infra main=Main orbit=ORBIT");
    expect(page("flakes").title!(["infra"])).toBe("Flake · infra");
    expect(page("cache").title!([])).toBeNull();
    expect(page("store").title!(["orbit"])).toBe("Store · orbit");
    expect(page("fleet").title!(["4"])).toBe("Fleet run 4");
    expect(page("deployments").title!(["orbit"])).toBe("orbit");
  });
});
