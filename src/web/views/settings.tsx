// X-Nix's own sections under Settings → General: what the server runs, how AI clients reach it, its GitHub App and clearing the history. The base page adds
// the theme, Users and tokens, and the state database's backups.

import type { PageSettingsProps } from "@x-tech-laboratories/x-app/app/web/app_page";
import { Facts, SettingRow, type SettingsSection } from "@x-tech-laboratories/x-app/web/react/layout";
import { Loaded, use_resource } from "@x-tech-laboratories/x-app/web/react/states";
import { Age } from "@x-tech-laboratories/x-app/web/react/time";
import { confirm_dialog } from "@x-tech-laboratories/x-app/web/react/dialog";
import { GithubAppSettings } from "@x-tech-laboratories/x-app/web/react/github_app_settings";
import type { ManifestStart } from "@x-tech-laboratories/x-app/github_app_protocol";
import { toast } from "@x-tech-laboratories/x-app/web/react/toasts";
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
// installed, and whether its tokens read public repositories it is not installed on, drawn by X-App's section.
function GithubAppSection() {
  const github = use_resource(() => api<GithubApp>("/api/github/app"), [], live);
  return (
    <Loaded resource={github}>
      {(found) => (
        <GithubAppSettings
          app={found}
          start={(origin, organization) => api<ManifestStart>("/api/github/app/manifest", "POST", { origin, organization: organization ?? "" })}
          disconnect={async () => void (await api("/api/github/app/disconnect", "POST"))}
          app_name="X-Nix"
          environment_name="X_NIX_GITHUB_APP_ID"
          probes_public_read
          public_read_refused="so they are read anonymously with git ls-remote"
        />
      )}
    </Loaded>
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
