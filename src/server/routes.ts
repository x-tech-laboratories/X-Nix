// X-Nix's own routes on the base app's server: the REST routes its page, its MCP tools and its route table run, the
// agents' socket, the push webhook and the health and readiness checks, which the last four reach without signing in.

// ── Imports ──────────────────────────────────────────────────────────────────

import type { AppRoutes } from "@x-tech-laboratories/x-app/app/services";

import { register_nix_routes } from "./app.ts";
import { needed } from "./auth.ts";
import type { NixWorld } from "./services.ts";

// ── Routes ───────────────────────────────────────────────────────────────────

export const nix_routes: AppRoutes = {
  // An agent proves its host's key over its own socket, a webhook its shared secret and GitHub's return from making the
  // App the state it was handed, rather than with a session; the health and readiness checks say nothing about the fleet.
  open_paths: ["/api/health", "/api/ready", "/api/agent", "/api/webhook", "/api/github/app/created"],
  needed,
  register: (server, services) =>
    register_nix_routes(server, () => {
      const world = services().own as NixWorld | undefined;
      if (world === undefined) throw Object.assign(new Error("X-Nix is still starting; try again in a moment."), { statusCode: 503 });
      return world;
    }),
};
