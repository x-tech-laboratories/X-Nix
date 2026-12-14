import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { toast } from "@x-tech-laboratories/x-app/web/react/toasts";
import { confirm_dialog } from "@x-tech-laboratories/x-app/web/react/dialog";
import { FleetHostBadge, FleetRunBadge, StatusBadge } from "../src/web/ui.tsx";
import { JobTimeline, load_recent_jobs, load_samples, points_of } from "../src/web/views/charts.tsx";
import {
  ActionButton, DiffView, drift_state, FlakeLink, job_owner_link, JobsTable, MessagesList, run_action, short_revision, TagChips, WaitingOn,
} from "../src/web/views/shared.tsx";
import { defined } from "./helpers/defined.ts";
import { action, deployment, diff, evaluation, job, now, reading } from "./helpers/web_fixtures.ts";
import { buttons_of, lend_window, serve, text_of } from "./helpers/web_render.ts";

vi.mock("@x-tech-laboratories/x-app/web/react/toasts", async (original) => ({
  ...(await original<typeof import("@x-tech-laboratories/x-app/web/react/toasts")>()),
  toast: vi.fn<typeof import("@x-tech-laboratories/x-app/web/react/toasts").toast>(),
}));
vi.mock("@x-tech-laboratories/x-app/web/react/dialog", async (original) => ({
  ...(await original<typeof import("@x-tech-laboratories/x-app/web/react/dialog")>()),
  confirm_dialog: vi.fn<typeof import("@x-tech-laboratories/x-app/web/react/dialog").confirm_dialog>(),
}));

beforeEach(() => lend_window());

afterEach(() => {
  vi.unstubAllGlobals();
  vi.mocked(toast).mockClear();
  vi.mocked(confirm_dialog).mockClear();
});

const draw = (element: React.ReactElement) => text_of(renderToStaticMarkup(element));

describe("the badges", () => {
  it("words each status, and a status not read yet", () => {
    expect(draw(<StatusBadge status={null} />)).toBe("Not checked");
    expect(draw(<StatusBadge status="online" />)).toBe("Online");
    expect(draw(<StatusBadge status="unavailable" />)).toBe("Offline");
    expect(renderToStaticMarkup(<StatusBadge status="failed" />)).toContain("Failed");
  });

  it("names a fleet run's and a fleet host's state", () => {
    expect(draw(<FleetRunBadge state="stopped" />)).toBe("Stopped");
    expect(draw(<FleetHostBadge state="verifying" />)).toBe("Verifying");
  });
});

describe("a deployment's drift", () => {
  it("tells a failed or unreachable evaluation before the reading", () => {
    expect(drift_state(deployment("orbit", { evaluation: evaluation({ eval_error: "boom" }) }))).toEqual(["Evaluation failed", "bad"]);
    expect(drift_state(deployment("orbit", { evaluation: evaluation({ eval_error: "gone", eval_unreachable: true }) }))).toEqual(["Evaluation unreachable", "warn"]);
  });

  it("is in sync, drifting, evaluating or not evaluated yet", () => {
    expect(drift_state(deployment("orbit"))).toEqual(["In sync", "good"]);
    expect(drift_state(deployment("orbit", { reading: reading({ up_to_date: false }) }))).toEqual(["Drifting", "warn"]);
    expect(drift_state(deployment("orbit", { reading: reading({ up_to_date: true, ahead: true }) }))).toEqual(["Ahead", "good"]);
    expect(drift_state(deployment("orbit", { reading: null, evaluating: true }))).toEqual(["Evaluating", "none"]);
    expect(drift_state(deployment("orbit", { reading: reading({ up_to_date: null }) }))).toEqual(["Not evaluated yet", "none"]);
  });

  it("shows what the deployment waits on", () => {
    expect(draw(<WaitingOn deployment={deployment("orbit", { reading: null })} />)).toBe("Not checked");
    expect(draw(<WaitingOn deployment={deployment("orbit")} />)).toBe("Nothing");
    expect(draw(<WaitingOn deployment={deployment("orbit", { reading: reading({ up_to_date: false }), sync_pending: true })} />)).toBe("Rebuild Sync");
    expect(draw(<WaitingOn deployment={deployment("orbit", {
      reading: reading({ status: "unavailable", current: null, up_to_date: null }), evaluation: evaluation({ eval_error: "x" }),
    })} />)).toBe("Offline Evaluation failed");
    expect(draw(<WaitingOn deployment={deployment("orbit", { reading: reading({ up_to_date: null }) })} />)).toBe("Not evaluated yet");
  });
});

describe("the shared parts", () => {
  it("draws tags, flake links and findings", () => {
    expect(renderToStaticMarkup(<TagChips tags={[]} />)).toBe("");
    expect(draw(<TagChips tags={["canary", "lab"]} />)).toBe("@canary @lab");
    expect(renderToStaticMarkup(<FlakeLink flake_id="infra" reference="github:me/infra" />)).toContain("href=\"#/flakes/infra\"");
    expect(renderToStaticMarkup(<FlakeLink flake_id={null} reference="github:me/infra" />)).toBe("<code>github:me/infra</code>");
    expect(draw(<MessagesList messages={[]} />)).toContain("Not read yet.");
    expect(draw(<MessagesList messages={[{ level: "warning", text: "Disk nearly full" }]} />)).toContain("Disk nearly full");
  });

  it("cuts a revision to eight characters, keeping its -dirty mark", () => {
    expect(short_revision(null)).toBe("—");
    expect(short_revision("0123456789abcdef")).toBe("01234567");
    expect(short_revision("0123456789abcdef-dirty")).toBe("01234567-dirty");
  });

  it("links each job to the page of what owns it", () => {
    expect(job_owner_link(job(1, { kind: "install", deployment_id: "install:freya" }))).toBe("#/provision");
    expect(job_owner_link(job(2, { kind: "update", deployment_id: "infra" }))).toBe("#/flakes/infra");
    expect(job_owner_link(job(3, { kind: "collect", deployment_id: "host:orbit" }))).toBe("#/hosts/orbit");
    expect(job_owner_link(job(4, { kind: "push", deployment_id: "main" }))).toBe("#/cache/main");
    expect(job_owner_link(job(5, { kind: "switch", deployment_id: "orbit" }))).toBe("#/deployments/orbit");
    expect(job_owner_link(job(6, { kind: "land", deployment_id: "infra" }))).toBe("#/flakes/infra");
    // What the server says a job is for leads, as for a flake's Build of an update's candidate.
    expect(job_owner_link(job(7, { kind: "build", deployment_id: "infra", for: { kind: "flake", name: "Infra", target_deployment: null } }))).toBe("#/flakes/infra");
    expect(job_owner_link(job(8, { kind: "build", deployment_id: "main", for: { kind: "cache", name: "Main", target_deployment: null } }))).toBe("#/cache/main");
    expect(job_owner_link(job(9, { kind: "push", deployment_id: "web-1", for: { kind: "deployment", name: "Web", target_deployment: null } }))).toBe("#/deployments/web-1");
  });

  it("lists jobs with their owner only when asked", () => {
    const jobs = [job(9, { kind: "switch", deployment_id: "tide" })];
    const html = (show: boolean) => renderToStaticMarkup(<JobsTable jobs={jobs} show_deployment={show} />);
    expect(html(true)).toContain("href=\"#/deployments/tide\"");
    expect(html(false)).not.toContain("href=\"#/deployments/tide\"");
    expect(html(false)).toContain("href=\"#/jobs/9\"");
  });
});

describe("a package diff", () => {
  it("counts and lists each change, with the closure's growth and its job", () => {
    const text = draw(<DiffView diff={diff({ resized: [{ name: "glibc", from: ["2.40"], to: ["2.40"], size_delta_bytes: 10 }], note: "nix-diff missing", error: "half read" })} />);
    expect(text).toContain("1 changed 1 added 1 removed 1 resized");
    expect(text).toContain("Closure 2.1 GB → 2.1 GB (+5 MB)");
    expect(text).toContain("firefox changed 133.0 → 134.0 +2 MB");
    expect(text).toContain("ripgrep added ∅ → 14.1");
    expect(text).toContain("nix-diff missing");
    expect(text).toContain("half read");
    expect(text).toContain("diff #77");
  });

  it("says when nothing changed version, the closure kept its size, and when it is not built", () => {
    const text = draw(<DiffView diff={diff({ added: [], removed: [], changed: [], closure_after_bytes: 2 * 2 ** 30, derivation_diff: "env differs", job_id: null })} />);
    expect(text).toContain("No package changed version.");
    expect(text).toContain("(no change)");
    expect(text).toContain("Derivation differences (nix-diff) env differs");
    expect(text).not.toContain("diff #");
    expect(draw(<DiffView diff={diff({ built: false })} />)).toContain("The flake's closure is not built on the host yet.");
  });
});

describe("actions", () => {
  it("disables a refused action and tells why on hover", () => {
    const refused = renderToStaticMarkup(<ActionButton action={action("switch", "Switch", { refusal: "A job is running" })} name="orbit" actions_path="/api/deployments/orbit/actions" done={() => {}} />);
    expect(buttons_of(refused)).toMatchObject({ Switch: true });
    expect(refused).toContain("title=\"A job is running\"");
    expect(refused).toContain("accent solid");
    expect(renderToStaticMarkup(<ActionButton action={action("reboot", "Reboot")} name="orbit" actions_path="/x" done={() => {}} />)).toContain("class=\"danger\"");
  });

  it("posts an action, tells what it started with a link to its job, then calls done", async () => {
    const calls = serve({ "/api/deployments/orbit/actions/build": { ok: true, message: "Building orbit", job_id: 12 } });
    const done = vi.fn<() => void>();
    const outcome = await run_action("/api/deployments/orbit/actions/build", { body: { force: true }, done });
    expect(outcome?.message).toBe("Building orbit");
    expect(calls).toEqual([{ url: "/api/deployments/orbit/actions/build", method: "POST", body: { force: true } }]);
    expect(vi.mocked(toast)).toHaveBeenCalledWith("Building orbit", { tone: "good", link: { href: "#/jobs/12", text: "Follow it" } });
    expect(done).toHaveBeenCalledOnce();
  });

  it("tells a refusal as bad news, answers null and still calls done", async () => {
    serve({ "/api/hosts/orbit/actions/reboot": new Error("The host is asleep") });
    const done = vi.fn<() => void>();
    expect(await run_action("/api/hosts/orbit/actions/reboot", { done })).toBeNull();
    expect(vi.mocked(toast)).toHaveBeenCalledWith("The host is asleep", { tone: "bad" });
    expect(done).toHaveBeenCalledOnce();
  });

  it("hands the outcome to tell in place of the job toast", async () => {
    serve({ "/api/x": { message: "Done" } });
    const tell = vi.fn<(outcome: { message: string }) => void>();
    await run_action("/api/x", { tell });
    expect(tell).toHaveBeenCalledWith({ message: "Done" });
    expect(vi.mocked(toast)).not.toHaveBeenCalled();
  });
});

describe("the charts' loading", () => {
  it("asks for samples since the period's start, for one owner when given", async () => {
    const calls = serve({ "/api/samples": [], "/api/jobs": [] });
    await load_samples(["store_used_percent", "store_paths"], 30, "host:orbit");
    await load_samples(["cache_size_bytes"], 1);
    await load_recent_jobs("day");
    const first = new URL(defined(calls[0]).url, "http://x");
    expect(first.pathname).toBe("/api/samples");
    expect(first.searchParams.get("metrics")).toBe("store_used_percent,store_paths");
    expect(first.searchParams.get("owner")).toBe("host:orbit");
    expect(Math.abs(Number(first.searchParams.get("since")) - (now - 30 * 86400))).toBeLessThan(5);
    expect(new URL(defined(calls[1]).url, "http://x").searchParams.has("owner")).toBe(false);
    expect(defined(calls[2]).url).toMatch(/^\/api\/jobs\?since=\d+&limit=5000$/);
  });

  it("picks one metric's points, of everyone or one owner", () => {
    const samples = [
      { owner_id: "host:a", metric: "store_paths" as const, epoch: 1, value: 10 },
      { owner_id: "host:b", metric: "store_paths" as const, epoch: 2, value: 20 },
      { owner_id: "host:a", metric: "store_used_percent" as const, epoch: 3, value: 30 },
    ];
    expect(points_of(samples, "store_paths")).toEqual([[1, 10], [2, 20]]);
    expect(points_of(samples, "store_paths", "host:a")).toEqual([[1, 10]]);
  });

  it("draws one lane per owner in name order, linked to its page", () => {
    const html = renderToStaticMarkup(<JobTimeline period="day" jobs={[
      job(1, { deployment_id: "tide", state: "failed" }), job(2, { deployment_id: "orbit", state: "running", finished_epoch: null }), job(3, { deployment_id: "orbit" }),
    ]} />);
    expect(html.indexOf("orbit")).toBeLessThan(html.indexOf("tide"));
    expect(html).toContain("#/deployments/tide");
    expect(renderToStaticMarkup(<JobTimeline period="week" jobs={[]} />)).toContain("No jobs in this period.");
  });
});
