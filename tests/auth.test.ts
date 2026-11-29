import { describe, expect, it } from "vitest";

import { needed } from "../src/server/auth.ts";

// ── Who may call what ────────────────────────────────────────────────────────

describe("needed", () => {
  it.each([
    ["GET", "/api/hosts", "/api/hosts", "any"],
    ["GET", "/api/hosts/a b", "/api/hosts/:name", "any"],
    ["GET", "/api/hosts/a%2Fb", "/api/hosts/:name", "any"],
    ["POST", "/api/hosts/host/refresh", "/api/hosts/:name/refresh", "admin"],
    ["GET", "/api/builds/1/products/0", "/api/builds/:id/products/:index", "admin"],
    ["HEAD", "/api/builds/1/products/0", "/api/builds/:id/products/:index", "admin"],
    ["GET", "/api/builds/1/products/0%2F", "/api/builds/:id/products/:index", "admin"],
    ["GET", "/api/provisioning/media/1/download", "/api/provisioning/media/:id/download", "admin"],
    ["GET", "/api/provisioning/media/a%2Fb/download", "/api/provisioning/media/:id/download", "admin"],
  ] as const)("asks %s %s, routed to %s, for %s", (method, path, route, role) => {
    expect(needed(method, path, route)).toEqual(role === "any" ? "any" : { role: "admin" });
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
