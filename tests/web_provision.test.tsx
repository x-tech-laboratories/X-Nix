import { afterEach, describe, expect, it, vi } from "vitest";

import type { InstallView, MediaView } from "../src/web/api.ts";
import { ProvisionView } from "../src/web/views/provision.tsx";
import { deployment, host, job, now, provisioning } from "./helpers/web_fixtures.ts";
import { buttons_of, render_loaded, serve, text_of } from "./helpers/web_render.ts";

vi.mock("@x-tech-laboratories/x-app/web/react/states", async (original) => ({
  ...(await original<typeof import("@x-tech-laboratories/x-app/web/react/states")>()),
  use_resource: (await import("./helpers/web_render.ts")).fake_use_resource,
}));

afterEach(() => void vi.unstubAllGlobals());

const install = (id: number, values: Partial<InstallView> = {}): InstallView => ({
  job: job(id, { kind: "install", deployment_id: "install:freya", agent: "orbit", progress: "kexec done" }),
  record: {
    host: "freya", address: "192.0.2.10", user: "root", port: 22, flake: "github:me/infra", configuration: "freya", agent: "orbit", stop_after_partitioning: false,
    generate_hardware_config: true, host_key: "ssh-ed25519 AAAAhost", trust_unknown_host: false, public_line: "ssh-ed25519 AAAAagent", agent_key_path: "/etc/x-nix-agent/key",
  },
  hardware_config: "{ boot.initrd.availableKernelModules = [ \"nvme\" ]; }",
  key_accepted: true,
  snippets: { config_json: "\"freya\": {}", module_nix: "hosts.freya = {};", host_nix: "services.x-nix-agent.enable = true;" },
  ...values,
});

const media = (id: number, values: Partial<MediaView> = {}): MediaView => ({
  job: job(id, { kind: "media", deployment_id: "media:orbit" }), format: "iso", flake: "github:me/infra", configuration: "orbit", store_path: "/nix/store/m-iso",
  files: [{ path: "iso/nixos.iso", size: 2 ** 30 }], ...values,
});

const answers = (values: Record<string, unknown> = {}) => ({
  "/api/provisioning": provisioning({
    server_key: { public_line: "ssh-ed25519 AAAAserver x-nix", fingerprint: "SHA256:server" },
    installs: [
      install(20),
      install(21, { record: null, hardware_config: null, snippets: null, key_accepted: false, job: job(21, { kind: "install", state: "failed", error: "ssh refused" }) }),
      install(22, { key_accepted: false, job: job(22, { kind: "install", state: "succeeded" }), record: { ...install(20).record!, host_key: null, trust_unknown_host: true, stop_after_partitioning: true } }),
    ],
    media: [media(30), media(31, { files: null, format: null, configuration: null, job: job(31, { kind: "media", state: "succeeded" }) })],
    provisioned_agents: [
      { host: "freya", public_line: "ssh-ed25519 AAAAagent", job_id: 20, added_epoch: now - 600, fingerprint: "SHA256:freya", overridden: false },
      { host: "orbit", public_line: "ssh-ed25519 AAAAorbit", job_id: 19, added_epoch: now - 900, fingerprint: "SHA256:orbit", overridden: false },
    ],
  }),
  "/api/hosts": [host("orbit")],
  "/api/health": { name: "X-Nix", version: "0.3.0", server_name: "odin", started_epoch: now - 3600 },
  "/api/agents": [{ host: "orbit", status: {} }, { host: "tide", status: null }],
  "/api/deployments": [deployment("orbit"), deployment("tide")],
  ...values,
});

// The values of a select's options, by the select's id.
function options_of(html: string, id: string): string[] {
  const select = html.split(`id="${id}"`)[1]?.split("</select>")[0] ?? "";
  return [...select.matchAll(/<option value="([^"]*)"/g)].map((match) => match[1] ?? "");
}

describe("the Provision page", () => {
  it("offers the install form with the agents that can run it, its Wipe and install disabled until confirmed", async () => {
    serve(answers());
    const html = await render_loaded(<ProvisionView />);
    const text = text_of(html);
    expect(text).toContain("odin (this server)");
    expect(options_of(html, "install-agent")).toEqual(["odin", "orbit"]);
    expect(text).toContain("services.x-nix-agent.enable = true;");
    expect(text).toContain("places it at /etc/x-nix-agent/key");
    expect(text).toContain("This wipes the target's disks.");
    expect(buttons_of(html)).toMatchObject({ "Wipe and install": true, Build: false });
  });

  it("names a configured install agent even when it is not connected, and shows why installs are refused", async () => {
    serve(answers({ "/api/provisioning": provisioning({ install_agent: "loki", install_refusal: "Set provisioning.ssh_key first" }) }));
    const html = await render_loaded(<ProvisionView />);
    expect(options_of(html, "install-agent")).toEqual(["odin", "orbit", "loki"]);
    expect(text_of(html)).toContain("Set provisioning.ssh_key first");
    expect(text_of(html)).toContain("The server has no key");
  });

  it("shows each install with its key, hardware configuration and the snippets that keep the host", async () => {
    serve(answers());
    const text = text_of(await render_loaded(<ProvisionView />));
    expect(text).toContain("freya on root@192.0.2.10");
    expect(text).toContain("github:me/infra#freya");
    expect(text).toContain("Full install");
    expect(text).toContain("ssh-ed25519 AAAAhost");
    expect(text).toContain("Ran on orbit");
    expect(text).toContain("Agent key Accepted");
    expect(text).toContain("kexec done");
    expect(text).toContain("hardware-configuration.nix");
    expect(text).toContain("hosts.freya = {};");
    expect(text).toContain("Install #21");
    expect(text).toContain("ssh refused");
    expect(text).toContain("Partition only");
    expect(text).toContain("Not checked: trusted whatever answered");
    expect(text).toContain("Agent key Not accepted");
  });

  it("shows the server's key and the made keys of hosts the config does not name", async () => {
    serve(answers());
    const html = await render_loaded(<ProvisionView />);
    const text = text_of(html);
    expect(text).toContain("ssh-ed25519 AAAAserver x-nix");
    expect(text).toContain("SHA256:server");
    expect(text).toContain("SHA256:freya");
    expect(text).not.toContain("SHA256:orbit");
    expect(buttons_of(html)).toHaveProperty("Forget", false);
  });

  it("lists built media with downloads, and one removed from the store", async () => {
    serve(answers());
    const html = await render_loaded(<ProvisionView />);
    const text = text_of(html);
    expect(html).toContain("href=\"/api/provisioning/media/30/download?path=iso%2Fnixos.iso\"");
    expect(text).toContain("github:me/infra#orbit");
    expect(text).toContain("Removed from the store");
    expect(buttons_of(html)).toHaveProperty("Remove", false);
    expect(options_of(html, "media-deployment")).toEqual(["", "orbit", "tide"]);
  });

  it("says when there are no installs, keys or media", async () => {
    serve(answers({ "/api/provisioning": provisioning(), "/api/deployments": [] }));
    const text = text_of(await render_loaded(<ProvisionView />));
    expect(text).toContain("No installs yet.");
    expect(text).toContain("No keys waiting.");
    expect(text).toContain("No media built yet.");
  });
});
