// X-Nix's own GitHub App, in place of personal tokens, on X-App's `server/github_app`: one App the server holds, either
// named by its environment (X_NIX_GITHUB_APP_ID and X_NIX_GITHUB_APP_KEY_FILE, for an App that already exists) or made
// from the page through GitHub's manifest flow, whose id and private key are then kept in the state folder beside the
// database. What is X-Nix's own lives here: the App it asks GitHub for, the token a flake's job is handed, and the
// comparison of two commits. Whether an installation token also reads public repositories the App is not installed on,
// such as nixpkgs, GitHub does not document, so the server tries it on nixpkgs and says what it found; where it is
// refused, reads fall back to anonymous `git ls-remote`.

// ── Imports ──────────────────────────────────────────────────────────────────

import {
  app_manifest as manifest_of, file_app_storage, GithubApp as XAppGithubApp, GithubAppError, repository_path, type GithubAppManifest,
} from "@x-tech-laboratories/x-app/server/github_app";

import type { Comparison } from "./revisions.ts";

// ── Shapes ───────────────────────────────────────────────────────────────────

export { app_jwt, GithubAppError, manifest_action, usable_origin, type GithubAppCredentials } from "@x-tech-laboratories/x-app/server/github_app";
export type { GithubAppView, GithubInstallation, PublicRead } from "../shared/api_types.ts";

// The token a flake's job is handed for one run: `repository` when it is the token of the App's installation on the
// flake's own repository, so it may push the lock and open the update's pull request; `nix` when nix may fetch every
// github.com input with it, because such a token reads public repositories outside the installation too.
export interface JobToken {
  token: string;
  repository: boolean;
  nix: boolean;
}

// One GitHub Actions run on a commit: its workflow's name and file, and how far it got.
export interface WorkflowRun {
  name: string;
  // The workflow file's path in the repository, such as .github/workflows/nix-cache.yml.
  path: string;
  // queued, in_progress, completed, waiting, requested or pending.
  status: string;
  // success, failure, cancelled, skipped and the like once completed, else null.
  conclusion: string | null;
  created_at: string;
}

export interface GithubAppOptions {
  // The App the environment names, or null.
  environment: { app_id: string; key_file: string } | null;
  // The folder the page-made App's files are kept in.
  state_directory: string;
  // The App's name when the page makes it.
  server_name: string;
  fetcher?: typeof fetch;
  now?: () => number;
}

// ── Manifest ─────────────────────────────────────────────────────────────────

// The App the page asks GitHub to make: allowed to read and write contents and pull requests (to push the flake's lock
// and open its update's pull request), to read checks, and to read Actions (the runs wait_for_cache waits for).
function x_nix_manifest(server_name: string): GithubAppManifest {
  return {
    name: `X-Nix ${server_name}`,
    redirect_path: "/api/github/app/created",
    setup_path: "/#/settings",
    permissions: { contents: "write", pull_requests: "write", checks: "read", actions: "read", metadata: "read" },
  };
}

export function app_manifest(server_name: string, origin: string): Record<string, unknown> {
  return manifest_of(x_nix_manifest(server_name), origin);
}

// ── App ──────────────────────────────────────────────────────────────────────

export class GithubApp extends XAppGithubApp {
  constructor(options: GithubAppOptions) {
    super({
      environment: options.environment,
      environment_name: "X_NIX_GITHUB_APP_ID",
      storage: file_app_storage(options.state_directory),
      manifest: x_nix_manifest(options.server_name),
      probe_repository: { owner: "NixOS", name: "nixpkgs" },
      ...(options.fetcher === undefined ? {} : { fetcher: options.fetcher }),
      ...(options.now === undefined ? {} : { now: options.now }),
    });
  }

  // The token a flake's job is handed, taken just before each run and lasting at least `lasting` seconds where GitHub
  // allows: the installation's on the flake's repository when the App is installed there, else, when installation tokens
  // read public repositories, any installation's for nix to fetch with; null when the server holds no App or neither
  // applies, so the flake's own settings are used as before.
  async job_token(repository: string | null, lasting?: number): Promise<JobToken | null> {
    if (!this.connected()) return null;
    const own = repository === null ? null : await this.installation_on(repository);
    const installations = await this.known_installations();
    const nix = (await this.public_read(installations))?.works === true;
    const chosen = own ?? (nix ? (installations[0]?.id ?? null) : null);
    if (chosen === null) return null;
    return { token: await this.installation_token(chosen, lasting), repository: own !== null, nix };
  }

  // How a head commit of a repository follows a base commit, as GitHub's compare says, or null when the server holds no
  // App or none of its tokens reaches the repository. Only the counts are read: one commit is asked for, so GitHub
  // sends back as little of the comparison as it can.
  async compare(repository: string, base: string, head: string): Promise<Comparison | null> {
    const token = await this.job_token(repository);
    if (token === null) return null;
    const path = `/repos/${repository_path(repository)}/compare/${encodeURIComponent(base)}...${encodeURIComponent(head)}?per_page=1`;
    const answer = await this.request<{ status: string; ahead_by: number; behind_by: number }>(path, { bearer: token.token });
    if (!["ahead", "behind", "identical", "diverged"].includes(answer.status)) throw new GithubAppError(`GitHub answered an unknown comparison status ${answer.status}`);
    return { status: answer.status as Comparison["status"], ahead_by: answer.ahead_by, behind_by: answer.behind_by };
  }

  // The GitHub Actions runs on a commit of a repository, newest first: asked with a token of the App when one reaches the
  // repository, else, or when GitHub refuses that token (an App made before it asked to read Actions), anonymously, which
  // answers for a public repository. Throws when GitHub answers neither.
  async workflow_runs(repository: string, commit: string): Promise<WorkflowRun[]> {
    const path = `/repos/${repository_path(repository)}/actions/runs?head_sha=${encodeURIComponent(commit)}&per_page=100`;
    const token = this.connected() ? await this.job_token(repository).catch(() => null) : null;
    if (token !== null) {
      try {
        return runs_of(await this.request<RunsAnswer>(path, { bearer: token.token }));
      } catch (error) {
        if (!(error instanceof GithubAppError)) throw error;
      }
    }
    return runs_of(await this.request<RunsAnswer>(path));
  }
}

interface RunsAnswer {
  workflow_runs?: { name?: unknown; path?: unknown; status?: unknown; conclusion?: unknown; created_at?: unknown }[];
}

function runs_of(answer: RunsAnswer): WorkflowRun[] {
  return (answer.workflow_runs ?? []).map((run) => ({
    name: typeof run.name === "string" ? run.name : "",
    path: typeof run.path === "string" ? run.path : "",
    status: typeof run.status === "string" ? run.status : "",
    conclusion: typeof run.conclusion === "string" ? run.conclusion : null,
    created_at: typeof run.created_at === "string" ? run.created_at : "",
  }));
}
