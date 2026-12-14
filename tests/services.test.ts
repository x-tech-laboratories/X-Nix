import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";
import type { HostContext } from "@x-tech-laboratories/x-app/app/services";
import { generate_agent_key } from "@x-tech-laboratories/x-app-agent/keys";

import { nix_services, read_named_server_key, read_nix_settings, startup_notes, type NixSettings, type NixWorld, type ServerLog } from "../src/server/services.ts";
import { defined } from "./helpers/defined.ts";

// A log that keeps what the services say, by level.
function kept_log(): ServerLog & { lines: string[] } {
  const lines: string[] = [];
  return { lines, info: (message) => lines.push(`info: ${message}`), warn: (message) => lines.push(`warn: ${message}`), error: (message) => lines.push(`error: ${message}`) };
}

describe("startup_notes", () => {
  const facts = { webhook: false, config_path: "/etc/x-nix/config.json", server_key_fingerprint: "SHA256:abc", hosts: 2, flakes: 1, deployments: 3, caches: 0 };

  it("says what the server watches and how agents check its key", () => {
    expect(startup_notes(facts)).toEqual([
      { level: "info", message: "Agents that list this server's key check it by SHA256:abc" },
      { level: "info", message: "Watching 2 hosts, 1 flakes, 3 deployments and 0 caches" },
    ]);
  });

  it("warns of a missing config and server key, and names the webhook when it is on", () => {
    const notes = startup_notes({ ...facts, webhook: true, config_path: null, server_key_fingerprint: null });

    expect(notes.map((note) => note.level)).toEqual(["info", "warn", "warn", "info"]);
    expect(notes[0]!.message).toBe("The push webhook takes deliveries at /api/webhook");
    expect(notes[1]!.message).toMatch(/^X_NIX_CONFIG is not set/);
    expect(notes[2]!.message).toMatch(/^X_NIX_SERVER_KEY_FILE is not set/);
  });
});

describe("read_nix_settings", () => {
  it("keeps history 180 days by default, and for ever with never", () => {
    expect(read_nix_settings({}).history_retention_seconds).toBe(180 * 86_400);
    expect(read_nix_settings({ X_NIX_HISTORY_RETENTION: "never" }).history_retention_seconds).toBeNull();
  });

  it("refuses a local agent setting other than yes or no", () => {
    expect(() => read_nix_settings({ X_NIX_LOCAL_AGENT: "maybe" })).toThrow("X_NIX_LOCAL_AGENT must be yes or no");
  });

  it("reads each setting from its variable, with the machine's name and a 10 s debounce by default", () => {
    expect(read_nix_settings({})).toEqual({
      server_name: hostname(), webhook_secret_file: null, webhook_debounce_seconds: 10, server_key_file: null, history_retention_seconds: 180 * 86_400, local_agent: false, github_app: null,
      head_poll_seconds: 10, unknown_system: "hold",
    });
    expect(read_nix_settings({
      X_NIX_SERVER_NAME: "odin", X_NIX_WEBHOOK_SECRET_FILE: "/run/secret", X_NIX_WEBHOOK_DEBOUNCE: "30s", X_NIX_SERVER_KEY_FILE: "/run/key",
      X_NIX_HISTORY_RETENTION: "7d", X_NIX_LOCAL_AGENT: "YES", X_NIX_GITHUB_APP_ID: "1234567", X_NIX_GITHUB_APP_KEY_FILE: "/run/app.pem", X_NIX_HEAD_POLL: "30s",
      X_NIX_UNKNOWN_SYSTEM: "Replace",
    })).toEqual({
      server_name: "odin", webhook_secret_file: "/run/secret", webhook_debounce_seconds: 30, server_key_file: "/run/key", history_retention_seconds: 7 * 86_400, local_agent: true,
      github_app: { app_id: "1234567", key_file: "/run/app.pem" }, head_poll_seconds: 30, unknown_system: "replace",
    });
  });

  it("holds or replaces a running system no revision names, as X_NIX_UNKNOWN_SYSTEM says", () => {
    expect(() => read_nix_settings({ X_NIX_UNKNOWN_SYSTEM: "switch" })).toThrow("X_NIX_UNKNOWN_SYSTEM must be hold or replace");
  });

  it("asks GitHub for branch heads every X_NIX_HEAD_POLL, never with off, and no more than once a second", () => {
    expect(read_nix_settings({ X_NIX_HEAD_POLL: "off" }).head_poll_seconds).toBeNull();
    expect(read_nix_settings({ X_NIX_HEAD_POLL: "1m" }).head_poll_seconds).toBe(60);
    expect(() => read_nix_settings({ X_NIX_HEAD_POLL: "0s" })).toThrow("X_NIX_HEAD_POLL must be at least 1s, or off");
  });

  it("takes the GitHub App's id and key file only together, the id a number", () => {
    expect(() => read_nix_settings({ X_NIX_GITHUB_APP_ID: "1234567" })).toThrow(/X_NIX_GITHUB_APP_KEY_FILE/);
    expect(() => read_nix_settings({ X_NIX_GITHUB_APP_KEY_FILE: "/run/app.pem" })).toThrow(/X_NIX_GITHUB_APP_ID/);
    expect(() => read_nix_settings({ X_NIX_GITHUB_APP_ID: "x-nix", X_NIX_GITHUB_APP_KEY_FILE: "/run/app.pem" })).toThrow(/numeric id/);
  });

  it("names the variable holding a duration it cannot read", () => {
    expect(() => read_nix_settings({ X_NIX_WEBHOOK_DEBOUNCE: "soon" })).toThrow(/X_NIX_WEBHOOK_DEBOUNCE/);
    expect(() => read_nix_settings({ X_NIX_HISTORY_RETENTION: "forever" })).toThrow(/X_NIX_HISTORY_RETENTION/);
  });
});

describe("read_named_server_key", () => {
  const folder = mkdtempSync(join(tmpdir(), "x-nix-services-key-"));

  afterEach(() => vi.restoreAllMocks());

  it("is none when no file is named", () => {
    expect(read_named_server_key(null)).toBeNull();
  });

  it("reads the key a named file holds", () => {
    const file = join(folder, "server");
    writeFileSync(file, generate_agent_key("x-nix-server").private_text, { mode: 0o600 });

    expect(read_named_server_key(file)).not.toBeNull();
  });

  it("stops the server with exit code 2, logging why, when the named file cannot be used", () => {
    const log = kept_log();
    const exit = vi.spyOn(process, "exit").mockImplementation((code) => {
      throw new Error(`exit ${String(code)}`);
    });
    const missing = join(folder, "missing");

    expect(() => read_named_server_key(missing, log)).toThrow("exit 2");
    expect(exit).toHaveBeenCalledWith(2);
    expect(log.lines).toEqual([`error: Could not read the server key file ${missing}: ENOENT`]);
  });
});

// ── Services ─────────────────────────────────────────────────────────────────

describe("nix_services", () => {
  const settings: NixSettings = { server_name: "odin", webhook_secret_file: null, webhook_debounce_seconds: 10, server_key_file: null, history_retention_seconds: null, local_agent: false, github_app: null, head_poll_seconds: null, unknown_system: "hold" };
  let stop: (() => void | Promise<void>) | null = null;

  // Each item's first cycle starts with the services and ends a few turns of the event loop later; the store closes on
  // stopping, so the tests let those cycles end first.
  const fake_timers = (now?: number) => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"], ...(now === undefined ? {} : { now }) });
  const settle = async () => {
    for (let turn = 0; turn < 50; turn++) await new Promise((resolve) => setImmediate(resolve));
  };

  afterEach(async () => {
    await settle();
    await stop?.();
    stop = null;
    vi.useRealTimers();
  });

  // The context the base app hands the services: a fresh state folder, and the config file when one is given.
  function context(config: object | null, announce: () => void = () => undefined): HostContext {
    const profile = mkdtempSync(join(tmpdir(), "x-nix-services-"));
    let config_file: string | null = null;
    if (config !== null) {
      config_file = join(profile, "config.json");
      writeFileSync(config_file, JSON.stringify(config));
    }
    return { profile, config_file, config: { database: join(profile, "store.sqlite") }, announce } as unknown as HostContext;
  }

  it("starts the config's hosts, flakes and deployments, saying what it watches", async () => {
    fake_timers();
    const log = kept_log();
    const secret_file = join(mkdtempSync(join(tmpdir(), "x-nix-secret-")), "secret");
    writeFileSync(secret_file, "a webhook secret\n");
    const host_context = context({ hosts: [{ id: "web" }], flakes: [{ id: "infra", url: "github:example/infra" }], deployments: [{ id: "web-system", flake: "infra", host: "web" }] });
    // Option lists left under the state folder by an older version go.
    mkdirSync(join(host_context.profile, "options"));

    const services = await nix_services(host_context, { ...settings, webhook_secret_file: secret_file }, null, log);
    stop = services.stop;

    const world = services.own as NixWorld;
    expect(world.server_name).toBe("odin");
    expect(world.webhook).toBeDefined();
    expect([...world.poller.deployments.keys()]).toEqual(["web-system"]);
    expect([...world.poller.hosts.keys()]).toEqual(["web"]);
    expect(world.agents.has_own_agent).toBe(false);
    expect(existsSync(join(host_context.profile, "options"))).toBe(false);
    expect(existsSync(join(host_context.profile, "store.sqlite"))).toBe(true);
    expect(log.lines).toEqual([
      "info: The push webhook takes deliveries at /api/webhook",
      "warn: X_NIX_SERVER_KEY_FILE is not set, so agents can tell this server only by its TLS certificate",
      "info: Watching 1 hosts, 1 flakes, 1 deployments and 0 caches",
    ]);
  });

  it("warns that there is nothing to watch without a config file, and names the key agents check", async () => {
    fake_timers();
    const log = kept_log();
    const key_file = join(mkdtempSync(join(tmpdir(), "x-nix-key-")), "server");
    writeFileSync(key_file, generate_agent_key("x-nix-server").private_text, { mode: 0o600 });

    const services = await nix_services(context(null), settings, read_named_server_key(key_file), log);
    stop = services.stop;

    expect((services.own as NixWorld).webhook).toBeUndefined();
    expect(log.lines[0]).toMatch(/^warn: X_NIX_CONFIG is not set/);
    expect(log.lines[1]).toMatch(/^info: Agents that list this server's key check it by SHA256:/);
    expect(log.lines[2]).toBe("info: Watching 0 hosts, 0 flakes, 0 deployments and 0 caches");
  });

  it("tells the pages of changes at most once a second, and nothing once stopped", async () => {
    fake_timers();
    const announce = vi.fn<() => void>();
    const services = await nix_services(context(null, announce), settings, null, kept_log());
    const { store } = services.own as NixWorld;

    store.add_event("web", 1_800_000_000, "info", "one");
    store.add_event("web", 1_800_000_000, "info", "two");
    expect(announce).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1000);
    expect(announce).toHaveBeenCalledTimes(1);

    store.add_event("web", 1_800_000_000, "info", "three");
    await settle();
    await services.stop();
    vi.advanceTimersByTime(1000);
    expect(announce).toHaveBeenCalledTimes(1);
  });

  it("reads the config again on SIGHUP, applying what changes without a restart and naming what does not", async () => {
    fake_timers();
    const log = kept_log();
    const host_context = context({
      database: "/var/lib/x-nix/x-nix.sqlite",
      hosts: [{ id: "web" }], flakes: [{ id: "infra", url: "github:example/infra" }], deployments: [{ id: "web-system", flake: "infra", host: "web" }],
    });
    const services = await nix_services(host_context, settings, null, log);
    stop = services.stop;
    const world = services.own as NixWorld;
    const deployment = defined(world.poller.deployments.get("web-system"));
    log.lines.length = 0;

    writeFileSync(defined(host_context.config_file), JSON.stringify({
      database: "/srv/x-nix.sqlite",
      hosts: [{ id: "web" }, { id: "db" }], flakes: [{ id: "infra", url: "github:example/infra", interval: "2h" }],
      deployments: [{ id: "web-system", flake: "infra", host: "web", auto_switch: true }],
      fleet: { parallel: 2 }, provisioning: { ssh_key: "/etc/x-nix/ssh" },
    }));
    process.emit("SIGHUP");

    expect(deployment.settings.auto_switch).toBe(true);
    expect(defined(world.poller.flakes.get("infra")).settings.interval).toBe(7200);
    expect(world.fleet.settings.parallel).toBe(2);
    expect(log.lines).toEqual([
      "info: Read the config again and applied flake 'infra': interval; deployment 'web-system': auto_switch; fleet: parallel",
      "warn: These config changes take effect only after a restart: host added: db; provisioning: ssh_key; the base app's database",
    ]);

    writeFileSync(defined(host_context.config_file), "{ not json");
    expect(world.reload_config()).toBeNull();
    expect(defined(log.lines.at(-1))).toMatch(/^error: Kept the running config, as the config could not be read again: Could not read the config/);
    expect(deployment.settings.auto_switch).toBe(true);

    await settle();
    await services.stop();
    stop = null;
    log.lines.length = 0;
    process.emit("SIGHUP");
    expect(log.lines).toEqual([]);
  });

  it("has what names a flake evaluate and check afresh once it changes, naming the job that changed it", async () => {
    fake_timers();
    const host_context = context({
      hosts: [{ id: "web" }], flakes: [{ id: "infra", url: "github:example/infra" }],
      deployments: [{ id: "web-system", flake: "infra", host: "web", configuration: "web", auto_switch: true }],
      caches: [{ id: "fleet", flake: "infra", configurations: ["web"], cache_url: "https://cache.example/fleet", info_url: false }],
    });
    const services = await nix_services(host_context, settings, null, kept_log());
    stop = services.stop;
    const world = services.own as NixWorld;
    const flake = defined(world.poller.flakes.get("infra"));
    // The options the flake was made with, as the services wired them.
    const options = flake as unknown as {
      on_updated: (flake: unknown, job_id: number | null) => void; checked_attributes: (flake: unknown) => string[]; auto_switched_by: (flake: unknown) => string[];
    };

    options.on_updated(flake, 5);

    const deployment = defined(world.poller.deployments.get("web-system"));
    expect([deployment.force_eval, deployment.eval_cause]).toEqual([true, 5]);
    const cache = defined(world.poller.caches.get("fleet"));
    expect((cache as unknown as { check_cause: number | null }).check_cause).toBe(5);
    expect(options.checked_attributes(flake)).toEqual(expect.arrayContaining(["nixosConfigurations.\"web\".config.system.build.toplevel"]));
    expect(options.auto_switched_by(flake)).toEqual(["web-system"]);
  });

  it("answers a reload without a config file with nothing", async () => {
    fake_timers();
    const services = await nix_services(context(null), settings, null, kept_log());
    stop = services.stop;
    expect((services.own as NixWorld).reload_config()).toBeNull();
  });

  it("logs what it prunes past the retention through its log", async () => {
    fake_timers(1_800_000_000_000);
    const log = kept_log();
    const host_context = context(null);
    const services = await nix_services(host_context, { ...settings, history_retention_seconds: 86_400 }, null, log);
    stop = services.stop;
    const { store } = services.own as NixWorld;
    for (let index = 0; index < 101; index++) store.add_event("web", 1_700_000_000, "info", `old ${index}`);

    vi.advanceTimersByTime(60_000);

    expect(defined(log.lines.at(-1))).toBe("info: Pruned 0 jobs, 0 builds, 1 events and 0 fleet runs past the retention");
  });
});
