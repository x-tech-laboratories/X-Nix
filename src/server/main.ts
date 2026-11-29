// The x-nix command: X-Nix's server on the base app, its deployments, agents and poller started by the services on the
// config the base reads, with its own REST routes beside the base's. A server key file that cannot be used stops it
// before it starts.

import { run_server } from "@x-tech-laboratories/x-app/app/server";

import { app } from "../app.ts";
import { nix_routes } from "./routes.ts";
import { nix_services, read_named_server_key, read_nix_settings } from "./services.ts";

const settings = read_nix_settings();
const server_key = read_named_server_key(settings.server_key_file);

await run_server(app, { web_folder: new URL("../../out/web", import.meta.url), services: (context) => nix_services(context, settings, server_key), routes: nix_routes, env: { X_NIX_DECLARED_FILE: "", ...process.env } });
