// X-Nix as the base app runs it: its name, port and files, its roles, and its REST routes as one route table, which
// the page, MCP and OpenAPI reach as calls. Its server is the only copy of its data, so nothing syncs.

// ── Imports ──────────────────────────────────────────────────────────────────

import { define_app } from "@x-tech-laboratories/x-app/app/define";

import package_json from "../package.json" with { type: "json" };
import { instructions, nix_api } from "./shared/nix_api.ts";

// Least to most able: a viewer reads, an operator also runs the day-to-day actions, an admin also changes what X-Nix
// is told to do and who may use it.
export const roles = ["viewer", "operator", "admin"] as const;

// ── App ──────────────────────────────────────────────────────────────────────

export const app = define_app({
  id: "x-nix",
  name: "X-Nix",
  env_prefix: "X_NIX",
  version: package_json.version,
  summary: "Serves the X-Nix portal and watches its deployments.",
  instructions,
  data_name: "deployment history",
  database_file: "x-nix.sqlite",
  backup_prefix: "x-nix",
  // Its older backups were named so.
  backup_suffix: ".sqlite",
  ports: { server: 7720, peer: 27721 },
  server_example: "https://nix.example.org",
  features: [],
  roles: [...roles],
  sync: false,
  // The token start X-Nix gave before it ran on the base app, so its tokens keep working.
  token_prefix: "xn",
  // Tokens the config declares under `tokens`, so another app's token, such as a monitor's, can live in a NixOS config.
  declared_tokens: { key: "tokens", scopes: { read: { role: "viewer", read_only: true } } },
  // Every call stays its own MCP tool, as the sessions that drive X-Nix call them by name.
  mcp_listing: "all",
  history_days: 0,
  security_headers: true,
  host_tables: { nix: { hosts: ["server"], network: "any", routes: true, api: nix_api } },
});
