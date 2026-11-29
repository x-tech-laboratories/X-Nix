// X-Nix's own routes on the base app's server: the REST routes its page, its MCP tools and its route table run, the
// agents' socket, the push webhook and the health check, which the last three reach without signing in.

// ── Imports ──────────────────────────────────────────────────────────────────

import type { AppRoutes } from "@x-tech-laboratories/x-app/app/services";

import { register_nix_routes } from "./app.ts";
import { needed } from "./auth.ts";
import type { NixWorld } from "./services.ts";

// ── Routes ───────────────────────────────────────────────────────────────────

export const nix_routes: AppRoutes = {
  // An agent proves its host's key over its own socket, and a webhook its shared secret, rather than with a session.
  open_paths: ["/api/health", "/api/agent", "/api/webhook"],
  needed,
  register: (server, services) =>
    register_nix_routes(server, () => {
      const world = services().own as NixWorld | undefined;
      if (world === undefined) throw Object.assign(new Error("X-Nix is still starting; try again in a moment."), { statusCode: 503 });
      return world;
    }),
};
