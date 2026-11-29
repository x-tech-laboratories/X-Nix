// Starts the page in a browser through X-App's base page, which signs in, follows the server's change feed and draws
// the shell around X-Nix's views.

import "./app.css";
import { render_app } from "@x-tech-laboratories/x-app/app/web/app_page";

import { nix_pages } from "./pages.tsx";

void render_app(nix_pages);
