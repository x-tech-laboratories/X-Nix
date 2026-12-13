import { describe, expect, it } from "vitest";

import { parse_config, type Config } from "../src/server/config.ts";
import { apply_config, reload_notes } from "../src/server/reload.ts";

// ── Reloading the config ─────────────────────────────────────────────────────

// The running parts of a config, each holding its settings as a part of X-Nix does.
function live(config: Config) {
  const part = <Settings,>(settings: Settings) => ({ settings });
  return {
    hosts: config.hosts.map(part), flakes: config.flakes.map(part), deployments: config.deployments.map(part), caches: config.caches.map(part),
    fleet: { settings: config.fleet },
  };
}

const base = {
  hosts: [{ id: "web" }, { id: "db" }],
  flakes: [{ id: "infra", url: "github:example/infra" }],
  deployments: [{ id: "web-system", flake: "infra", host: "web" }],
  caches: [{ id: "attic", cache_url: "https://cache.example", configurations: ["web"] }],
};

describe("apply_config", () => {
  it("gives each running part its changed settings, and changes nothing unchanged", () => {
    const current = parse_config(base, "odin");
    const parts = live(current);
    const kept_flake = parts.flakes[0]!.settings;
    const raw = { ...base, deployments: [{ id: "web-system", flake: "infra", host: "web", auto_switch: true, tags: ["canary"] }], caches: [{ ...base.caches[0], interval: "2h" }] };

    const { outcome, changed } = apply_config(current, parse_config(raw, "odin"), parts, base, raw);

    expect(outcome).toEqual({ applied: ["deployment 'web-system': auto_switch, tags", "cache 'attic': interval"], restart: [] });
    expect(changed).toEqual([parts.deployments[0], parts.caches[0]]);
    expect(parts.deployments[0]!.settings.tags).toEqual(["canary"]);
    expect(parts.caches[0]!.settings.interval).toBe(7200);
    expect(parts.flakes[0]!.settings).toBe(kept_flake);
  });

  it("leaves for a restart what wires parts together or belongs to the base app", () => {
    const current = parse_config(base, "odin");
    const parts = live(current);
    const raw = {
      ...base, session_seconds: 60, hosts: [{ id: "web" }, { id: "db" }, { id: "edge" }], flakes: [],
      deployments: [{ id: "web-system", flake: "infra", host: "db", auto_switch: true }], notifications: [{ type: "ntfy", topic: "x-nix" }],
    };

    const { outcome, changed } = apply_config(current, parse_config({ ...raw, flakes: base.flakes }, "odin"), parts, base, raw);

    expect(changed).toEqual([]);
    expect(outcome.applied).toEqual([]);
    expect(outcome.restart).toEqual(["host added: edge", "deployment 'web-system': host", "notifications", "the base app's session_seconds"]);
    expect(parts.deployments[0]!.settings.host).toBe("web");
    expect(parts.deployments[0]!.settings.auto_switch).toBe(false);
  });

  it("names parts removed from the config for a restart", () => {
    const current = parse_config(base, "odin");
    const { outcome } = apply_config(current, parse_config({ ...base, caches: [] }, "odin"), live(current), base, { ...base, caches: [] });

    expect(outcome.restart).toEqual(["cache removed: attic"]);
  });
});

describe("reload_notes", () => {
  it("says what was applied and warns of what waits for a restart", () => {
    expect(reload_notes({ applied: [], restart: [] })).toEqual([{ level: "info", message: "Read the config again; nothing that applies without a restart changed" }]);
    expect(reload_notes({ applied: ["fleet: soak"], restart: ["notifications"] })).toEqual([
      { level: "info", message: "Read the config again and applied fleet: soak" },
      { level: "warn", message: "These config changes take effect only after a restart: notifications" },
    ]);
  });
});
