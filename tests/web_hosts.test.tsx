import { afterEach, describe, expect, it, vi } from "vitest";

import { confirm_dialog } from "@x-tech-laboratories/x-app/web/react/dialog";
import type { AgentRun, Fleet, FleetRun } from "../src/web/api.ts";
import { DeploymentRedirect, forget_key, HostsView, HostView } from "../src/web/views/hosts.tsx";
import { defined } from "./helpers/defined.ts";
import { action, deployment, host, job, now, provisioning, reading } from "./helpers/web_fixtures.ts";
import { renderToStaticMarkup } from "react-dom/server";
import { buttons_of, lend_window, render_loaded, serve, text_of } from "./helpers/web_render.ts";

vi.mock("@x-tech-laboratories/x-app/web/react/states", async (original) => ({
  ...(await original<typeof import("@x-tech-laboratories/x-app/web/react/states")>()),
  use_resource: (await import("./helpers/web_render.ts")).fake_use_resource,
}));
vi.mock("@x-tech-laboratories/x-app/web/react/dialog", async (original) => ({
  ...(await original<typeof import("@x-tech-laboratories/x-app/web/react/dialog")>()),
  confirm_dialog: vi.fn<typeof import("@x-tech-laboratories/x-app/web/react/dialog").confirm_dialog>(),
}));
vi.mock("@x-tech-laboratories/x-app/web/react/toasts", async (original) => ({
  ...(await original<typeof import("@x-tech-laboratories/x-app/web/react/toasts")>()),
  toast: vi.fn<typeof import("@x-tech-laboratories/x-app/web/react/toasts").toast>(),
}));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.mocked(confirm_dialog).mockClear();
});

const fleet_run: FleetRun = {
  id: 4, action: "switch", selector: "@canary", staged: true, stages: ["@canary", "*"], parallel: 2, state: "running", current_stage: 0, stop_requested: false,
  started_epoch: now - 60, finished_epoch: null, message: null,
  hosts: [
    { deployment_id: "orbit", name: "Orbit", stage: 0, state: "succeeded", job_id: 30, message: null, started_epoch: now - 50, verify_since_epoch: null, finished_epoch: now - 10 },
    { deployment_id: "tide", name: "Tide", stage: 1, state: "queued", job_id: null, message: null, started_epoch: null, verify_since_epoch: null, finished_epoch: null },
  ],
};

const fleet = (runs: FleetRun[] = []): Fleet => ({ parallel: 2, stages: ["@canary"], sync_timeout: 600, soak: 0, approve_stages: false, freeze: null, tags: ["canary", "lab"], runs });

describe("the Hosts list", () => {
  it("lists each host with its deployment's state, store use and running job, and the fleet runs", async () => {
    const calls = serve({
      "/api/hosts": [
        host("orbit", { own: true }),
        host("tide", { running_job: job(7, { kind: "collect", state: "running" }) }),
        host("loki", { gc: null, reading: null }),
      ],
      "/api/deployments": [
        deployment("orbit", { tags: ["canary"], pin: "0123456789abcdef" }),
        deployment("tide", { reading: reading({ up_to_date: false, status: "warning" }) }),
      ],
      "/api/fleet": fleet([fleet_run]),
      "/api/samples": [
        { owner_id: "host:orbit", metric: "store_used_percent", epoch: now - 7200, value: 55 },
        { owner_id: "host:orbit", metric: "store_used_percent", epoch: now - 3600, value: 60 },
      ],
    });
    const html = await render_loaded(<HostsView />);
    const text = text_of(html);
    expect(text).toContain("ORBIT this server");
    expect(text).toContain("@canary @lab");
    expect(text).toContain("01234567");
    expect(text).toContain("head");
    expect(text).toContain("Not deployed");
    expect(text).toContain("60.0%");
    expect(text).toContain("Rebuild");
    expect(html).toContain("href=\"#/jobs/7\"");
    expect(html).toContain("aria-label=\"Select ORBIT\"");
    expect(html).not.toContain("aria-label=\"Select LOKI\"");
    expect(text).toContain("switch #4");
    expect(text).toContain("1 succeeded, 1 queued");
    expect(text).toContain("stage 1 of 2");
    expect(text).not.toContain("Rollout");
    expect(calls.map((call) => call.url.split("?")[0]).sort()).toEqual(["/api/deployments", "/api/fleet", "/api/hosts", "/api/samples"]);
  });

  it("says when there are no hosts or fleet runs, and draws without store history when samples fail", async () => {
    serve({ "/api/hosts": [], "/api/deployments": [], "/api/fleet": fleet(), "/api/samples": new Error("no samples") });
    const text = text_of(await render_loaded(<HostsView />));
    expect(text).toContain("No hosts yet.");
    expect(text).toContain("No fleet runs yet.");
  });

  it("shows a skeleton while the hosts load, and the failure once, with a retry, when they cannot be read", async () => {
    serve({ "/api/hosts": [], "/api/deployments": [], "/api/fleet": new Error("the fleet is unreachable"), "/api/samples": [] });
    // Nothing has loaded yet: the page draws a skeleton, and no empty-state words.
    await render_loaded(<div />);
    lend_window();
    const loading = renderToStaticMarkup(<HostsView />);
    expect(loading).toContain("skeleton");
    expect(text_of(loading)).not.toContain("No hosts yet.");

    const failed = await render_loaded(<HostsView />);
    expect(text_of(failed)).toContain("the fleet is unreachable");
    expect(failed.match(/the fleet is unreachable/g)).toHaveLength(1);
    expect(text_of(failed)).not.toContain("No hosts yet.");
    expect(text_of(failed)).not.toContain("No fleet runs yet.");
  });
});

describe("one host", () => {
  const answers = (values: Record<string, unknown> = {}) => ({
    "/api/hosts/orbit": host("orbit", { actions: [action("reboot", "Reboot", { confirm: "Reboot it?" })] }),
    "/api/deployments/orbit": deployment("orbit", { actions: [action("switch", "Switch"), action("reboot", "Reboot")] }),
    "/api/jobs": [],
    "/api/deployments/orbit/events": [],
    "/api/deployments/orbit/generations": { generations: [] },
    "/api/deployments/orbit/generations/sizes": { sizes: [] },
    "/api/samples": [],
    "/api/hosts/orbit/events": [{ id: 1, deployment_id: "host:orbit", epoch: now, level: "info", message: "Agent connected" }],
    "/api/provisioning": provisioning(),
    "/api/hosts/orbit/runs": [],
    ...values,
  });

  it("opens on the System tab, with the deployment's actions but its Reboot, and the host's", async () => {
    const calls = serve(answers());
    const html = await render_loaded(<HostView name="orbit" asked={null} />);
    const text = text_of(html);
    expect(text).toContain("ORBIT");
    expect(text).toContain("Flake In sync");
    expect(text).toContain("Generations");
    expect(Object.keys(buttons_of(html))).toEqual(expect.arrayContaining(["Check now", "Switch", "Reboot", "Read again"]));
    expect([...html.matchAll(/<button[^>]*>Reboot<\/button>/g)]).toHaveLength(1);
    expect(html).toContain("href=\"#/hosts/orbit/machine\"");
    expect(calls.map((call) => call.url)).toContain("/api/jobs?deployment=orbit&evaluations=1&limit=10");
  });

  it("opens on the Store tab for a host with no deployment, and leaves out the System tab", async () => {
    serve(answers({ "/api/hosts/orbit": host("orbit", { deployments: [] }) }));
    const html = await render_loaded(<HostView name="orbit" asked={null} />);
    expect(text_of(html)).toContain("Last collection");
    expect(html).not.toContain("href=\"#/hosts/orbit/system\"");
  });

  it("says nothing is deployed when the System tab is asked for a host without a deployment", async () => {
    serve(answers({ "/api/hosts/orbit": host("orbit", { deployments: [] }) }));
    expect(text_of(await render_loaded(<HostView name="orbit" asked="system" />))).toContain("Nothing is deployed to this host.");
  });

  it("shows the Boot tab when asked", async () => {
    const calls = serve(answers());
    const text = text_of(await render_loaded(<HostView name="orbit" asked="boot" />));
    expect(text).toContain("No boot entries read.");
    expect(calls.some((call) => call.url.includes("kind=next-boot"))).toBe(false);
  });

  it("shows the Machine tab: the agent, its key, waking, runs and events", async () => {
    const runs: AgentRun[] = [
      { run_id: "build-1", pid: 1, started_epoch: now - 60, state: "running", exit_code: null, job: { id: 30, deployment_id: "orbit", kind: "build", state: "running" } },
      { run_id: "old-2", pid: 2, started_epoch: now - 600, state: "exited", exit_code: 1, job: null },
    ] as AgentRun[];
    const made = { host: "orbit", public_line: "ssh-ed25519 AAAA", job_id: 12, added_epoch: now - 86400, fingerprint: "SHA256:abc", overridden: true };
    serve(answers({
      "/api/hosts/orbit": host("orbit", { agent: { agent_version: "0.3.0", connected_epoch: now - 100, signed_messages: false }, wake: { mac: "aa:bb", broadcast: "10.0.0.255", via: null, timeout: 120 }, keep_awake: true }),
      "/api/provisioning": provisioning({ provisioned_agents: [made] }),
      "/api/hosts/orbit/runs": runs,
    }));
    const html = await render_loaded(<HostView name="orbit" asked="machine" />);
    const text = text_of(html);
    expect(text).toContain("version 0.3.0, connected");
    expect(text).toContain("TLS only");
    expect(text).toContain("declared in the config, used instead of the one made by install #12");
    expect(text).toContain("SHA256:abc");
    expect(text).toContain("wake-on-LAN to aa:bb via the server on 10.0.0.255, waiting up to 2m");
    expect(text).toContain("through every job and switch");
    expect(text).toContain("#30 build, running");
    expect(text).toContain("exited, status 1");
    expect(text).toContain("none: left behind");
    expect(text).toContain("Agent connected");
    expect(buttons_of(html)).toMatchObject({ "Forget the key": false, Stop: false, Remove: false });
  });

  it("tells an agent that is away and the agent's runs that could not be read", async () => {
    serve(answers({
      "/api/hosts/orbit": host("orbit", { agent: null, agent_gone_epoch: now - 30, agent_key: false }),
      "/api/hosts/orbit/runs": new Error("The agent is not connected"),
      "/api/hosts/orbit/events": [],
    }));
    const text = text_of(await render_loaded(<HostView name="orbit" asked="machine" />));
    expect(text).toMatch(/reconnecting, away since/);
    expect(text).toContain("none declared");
    expect(text).toContain("The agent's runs could not be read. The agent is not connected");
    expect(text).toContain("No events yet.");
  });

  it("calls the server itself the agent of its own host", async () => {
    serve(answers({ "/api/hosts/orbit": host("orbit", { own: true, agent: null }), "/api/hosts/orbit/runs": [] }));
    const text = text_of(await render_loaded(<HostView name="orbit" asked="machine" />));
    expect(text).toContain("Agent the server itself");
    expect(text).toContain("The agent holds no runs.");
    expect(text).not.toContain("Agent key");
  });

  it("moves an old deployment address to its host's page", async () => {
    const replace = vi.fn<(url: string) => void>();
    vi.stubGlobal("location", { hash: "#/deployments/orbit/closure?which=target", replace });
    serve({ "/api/deployments/orbit": deployment("orbit", { host_name: "orbit-host" }) });
    await render_loaded(<DeploymentRedirect id="orbit" page="closure" />);
    expect(replace).toHaveBeenCalledWith("#/hosts/orbit-host/closure?which=target");
    await render_loaded(<DeploymentRedirect id="orbit" page={undefined} />);
    expect(replace).toHaveBeenLastCalledWith("#/hosts/orbit-host/system");
  });

  it("asks before forgetting a made agent key, then posts it", async () => {
    const calls = serve({ "/api/provisioning/agents/freya/forget": { message: "Forgot freya's key" } });
    const done = vi.fn<() => void>();
    forget_key({ host: "freya", public_line: "ssh-ed25519 AAAA", job_id: 3, added_epoch: now, fingerprint: "SHA256:x", overridden: false }, done);
    const asked = defined(vi.mocked(confirm_dialog).mock.calls[0]?.[0]);
    expect(asked.title).toBe("Forget freya's key");
    await asked.run();
    expect(calls).toEqual([{ url: "/api/provisioning/agents/freya/forget", method: "POST", body: undefined }]);
    expect(done).toHaveBeenCalledOnce();
  });
});
