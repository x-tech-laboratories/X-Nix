// X-Nix's own sections under Settings → General: what the server runs and how AI clients reach it. The base page adds
// the theme, Users and tokens, and the state database's backups.

import type { PageSettingsProps } from "@x-tech-laboratories/x-app/app/web/app_page";
import { Facts, SettingRow, type SettingsSection } from "@x-tech-laboratories/x-app/web/react/layout";
import { Loaded, use_resource } from "@x-tech-laboratories/x-app/web/react/states";
import { Age } from "@x-tech-laboratories/x-app/web/react/time";
import { api, type Health } from "../api.ts";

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

export function general_sections(_props: PageSettingsProps): SettingsSection[] {
  return [
    { id: "about", heading: "About", content: <About /> },
    { id: "ai-clients", heading: "AI clients", hint: "X-Nix offers its calls as MCP tools, run as the signed-in user.", content: <AiClients /> },
  ];
}
