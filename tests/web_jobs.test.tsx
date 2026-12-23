import { afterEach, describe, expect, it, vi } from "vitest";

import type { BuildProgress, BuildRecord, FleetRun, JobWithOutput } from "../src/web/api.ts";
import type { PlannedPath } from "../src/shared/build_plan.ts";
import { BuildsView } from "../src/web/views/builds.tsx";
import { FleetRunView, RunsTable } from "../src/web/views/fleet.tsx";
import { job_loader, job_tree, JobsView, JobView } from "../src/web/views/jobs.tsx";
import { job, now } from "./helpers/web_fixtures.ts";
import { buttons_of, lend_window, render_loaded, serve, text_of } from "./helpers/web_render.ts";
import { renderToStaticMarkup } from "react-dom/server";

vi.mock("@x-tech-laboratories/x-app/web/react/states", async (original) => ({
  ...(await original<typeof import("@x-tech-laboratories/x-app/web/react/states")>()),
  use_resource: (await import("./helpers/web_render.ts")).fake_use_resource,
}));

afterEach(() => void vi.unstubAllGlobals());

const with_output = (id: number, output: string, values: Partial<JobWithOutput & { output_from: number }> = {}) =>
  ({ ...job(id), output, output_from: 0, output_length: output.length, output_cuts: 0, children: [], revision: null, ...values });

// ── List ─────────────────────────────────────────────────────────────────────

describe("the Jobs list", () => {
  it("lists only a revision's jobs, evaluations among them, with a way back to every job", async () => {
    const calls = serve({ "/api/jobs": [job(7, { kind: "eval", revision_id: 5 })] });
    const html = await render_loaded(<JobsView revision={5} />);
    expect(calls.map((call) => call.url)).toEqual(["/api/jobs?limit=200&parents=1&revision=5"]);
    expect(text_of(html)).toContain("The jobs of revision 5");
    expect(text_of(html)).toContain("Job ID For");
    expect(text_of(html)).toContain("eval 7 Deployment orbit");
    expect(text_of(html)).toContain("Show every job");
  });

  it("lists every job with its owner, evaluations and checks among them, with the jobs each descends from", async () => {
    const calls = serve({ "/api/jobs": [job(3, { kind: "switch", deployment_id: "tide", progress: "activating" })] });
    const html = await render_loaded(<JobsView />);
    expect(text_of(html)).toContain("switch 3 Deployment tide");
    expect(text_of(html)).not.toContain("evaluations and checks");
    expect(html).toContain("href=\"#/deployments/tide\"");
    expect(calls.map((call) => call.url)).toEqual(["/api/jobs?limit=200&parents=1&evaluations=1"]);
  });

  it("nests a job under a parent listed only for context, dimmed, where the parent's newest descendant would come", async () => {
    serve({ "/api/jobs": [
      job(40, { kind: "switch", deployment_id: "tide" }),
      job(39, { kind: "build", deployment_id: "tide", parent_job_id: 20 }),
      { ...job(20, { kind: "check", deployment_id: "fleet" }), context: true },
    ] });
    const html = await render_loaded(<JobsView />);
    const text = text_of(html);
    const order = ["switch 40", "check 20", "build 39"].map((name) => text.indexOf(name));
    expect(order.every((position) => position >= 0)).toBe(true);
    expect([...order].sort((first, second) => first - second)).toEqual(order);
    expect(text).not.toContain("from job");
    expect(html).toContain("Shown because a job below it descends from it");
  });

  it("names what each job is for: its owner's kind and name, then the target it acts on, each linking to its page", async () => {
    serve({ "/api/jobs": [
      job(21, { kind: "update", deployment_id: "infra", for: { kind: "flake", name: "Infra", target_deployment: null } }),
      job(22, { kind: "build-target", deployment_id: "main", target: "web-1", for: { kind: "cache", name: "Main", target_deployment: { id: "web-1", name: "Web 1" } } }),
      job(23, { kind: "push", deployment_id: "main", target: "kernel" }),
      job(24, { kind: "reboot", deployment_id: "host:tide" }),
      job(25, { kind: "install", deployment_id: "tide" }),
    ] });
    const html = await render_loaded(<JobsView />);
    const text = text_of(html);
    expect(text).toContain("update 21 Flake Infra");
    expect(text).toContain("build-target 22 Cache Main › web-1");
    expect(text).toContain("push 23 Cache main › kernel");
    expect(text).toContain("reboot 24 Host tide");
    expect(text).toContain("install 25 Provision tide");
    expect(html).toContain("href=\"#/flakes/infra\"");
    expect(html).toContain("href=\"#/cache/main\"");
    expect(html).toContain("href=\"#/deployments/web-1\"");
    expect(html).toContain("href=\"#/hosts/tide\"");
    expect(html).toContain("href=\"#/provision\"");
  });

  it("nests each job under the job that started it when the page shows both, and links to a parent it does not show", async () => {
    serve({ "/api/jobs": [
      job(14, { kind: "switch", deployment_id: "tide", parent_job_id: 11 }),
      job(13, { kind: "push", deployment_id: "fleet", parent_job_id: 11 }),
      job(12, { kind: "build-all", deployment_id: "fleet", parent_job_id: 11 }),
      job(11, { kind: "check", deployment_id: "fleet", parent_job_id: 10 }),
      job(9, { kind: "build", deployment_id: "tide", parent_job_id: 4 }),
    ] });
    const html = await render_loaded(<JobsView />);
    const text = text_of(html);
    // The check heads its chain, its children follow it oldest first, and the build stays at the top.
    const order = ["check from job 10 11", "build-all 12", "push 13", "switch 14", "build from job 4 9"].map((name) => text.indexOf(name));
    expect(order.every((position) => position >= 0)).toBe(true);
    expect([...order].sort((first, second) => first - second)).toEqual(order);
    expect(html).toContain("href=\"#/jobs/10\"");
    expect(text).toContain("from job 10");
    expect(text).toContain("from job 4");
    expect(text).not.toContain("from job 11");
  });

  it("builds the trees of what started what", () => {
    const trees = job_tree([job(3, { parent_job_id: 1 }), job(2, { parent_job_id: 1 }), job(1), job(5, { parent_job_id: 4 })]);
    expect(trees.map((node) => [node.job.id, node.children.map((child) => child.job.id)])).toEqual([[5, []], [1, [2, 3]]]);
  });

  it("says when there are no jobs", async () => {
    serve({ "/api/jobs": [] });
    const text = text_of(await render_loaded(<JobsView />));
    expect(text).toContain("No jobs yet.");
  });
});

// ── Loading one job ──────────────────────────────────────────────────────────

describe("loading a job's output", () => {
  it("asks only for the output after what it has, and adds it on", async () => {
    const answers = [with_output(4, "first\n", { state: "running" }), with_output(4, "second\n", { output_from: 6, output_length: 13, state: "running" })];
    const calls = serve({ "/api/jobs/4": () => answers.shift() });
    const load = job_loader(4);
    expect((await load()).output).toBe("first\n");
    const next = await load();
    expect(next.output).toBe("first\nsecond\n");
    expect(next.output_from).toBe(0);
    expect(calls.map((call) => call.url)).toEqual(["/api/jobs/4", "/api/jobs/4?from=6&cuts=0"]);
  });

  it("fetches the whole output again when its middle was cut meanwhile, or when asked fresh", async () => {
    const answers = [
      with_output(4, "abc"),
      with_output(4, "tail", { output_from: 3, output_cuts: 1 }),
      with_output(4, "a…tail", { output_cuts: 1 }),
      with_output(4, "fresh"),
    ];
    const calls = serve({ "/api/jobs/4": () => answers.shift() });
    const load = job_loader(4);
    await load();
    expect((await load()).output).toBe("a…tail");
    expect((await load(true)).output).toBe("fresh");
    expect(calls.map((call) => call.url)).toEqual(["/api/jobs/4", "/api/jobs/4?from=3&cuts=0", "/api/jobs/4", "/api/jobs/4"]);
  });
});

// ── One job ──────────────────────────────────────────────────────────────────

const planned = (kind: PlannedPath["kind"], name: string, state: PlannedPath["state"], values: Partial<PlannedPath> = {}): PlannedPath => ({
  kind, name, state, phase: null, started_epoch: null, finished_epoch: null, needs: kind === "fetch" ? [] : null, ...values,
});

const progress: BuildProgress = {
  builds_done: 3, builds_failed: 1, builds_expected: 5, downloads_done: 7, downloads_expected: 9,
  activities: { 1: { type: 105, name: "firefox-134.0", phase: "buildPhase" }, 2: { type: 101, name: "glibc-2.40", phase: null } },
  totals: {},
  planned: {
    "/nix/store/a-system.drv": planned("build", "nixos-system-orbit", "building", { phase: "installPhase", started_epoch: now - 30, needs: ["/nix/store/b-firefox.drv"] }),
    "/nix/store/b-firefox.drv": planned("build", "firefox-134.0", "failed", { started_epoch: now - 300, finished_epoch: now - 60, needs: [] }),
    "/nix/store/c-glibc": planned("fetch", "glibc-2.40", "fetched"),
    "/nix/store/d-waiting.drv": planned("build", "never-built", "waiting", { needs: [] }),
  },
  listing: null,
  carry: "",
};

describe("one job", () => {
  it("shows a running build's progress, its activities and its plan, with Stop", async () => {
    serve({ "/api/jobs/12": with_output(12, "building…\n", {
      kind: "build", state: "running", finished_epoch: null, agent: "odin", live: JSON.stringify(progress), frozen_by: 9,
      command: JSON.stringify({ op: "build", installable: ".#orbit" }),
    }) });
    const html = await render_loaded(<JobView id={12} />);
    const text = text_of(html);
    expect(text).toContain("Job 12");
    expect(text).toContain("Runs on odin");
    expect(text).toContain("Frozen for job 9");
    expect(text).toContain("\"installable\": \".#orbit\"");
    expect(text).toContain("2 of 5 built");
    expect(text).toContain("Downloaded 7 of 9");
    expect(text).toContain("Building firefox-134.0 buildPhase");
    expect(text).toContain("Downloading glibc-2.40");
    expect(text).toContain("Derivations");
    expect(text).toContain("nixos-system-orbit");
    expect(text).toContain("installPhase");
    expect(text).toContain("4m");
    expect(html).toContain("tile-bad");
    expect(text).toContain("Stop");
    expect(text).not.toContain("Force start");
  });

  it("names the job that started it and lists the jobs it led to", async () => {
    serve({ "/api/jobs/15": with_output(15, "", {
      kind: "check", deployment_id: "fleet", parent_job_id: 11,
      children: [
        { id: 16, deployment_id: "fleet", kind: "build-all", state: "running", trigger: "pending", started_epoch: now - 60, finished_epoch: null, target: null },
        { id: 17, deployment_id: "fleet", kind: "build-target", state: "failed", trigger: "pending", started_epoch: now - 60, finished_epoch: now, target: "tide",
          for: { kind: "cache", name: "Fleet", target_deployment: { id: "tide", name: "Tide" } } },
      ],
      for: { kind: "cache", name: "Fleet", target_deployment: null },
    }) });
    const html = await render_loaded(<JobView id={15} />);
    const text = text_of(html);
    expect(text).toContain("Started after job 11");
    expect(text).toContain("Led to");
    expect(text).toContain("For Cache Fleet");
    expect(text).toContain("build-target #17 for Cache Fleet › tide");
    expect(html).toContain("href=\"#/deployments/tide\"");
    expect(text).toContain("build-all #16");
    expect(text).toContain("pending");
    expect(html).toContain("href=\"#/jobs/11\"");
    expect(html).toContain("href=\"#/jobs/16\"");
    expect(html).toContain("href=\"#/cache/fleet\"");

    serve({ "/api/jobs/17": with_output(17, "") });
    const alone = text_of(await render_loaded(<JobView id={17} />));
    expect(alone).not.toContain("Started after");
    expect(alone).not.toContain("Led to");
  });

  it("names the flake revision it works on, linking to the flake and to every job of the revision", async () => {
    serve({ "/api/jobs/18": with_output(18, "", {
      revision_id: 5,
      revision: {
        id: 5, flake_id: "infra", commit: "0123456789abcdef0123456789abcdef01234567", nar_hash: null, last_modified_epoch: null, committed_epoch: null,
        position: 41, parent_commit: null, seen_epoch: now - 60, seen_by: "update", seen_by_job_id: 4, abandoned: true,
      },
    }) });
    const html = await render_loaded(<JobView id={18} />);
    const text = text_of(html);
    expect(text).toContain("Revision 01234567 of infra position 41 Abandoned every job of this revision");
    expect(html).toContain("href=\"#/flakes/infra\"");
    expect(html).toContain("href=\"#/jobs?revision=5\"");
  });

  it("names the newer revision that superseded it, linking to that revision's jobs", async () => {
    serve({ "/api/jobs/19": with_output(19, "", {
      state: "superseded", error: "Superseded by revision fedcba987654",
      superseded_by: {
        id: 6, flake_id: "infra", commit: "fedcba9876543210fedcba9876543210fedcba98", nar_hash: null, last_modified_epoch: null, committed_epoch: null,
        position: 42, parent_commit: null, seen_epoch: now - 30, seen_by: "head_watch", seen_by_job_id: null, abandoned: false,
      },
    }) });
    const html = await render_loaded(<JobView id={19} />);
    expect(text_of(html)).toContain("Superseded by fedcba98 of infra position 42 every job of this revision");
    expect(html).toContain("href=\"#/jobs?revision=6\"");
    // Grey, and why it ended in plain text, as it did not fail.
    expect(html).toContain("<span class=\"badge tone-none\">Superseded</span>");
    expect(html).toContain("<p class=\"muted\">Superseded by revision fedcba987654</p>");

    serve({ "/api/jobs/20": with_output(20, "") });
    expect(text_of(await render_loaded(<JobView id={20} />))).not.toContain("Superseded by");
  });

  it("offers Force start to a build waiting for its build host", async () => {
    serve({ "/api/jobs/13": with_output(13, "", { state: "running", finished_epoch: null, progress: "Waiting to build on odin" }) });
    expect(buttons_of(await render_loaded(<JobView id={13} />))).toHaveProperty("Force start", false);
  });

  it("says what a waiting job waits for, linking the job building there", async () => {
    serve({ "/api/jobs/14": with_output(14, "", { state: "running", finished_epoch: null, progress: "Waiting to build on heimdall: job #5713 of thor is building there" }) });
    const html = await render_loaded(<JobView id={14} />);
    expect(text_of(html)).toContain("Waiting to build on heimdall: job #5713 of thor is building there");
    expect(html).toContain("href=\"#/jobs/5713\"");

    serve({ "/api/jobs/15": with_output(15, "", { state: "running", finished_epoch: null, progress: "Built 0; downloaded 0" }) });
    expect(text_of(await render_loaded(<JobView id={15} />))).not.toContain("Waiting");
  });

  it("shows a job whose live progress is cut short without it", async () => {
    serve({ "/api/jobs/16": with_output(16, "done\n", { kind: "build", state: "failed", live: '{"activities":', command: "nixos-rebuild build" }) });
    const text = text_of(await render_loaded(<JobView id={16} />));
    expect(text).toContain("Runs on this server");
    expect(text).not.toContain("Not built");
  });

  it("shows a finished build's plan with paths never reached, and no Stop", async () => {
    serve({ "/api/jobs/14": with_output(14, "done\n", { kind: "build", state: "failed", live: JSON.stringify({ ...progress, activities: {} }), command: "nixos-rebuild build" }) });
    const html = await render_loaded(<JobView id={14} />);
    const text = text_of(html);
    expect(text).toContain("Not built");
    expect(text).toContain("Runs on this server");
    expect(text).not.toContain("Operation");
    expect(text).not.toContain("Stop");
  });
});

// ── Builds ───────────────────────────────────────────────────────────────────

const build = (id: number, values: Partial<BuildRecord> = {}): BuildRecord => ({
  id, job_id: 100 + id, owner_id: "main", target: "orbit", agent: null, store_path: `/nix/store/${id}-system`, succeeded: true, started_epoch: now - 400, finished_epoch: now - 100,
  products: [], ...values,
});

describe("the Builds tab", () => {
  it("lists each build with its result, duration, store path and downloadable products, filtered by owner and target", async () => {
    const calls = serve({ "/api/builds": {
      builds: [
        build(1, { products: [
          { type: "file", subtype: "iso", path: "/nix/store/1-system/iso/nixos.iso", name: "nixos.iso", size_bytes: 2 ** 30 },
          { type: "doc", subtype: "manual", path: "/nix/store/elsewhere", name: "manual", size_bytes: null },
        ] }),
        build(2, { succeeded: false, store_path: null, owner_id: "orbit" }),
      ],
      targets: [{ owner_id: "main", target: "orbit" }, { owner_id: "main", target: "tide" }, { owner_id: "orbit", target: "orbit" }],
    } });
    const html = await render_loaded(<BuildsView owner="main" target="" />);
    const text = text_of(html);
    expect(text).toContain("#101");
    expect(text).toContain("built");
    expect(text).toContain("failed");
    expect(text).toContain("5m");
    expect(text).toContain("No store path");
    expect(text).toContain("Last 2 builds");
    expect(html).toContain("href=\"/api/builds/1/products/0\"");
    expect(html).toContain("download=\"nixos.iso\"");
    expect(html).not.toContain("/api/builds/1/products/1");
    expect(html).toContain("href=\"#/builds?owner=main&amp;target=orbit\"");
    expect(text).toContain("Every deployment and cache");
    expect(text).toContain("tide");
    expect(calls.map((call) => call.url)).toEqual(["/api/builds?limit=200&owner=main"]);
  });

  it("says when there are no builds", async () => {
    const calls = serve({ "/api/builds": { builds: [], targets: [] } });
    expect(text_of(await render_loaded(<BuildsView owner="" target="orbit" />))).toContain("No builds yet.");
    expect(calls.map((call) => call.url)).toEqual(["/api/builds?limit=200&target=orbit"]);
  });
});

// ── Fleet runs ───────────────────────────────────────────────────────────────

const run = (values: Partial<FleetRun> = {}): FleetRun => ({
  id: 4, action: "switch", selector: "@canary", staged: true, stages: ["@canary", "*"], parallel: 2, state: "running", current_stage: 0, stop_requested: false,
  gate: { stage: 0, soak_until_epoch: now, approved: false, approved_by: null }, started_by: "admin", started_epoch: now - 60, finished_epoch: null, message: null,
  hosts: [
    { deployment_id: "orbit", name: "Orbit", stage: 0, state: "running", job_id: 30, message: "switching", started_epoch: now - 50, verify_since_epoch: null, finished_epoch: null },
    { deployment_id: "tide", name: "Tide", stage: 1, state: "queued", job_id: null, message: null, started_epoch: null, verify_since_epoch: null, finished_epoch: null },
  ],
  ...values,
});

describe("a fleet run", () => {
  it("shows a running staged run with its stages, hosts and every way to stop or approve it", async () => {
    const calls = serve({ "/api/fleet/runs/4": run() });
    const html = await render_loaded(<FleetRunView id={4} />);
    const text = text_of(html);
    expect(text).toContain("Fleet run 4");
    expect(text).toContain("Action Rebuild and switch");
    expect(text).toContain("Picked @canary");
    expect(text).toContain("Started by admin");
    expect(text).toContain("Outcome 1 running, 1 queued");
    expect(text).toContain("Hosts by stage");
    expect(text).toContain("1: @canary");
    expect(text).toContain("2: *");
    expect(text).toContain("switching");
    expect(html).toContain("href=\"#/jobs/30\"");
    expect(buttons_of(html)).toMatchObject({ "Approve next stage": false, Stop: false, "Stop running jobs": false });
    expect(calls.map((call) => call.url)).toEqual(["/api/fleet/runs/4"]);
  });

  it("offers nothing once a run ended, and names an old update run", async () => {
    serve({ "/api/fleet/runs/5": { ...run({ id: 5, state: "succeeded", staged: false, message: "All done", gate: null }), action: "update" } });
    const html = await render_loaded(<FleetRunView id={5} />);
    expect(text_of(html)).toContain("Action Update flake");
    expect(text_of(html)).toContain("Outcome All done");
    expect(text_of(html)).not.toContain("Hosts by stage");
    expect(Object.keys(buttons_of(html))).not.toContain("Stop");
  });

  it("lists runs with their host counts and stage", () => {
    lend_window();
    const text = text_of(renderToStaticMarkup(<RunsTable runs={[run(), run({ id: 6, staged: false, action: "build", state: "failed" })]} />));
    expect(text).toContain("switch #4");
    expect(text).toContain("stage 1 of 2");
    expect(text).toContain("build #6");
    expect(text).toContain("no");
  });
});
