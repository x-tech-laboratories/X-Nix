// Who may use X-Nix's own routes, on the base app's sign-in: the users in the accounts file are admins, others are
// added under Settings → Users. A viewer reads everything but downloads. An operator also runs the day-to-day actions:
// refreshing, updating flakes, building, switching, rolling back, rebooting, waking, stopping jobs and fleet runs.
// Downloads, provisioning, pinning a deployment, clearing the lock of its automatic switch, freezing the fleet and everything the base app keeps to its highest
// role, such as users, tokens and settings, need an admin. The base app's own paths, such as MCP and the calls, follow
// its rules.

// ── Imports ──────────────────────────────────────────────────────────────────

import type { Need, Viewer } from "@x-tech-laboratories/x-app/server/account_sign_in";

// ── Settings ─────────────────────────────────────────────────────────────────

export { roles } from "../app.ts";

// The routes of downloads of build products and install media, which can hold secrets built into a system, and which wake a host.
const download_routes = new Set(["/api/builds/:id/products/:index", "/api/provisioning/media/:id/download"]);

// The routes that change what X-Nix itself is told to do, or reach a machine's disks, rather than run a day-to-day action.
const admin_routes = new Set([
  "/api/deployments/:id/pin", "/api/deployments/:id/switch-attempts/clear", "/api/provisioning/install", "/api/provisioning/media", "/api/provisioning/media/:id/remove",
  "/api/provisioning/agents/:host/forget", "/api/fleet/freeze", "/api/history/clear", "/api/github/app/manifest", "/api/github/app/disconnect",
]);

// Paths shaped like a download, for a request no route matched.
const download_shapes = [/^\/api\/builds\/[^/]+\/products\/[^/]+\/?$/, /^\/api\/provisioning\/media\/[^/]+\/download\/?$/];

// The starts of X-Nix's own routes; every other path is the base app's.
const own_starts = ["/api/agents", "/api/hosts", "/api/flakes", "/api/rollouts", "/api/deployments", "/api/fleet", "/api/caches", "/api/provisioning", "/api/jobs", "/api/samples", "/api/builds", "/api/metrics", "/api/history", "/api/github"];

const is_own = (path: string): boolean => own_starts.some((start) => path === start || path.startsWith(`${start}/`));

// Reading is open to every user, but for downloads; an action needs an operator, and a download or a change to what
// X-Nix is told to do an admin. The decision follows the matched route's pattern, and a request to X-Nix's paths no
// route matched needs an admin unless it plainly reads a path shaped like no download; any other path is left to the
// base app.
export function needed(method: string, path: string, route: string | null = null): Need | null {
  if (!is_own(route ?? path)) return null;
  if (route !== null) {
    if (download_routes.has(route) || admin_routes.has(route)) return { role: "admin" };
    return method === "GET" ? "any" : { role: "operator" };
  }
  if (method !== "GET" || path.includes("%") || download_shapes.some((shape) => shape.test(path))) return { role: "admin" };
  return "any";
}

// Who a job or fleet run was started by, as its history shows it: the signed-in user, marked when they used a token.
export function started_by(viewer: Viewer | null | undefined): string {
  if (!viewer) return "manual";
  return viewer.via === "token" ? `${viewer.name} (token)` : viewer.name;
}
