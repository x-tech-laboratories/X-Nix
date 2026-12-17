// Who may use X-Nix's own routes, on the base app's sign-in: an install has one owner, who signs in with the password
// in the accounts file and may do everything. A read-only token, such as one the config declares with the `read`
// scope, reads everything but downloads, which can hold secrets built into a system; the base app refuses it every
// change. The base app's own paths, such as MCP and the calls, follow its rules.

// ── Imports ──────────────────────────────────────────────────────────────────

import type { Viewer } from "@x-tech-laboratories/x-app/server/account_sign_in";

// ── Access ───────────────────────────────────────────────────────────────────

// Whether a download of build products or install media is refused to this caller: a read-only one may not.
export function refuses_download(viewer: Viewer | null | undefined): boolean {
  return viewer?.read_only === true;
}

export const read_only_download_text = "A read-only token cannot download build products or install media.";

// Who a job or fleet run was started by, as its history shows it: the owner, marked when they used a token, or the
// config's token by its name.
export function started_by(viewer: Viewer | null | undefined): string {
  if (!viewer) return "manual";
  if (viewer.declared) return `${viewer.declared.name} (token)`;
  return viewer.via === "token" ? "the owner (token)" : "the owner";
}
