// X-Nix's own sections under Settings → General: what the server runs, how AI clients reach it, its GitHub App and clearing the history. The base page adds
// the theme, Users and tokens, and the state database's backups.

import type { PageSettingsProps } from "@x-tech-laboratories/x-app/app/web/app_page";
import { Facts, SettingRow, type SettingsSection } from "@x-tech-laboratories/x-app/web/react/layout";
import { Loaded, use_resource } from "@x-tech-laboratories/x-app/web/react/states";
import { Age } from "@x-tech-laboratories/x-app/web/react/time";
import { confirm_dialog } from "@x-tech-laboratories/x-app/web/react/dialog";
import { toast } from "@x-tech-laboratories/x-app/web/react/toasts";
import { useState } from "react";
import { api, type GithubApp, type Health } from "../api.ts";
import { error_toast, live } from "./shared.tsx";

// ── Sections ─────────────────────────────────────────────────────────────────

function About() {
  const health = use_resource(() => api<Health>("/api/health"), []);

  return (
    <Loaded resource={health}>
      {(found) => <Facts rows={[["Version", found.version], ["Server", found.server_name], ["Started", <Age epoch={found.started_epoch} />]]} />}
    </Loaded>
  );
}

function AiClients() {
  return (
    <>
      <SettingRow label="MCP address" hint="Add this to an AI client as a streamable HTTP server.">
        <code>{`${window.location.origin}/api/mcp`}</code>
      </SettingRow>
      <SettingRow label="Token" hint="Send a token from your account as a Bearer header; a read-only token lets the client look but not act.">
        <a href="#/account">Make a token</a>
      </SettingRow>
    </>
  );
}

// X-Nix's GitHub App: connected from the environment or made here through GitHub's manifest flow, where it is
// installed, and whether its tokens read public repositories it is not installed on.
function GithubAppSection() {
  const github = use_resource(() => api<GithubApp>("/api/github/app"), [], live);
  return <Loaded resource={github}>{(found) => <GithubAppFacts app={found} />}</Loaded>;
}

// Posts the manifest to GitHub in this browser, so GitHub never needs to reach the server.
async function make_app(organization: string): Promise<void> {
  try {
    const { action, manifest } = await api<{ action: string; manifest: string }>("/api/github/app/manifest", "POST", { origin: window.location.origin, organization });
    const form = document.createElement("form");
    form.method = "post";
    form.action = action;
    const field = document.createElement("input");
    field.type = "hidden";
    field.name = "manifest";
    field.value = manifest;
    form.append(field);
    document.body.append(form);
    form.submit();
  } catch (error) {
    error_toast(error);
  }
}

function GithubAppFacts({ app }: { app: GithubApp }) {
  const [organization, set_organization] = useState("");
  if (!app.connected) {
    return (
      <>
        {app.error === null ? null : <p className="tone-bad" role="alert">{app.error}</p>}
        {app.source === "environment" ? null : (
          <SettingRow label="Make the App" hint="Opens GitHub to make a private App for X-Nix, then to install it on your repositories. Leave the organisation empty to make it under your own account. Admins only.">
            <input type="text" aria-label="Organisation" placeholder="Organisation (optional)" value={organization} onChange={(event) => set_organization(event.currentTarget.value)} />
            <button type="button" onClick={() => void make_app(organization.trim())}>Make GitHub App</button>
          </SettingRow>
        )}
      </>
    );
  }
  const found = app.app!;
  const disconnect = () => confirm_dialog({
    title: "Disconnect the GitHub App",
    message: `Forget ${found.name}? It stays on GitHub until you delete it there.`,
    confirm_label: "Disconnect",
    danger: true,
    run: async () => {
      try {
        await api("/api/github/app/disconnect", "POST");
        toast("GitHub App disconnected", { tone: "good" });
      } catch (error) {
        error_toast(error);
      }
    },
  });
  const read = app.public_read;
  return (
    <>
      <Facts
        rows={[
          ["App", <a href={found.html_url} target="_blank" rel="noreferrer">{found.name}</a>],
          ["From", app.source === "environment" ? "The server's environment (X_NIX_GITHUB_APP_ID)" : "Made on this page"],
          ["Installed on", app.installations.length === 0 ? "Nowhere yet" : app.installations.map((installation) => `${installation.account} (${installation.repository_selection === "all" ? "all repositories" : "selected repositories"})`).join(", ")],
          ["Public repositories", read === null ? "Not tried yet: install the App first" : (
            <span className={read.works ? undefined : "tone-warn"}>
              {read.works ? `Read with the App's token: ${read.detail}` : `Refused, so they are read anonymously with git ls-remote: ${read.detail}`} (<Age epoch={read.checked_epoch} />)
            </span>
          )],
        ]}
      />
      <SettingRow label="Install" hint="Add the App to another account or organisation, or choose its repositories.">
        <a href={found.install_url} target="_blank" rel="noreferrer">Install on GitHub</a>
      </SettingRow>
      {app.source === "page" ? (
        <SettingRow label="Disconnect" hint="Forgets the App here. Admins only.">
          <button type="button" className="danger" onClick={disconnect}>Disconnect</button>
        </SettingRow>
      ) : null}
    </>
  );
}

// What a clear answers: how many of each kind of history went.
interface Cleared {
  cleared: { jobs: number; builds: number; events: number; fleet_runs: number; samples: number };
}

function History() {
  const clear = () => confirm_dialog({
    title: "Clear the history",
    message:
      "Delete every finished job and its output, build, event, finished fleet run and chart sample? Running jobs, the jobs still in use, " +
      "installs, media, settings, readings and accounts are kept. This cannot be undone.",
    confirm_label: "Clear history",
    danger: true,
    run: async () => {
      try {
        const { cleared } = await api<Cleared>("/api/history/clear", "POST");
        toast(`History cleared: ${cleared.jobs} jobs, ${cleared.builds} builds, ${cleared.events} events, ${cleared.fleet_runs} fleet runs and ${cleared.samples} samples deleted.`, { tone: "good" });
      } catch (error) {
        error_toast(error);
      }
    },
  });
  return (
    <SettingRow label="Clear history" hint="Deletes all finished jobs, builds, events, fleet runs and chart samples at once. Admins only.">
      <button className="danger" onClick={clear}>Clear history</button>
    </SettingRow>
  );
}

export function general_sections(_props: PageSettingsProps): SettingsSection[] {
  return [
    { id: "about", heading: "About", content: <About /> },
    { id: "ai-clients", heading: "AI clients", hint: "X-Nix offers its calls as MCP tools, run as the signed-in user.", content: <AiClients /> },
    { id: "github", heading: "GitHub", hint: "X-Nix reaches GitHub as an App of its own, with tokens that last an hour, rather than a personal token.", content: <GithubAppSection /> },
    { id: "history", heading: "History", content: <History /> },
  ];
}
