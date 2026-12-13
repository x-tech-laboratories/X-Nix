import { describe, expect, it } from "vitest";

import { read_nix_settings, startup_notes } from "../src/server/services.ts";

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
});
