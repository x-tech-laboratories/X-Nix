import { describe, expect, it } from "vitest";

import { needed } from "../src/server/auth.ts";

// ── Who may call what ────────────────────────────────────────────────────────

describe("needed", () => {
  it.each([
    ["GET", "/api/hosts", "/api/hosts", "any"],
    ["GET", "/api/hosts/a b", "/api/hosts/:name", "any"],
    ["GET", "/api/hosts/a%2Fb", "/api/hosts/:name", "any"],
    ["POST", "/api/hosts/host/refresh", "/api/hosts/:name/refresh", "operator"],
    ["POST", "/api/hosts/host/actions/reboot", "/api/hosts/:name/actions/:action", "operator"],
    ["POST", "/api/deployments/d/actions/switch", "/api/deployments/:id/actions/:action", "operator"],
    ["POST", "/api/deployments/d/rollback", "/api/deployments/:id/rollback", "operator"],
    ["POST", "/api/fleet/runs", "/api/fleet/runs", "operator"],
    ["POST", "/api/jobs/1/stop", "/api/jobs/:id/stop", "operator"],
    ["POST", "/api/deployments/d/pin", "/api/deployments/:id/pin", "admin"],
    ["POST", "/api/deployments/d/switch-attempts/clear", "/api/deployments/:id/switch-attempts/clear", "admin"],
    ["POST", "/api/provisioning/install", "/api/provisioning/install", "admin"],
    ["POST", "/api/provisioning/media", "/api/provisioning/media", "admin"],
    ["POST", "/api/provisioning/media/1/remove", "/api/provisioning/media/:id/remove", "admin"],
    ["POST", "/api/provisioning/agents/h/forget", "/api/provisioning/agents/:host/forget", "admin"],
    ["POST", "/api/fleet/freeze", "/api/fleet/freeze", "admin"],
    ["GET", "/api/github/app", "/api/github/app", "any"],
    ["POST", "/api/github/app/manifest", "/api/github/app/manifest", "admin"],
    ["POST", "/api/github/app/disconnect", "/api/github/app/disconnect", "admin"],
    ["GET", "/api/builds/1/products/0", "/api/builds/:id/products/:index", "admin"],
    ["HEAD", "/api/builds/1/products/0", "/api/builds/:id/products/:index", "admin"],
    ["GET", "/api/builds/1/products/0%2F", "/api/builds/:id/products/:index", "admin"],
    ["GET", "/api/provisioning/media/1/download", "/api/provisioning/media/:id/download", "admin"],
    ["GET", "/api/provisioning/media/a%2Fb/download", "/api/provisioning/media/:id/download", "admin"],
  ] as const)("asks %s %s, routed to %s, for %s", (method, path, route, role) => {
    expect(needed(method, path, route)).toEqual(role === "any" ? "any" : { role });
  });

  it("leaves the base app's own paths, such as MCP and the calls, to the base app", () => {
    expect(needed("POST", "/api/mcp", "/api/mcp")).toBeNull();
    expect(needed("POST", "/api/nix/get_job", "/api/nix/:method")).toBeNull();
    expect(needed("POST", "/api/no-such-route", null)).toBeNull();
  });

  it.each([
    ["GET", "/api/hosts/a/no-such-route", "any"],
    ["POST", "/api/hosts/a/no-such-route", "admin"],
    ["GET", "/api/builds/1/products/0", "admin"],
    ["GET", "/api/builds/1/products/0/", "admin"],
    ["GET", "/api/provisioning/media/1/download", "admin"],
    ["GET", "/api/builds/1/products%2F0", "admin"],
    ["GET", "/api/hosts/a%3Fb", "admin"],
  ] as const)("asks %s %s, which no route matched, for %s", (method, path, role) => {
    expect(needed(method, path, null)).toEqual(role === "any" ? "any" : { role: "admin" });
  });
});
