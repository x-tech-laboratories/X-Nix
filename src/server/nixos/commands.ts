// The operations a deployment's and a flake's jobs ask an agent for: evaluation, build, switch, switch from cache, reboot,
// and the flake's update and the check of its inputs.

// ── Imports ──────────────────────────────────────────────────────────────────

import type { RunResult } from "../agents/agent.ts";
import type { DeploymentSettings, FlakeSettings } from "../config.ts";
import type { JobToken } from "../github_app.ts";
import {
  accepted_prefix, eval_mark, input_names, is_derivation, is_store_path, marker_words, type Argv, type BuildOperation, type CacheHoldsOperation, type EvaluateOperation, type GithubLandOperation, type GithubUpdateOperation, type Operation, type RemoteHeadsOperation,
  type Step, type TendPullRequestOperation, type TimedOperation, type UpdateCheck, type UpdatePullRequest,
} from "../../shared/operations.ts";
import { github_repository, local_path, refs_to_ask, type InputRemote } from "./flake.ts";
import { split_once } from "../../shared/text.ts";

export { eval_mark, is_store_path, timed_out_exit_code } from "../../shared/operations.ts";

// ── Settings ─────────────────────────────────────────────────────────────────

// How a flake's job reaches GitHub through the server's GitHub App, when it does: the run is handed a token on its stdin,
// never in the operation, which is the installation's on the flake's own repository when `repository`, and which nix
// fetches with when `nix`. Null leaves the flake's own access_tokens_file, github_app_id and push_ssh_key to it.
export type AppAccess = Pick<JobToken, "repository" | "nix">;

// Whether Update can write the flake's lock: a local checkout, or a github: flake it may push to, with its push_ssh_key
// or, with `app`, the server's GitHub App.
export function can_update(settings: FlakeSettings, app = false): boolean {
  return local_path(settings.url) !== null || pushes_to_github(settings, app);
}

export function pushes_to_github(settings: FlakeSettings, app = false): boolean {
  return local_path(settings.url) === null && github_repository(settings.url) !== null && (settings.push_ssh_key !== null || app);
}

export function nix(settings: Pick<DeploymentSettings, "nix_bin" | "nix_args">): Argv {
  return [settings.nix_bin, ...settings.nix_args];
}

// A remote ref is only seen freshly with --refresh; a local path is read from disk every time, and a ref fixed at a
// commit, as builds and switches take the commit last evaluated, never changes, so nix's copy of it is used as it is.
function refreshes(flake: string): boolean {
  return local_path(flake) === null && !fixed_at_commit(flake);
}

// Whether the reference names a full commit, as `?rev=` or a forge path's third part.
export function fixed_at_commit(flake: string): boolean {
  const [base, query] = split_once(flake, "?");
  if (/^[0-9a-f]{40}$/.test(new URLSearchParams(query).get("rev") ?? "")) return true;
  return /^(github|gitlab|sourcehut):[^/]+\/[^/]+\/[0-9a-f]{40}$/.test(base);
}

export function sudo(settings: Pick<DeploymentSettings, "require_sudo">): Argv {
  return settings.require_sudo ? ["sudo", "-n"] : [];
}

export function timed(seconds: number, operation: Operation): TimedOperation {
  return { kind: "timed", seconds, operation };
}

// ── Evaluation ───────────────────────────────────────────────────────────────

// drv, the toplevel's derivation, is printed only by agents that know it, and only once the evaluation succeeded.
const eval_parts = ["eval", "metadata", "drv"] as const;

// Evaluates the toplevel and reads the flake's metadata, all under eval_timeout; with `also`, other deployments'
// attributes are evaluated in the same pass first.
export function eval_operation(settings: DeploymentSettings, attribute: string | null, also: string[] = []): TimedOperation {
  const evaluate: EvaluateOperation = {
    kind: "evaluate", nix: nix(settings), flake: settings.flake, attribute, refresh: refreshes(settings.flake), ...(also.length > 0 ? { also } : {}),
  };
  return timed(settings.eval_timeout, evaluate);
}

// Splits a finished evaluation's output back into one result per command, reading only marker lines with the job's
// marker token unless its agent prints none; one never reported on fails with `missing`.
export function split_eval_output(output: string, missing: string, token: string | null): Record<(typeof eval_parts)[number], RunResult> {
  const sections = new Map<string, string[]>();
  const prefix = accepted_prefix(output, eval_mark, token);
  let current: string[] | null = null;
  for (const line of output.split("\n")) {
    const words = marker_words(line, prefix);
    if (words !== null) {
      current = [];
      sections.set(words, current);
    } else {
      current?.push(line);
    }
  }
  const text = (name: string, stream: string) => (sections.get(`${name} ${stream}`) ?? []).join("\n").trim();
  const results = {} as Record<(typeof eval_parts)[number], RunResult>;
  for (const name of eval_parts) {
    const code = text(name, "exit");
    results[name] = /^-?\d+$/.test(code)
      ? { exit_code: Number(code), stdout: text(name, "stdout"), stderr: text(name, "stderr") }
      : { exit_code: 1, stdout: "", stderr: missing };
  }
  return results;
}

// ── Flake ────────────────────────────────────────────────────────────────────

// Reads the flake's metadata and lock, fetching a remote flake afresh.
export function metadata_operation(settings: FlakeSettings, access: AppAccess | null = null): Operation {
  const refresh = refreshes(settings.url) ? ["--refresh"] : [];
  const read: Operation = { kind: "programs", steps: [{ argv: [...nix(settings), "flake", "metadata", "--json", "--no-write-lock-file", ...refresh, settings.url] }] };
  return access?.nix === true ? with_run_token(access, read) : with_access_tokens(settings, read);
}

// Has nix read the flake's access_tokens_file, so forges count its API calls against the account rather than the address;
// nix fetching with the server App's token reads no file.
function with_access_tokens(settings: Pick<FlakeSettings, "access_tokens_file">, operation: Operation, access: AppAccess | null = null): Operation {
  return settings.access_tokens_file === null || access?.nix === true ? operation : { kind: "nix_config", file: settings.access_tokens_file, operation };
}

// Has the run take the server App's token from its stdin, for nix and for the GitHub calls inside that ask for it.
function with_run_token(access: AppAccess, operation: Operation): Operation {
  return { kind: "github_token", nix: access.nix, operation };
}

// Whether the job needs the token on its stdin at all: when nix fetches with it, or the update pushes or opens its pull
// request with it.
export function wants_run_token(settings: FlakeSettings, access: AppAccess | null): access is AppAccess {
  return access !== null && (access.nix || (access.repository && pushes_to_github(settings, true)));
}

// Asks where each input's remote ref points, without fetching anything.
export function remote_heads_operation(remotes: InputRemote[]): RemoteHeadsOperation {
  return { kind: "remote_heads", remotes: remotes.map((remote) => ({ url: remote.url, refs: refs_to_ask(remote.ref) })) };
}

// The branch a github: flake's update lands on when it opens a pull request, and the branch it leaves a candidate on for
// the server's Builds; each update replaces it.
export const update_branch = "x-nix/flake-update";

// Whether a github: flake's update leaves its commit as a candidate for one Build per deployment before it lands, as
// check_update "build" asks: a local checkout has no commit the deployments' build hosts could fetch, so its update
// builds what it checks itself.
export function builds_candidate(settings: FlakeSettings, app = false): boolean {
  return settings.check_update === "build" && pushes_to_github(settings, app);
}

// Updates the inputs named, or every input of the lock when none is, refetching each branch it follows rather than
// trusting nix's cached lookup of it, which may be up to an hour old; with attributes to check, the new lock is written
// or pushed only once they pass. Stopped once it runs past `update_timeout`. With `access`, the run is handed the server
// App's token on its stdin. With `candidate`, a github: flake's update evaluates and leaves its commit on update_branch
// for the server's Builds rather than landing it; an older agent ignores that, builds as check_update "build" asked
// before, and lands. `pins` locks each input named there at a reference fixed at one commit rather than at its remote's
// head (wait_for_cache); a local checkout's unchecked update that pins goes through local_update with nothing to check,
// as an agent policy refuses `--override-input` in a program it runs.
export function update_operation(
  settings: FlakeSettings, attributes: string[] = [], inputs: string[] = [], access: AppAccess | null = null, candidate = false, pins: Record<string, string> = {},
): TimedOperation {
  const update = untimed_update_operation(settings, attributes, input_names(inputs), access, candidate, pins);
  return timed(settings.update_timeout, wants_run_token(settings, access) ? with_run_token(access, update) : update);
}

function untimed_update_operation(
  settings: FlakeSettings, attributes: string[], inputs: string[], access: AppAccess | null, candidate: boolean, pins: Record<string, string>,
): Operation {
  const pinned = Object.keys(pins).length > 0;
  const only = { ...(inputs.length === 0 ? {} : { inputs }), ...(pinned ? { pins } : {}) };
  const check: UpdateCheck | null = settings.check_update === "none" || attributes.length === 0 ? null : { attributes, build: settings.check_update === "build" };
  // sudo keeps NIX_CONFIG only when asked, so the access tokens reach nix running as root.
  const keep_nix_config = settings.require_sudo && (settings.access_tokens_file !== null || access?.nix === true);
  const app_pushes = access?.repository === true;
  if (!pushes_to_github(settings, app_pushes) && (check !== null || pinned)) {
    const checked = check ?? { attributes: [], build: false };
    return with_access_tokens(settings, { kind: "local_update", nix: nix(settings), path: local_path(settings.url)!, sudo: settings.require_sudo, keep_nix_config, check: checked, ...only }, access);
  }
  if (!pushes_to_github(settings, app_pushes)) {
    const argv = [...sudo(settings), ...(keep_nix_config ? ["--preserve-env=NIX_CONFIG"] : []), ...nix(settings), "flake", "update", ...inputs, "--flake", settings.url, "--refresh"];
    return with_access_tokens(settings, { kind: "programs", steps: [{ argv }] }, access);
  }
  return with_access_tokens(settings, {
    kind: "github_update", nix: nix(settings), ...github_remote(settings, app_pushes), message: settings.commit_message, check,
    pull_request: settings.land_update === "pull_request" ? update_pull_request(settings, app_pushes) : null,
    ...(candidate && check !== null ? { candidate: { branch: update_branch } } : {}),
    ...only,
  }, access);
}

// Where a github: flake's update or landing clones from and pushes to, and who its commits are by: the server App's
// installation on the repository pushes over HTTPS in place of the push_ssh_key.
function github_remote(settings: FlakeSettings, app_pushes: boolean): Pick<GithubUpdateOperation, "ssh_url" | "branch" | "ssh_key" | "https_url" | "author_name" | "author_email" | "signing_key"> {
  const repository = github_repository(settings.url)!;
  const [name, email] = split_once(settings.commit_author, "<");
  const remote = app_pushes ? { ssh_key: null, https_url: `https://github.com/${repository.name}.git` } : { ssh_key: settings.push_ssh_key! };
  return {
    ssh_url: repository.ssh_url, branch: repository.branch, ...remote,
    author_name: name.trim(), author_email: email.replace(/>\s*$/, "").trim(), signing_key: settings.commit_signing_key,
  };
}

// Lands the candidate commit an update left on update_branch, once its Builds passed, onto the branch the flake follows,
// as a github: flake's update with land_update "push" would have; with `access`, the run is handed the server App's token.
export function land_operation(settings: FlakeSettings, commit: string, access: AppAccess | null = null): TimedOperation {
  const app_pushes = access?.repository === true;
  const land: GithubLandOperation = { kind: "github_land", ...github_remote(settings, app_pushes), candidate: { branch: update_branch, commit } };
  return timed(settings.update_timeout, app_pushes ? with_run_token({ repository: true, nix: false }, land) : land);
}

// Where a github: flake's update pull request goes and what opens it: the run's token from the server App when
// `run_token`, else the flake's own github_app_id or access_tokens_file.
function update_pull_request(settings: FlakeSettings, run_token: boolean): UpdatePullRequest {
  return {
    repository: github_repository(settings.url)!.name, head: update_branch, token_file: settings.access_tokens_file, app: settings.github_app, merge: settings.merge_pull_request,
    ...(run_token ? { run_token: true } : {}),
  };
}

// Whether the flake's update pull request is one X-Nix merges itself, and so looks after until it does.
export function tends_pull_request(settings: FlakeSettings, app = false): boolean {
  return pushes_to_github(settings, app) && settings.land_update === "pull_request" && settings.merge_pull_request !== null;
}

// Looks after the flake's open update pull request: up to date with its base, set to merge, or closed once it fails;
// with none open, asks how the one last seen open, `watched`, ended. With the server App's installation on the
// repository, the run is handed its token on stdin and tends the pull request with it.
// A pull request held, as one whose candidate's Builds failed is, is looked after but not set to merge.
export function tend_pull_request_operation(settings: FlakeSettings, watched: number | null = null, access: AppAccess | null = null, held = false): Operation {
  const run_token = access?.repository === true;
  const request = update_pull_request(settings, run_token);
  const tend: TendPullRequestOperation = { kind: "tend_pull_request", pull_request: held ? { ...request, merge: null } : request, watched };
  return run_token ? with_run_token({ repository: true, nix: false }, tend) : tend;
}

// ── Build ────────────────────────────────────────────────────────────────────

// Makes nix print its activities as JSON lines, which the job turns back into log lines and counts of builds.
export const progress_args = ["--log-format", "internal-json", "-v"];

// nixos-rebuild hands the log format to every nix it runs, here, on build_host and for target_host; without -v, which
// would also print each command it runs, as nix's plan and activities need no more than its default level.
const rebuild_progress_args = ["--log-format", "internal-json"];

function progress(settings: Pick<DeploymentSettings, "build_progress">): string[] {
  return settings.build_progress ? progress_args : [];
}

// Realises the host's closure without activating it, so a later switch substitutes instead of building; given the system
// the last evaluation named, the agent builds its derivation rather than evaluating the flake again.
export function build_operation(
  settings: DeploymentSettings, attribute: string | null, evaluated: EvaluatedSystem | null = null, push_command: string | null = null,
): BuildOperation {
  return {
    kind: "build",
    nix: nix(settings),
    flake: settings.flake,
    attribute,
    args: [...progress(settings), ...settings.build_args],
    refresh: refreshes(settings.flake),
    // One link per deployment, so each build replaces the garbage-collector root the last one held.
    root_link: settings.build_root_dir === null ? null : `${settings.build_root_dir.replace(/\/+$/, "")}/${settings.id}`,
    cache_url: settings.cache_url,
    ...(evaluated === null ? {} : { target: evaluated.target, drv: evaluated.drv }),
    ...(push_command === null ? {} : { push_command }),
  };
}

// The system an evaluation named and the derivation that builds it, when the evaluating host named one.
export interface EvaluatedSystem {
  target: string;
  drv: string | null;
}

// ── Switch ───────────────────────────────────────────────────────────────────

// How nixos-rebuild applies the new system: now and at boot, only at boot, only now, or only saying what it would do.
export type SwitchMode = "switch" | "boot" | "test" | "dry-activate";

export const switch_modes: SwitchMode[] = ["switch", "boot", "test", "dry-activate"];

// The profile whose newest generation the host boots and runs.
export const system_profile = "/nix/var/nix/profiles/system";

// nixos-rebuild in the mode asked, inside switch_wrapper.
export function rebuild_steps(settings: DeploymentSettings, mode: SwitchMode): Step[] {
  const flake_reference = settings.configuration ? `${settings.flake}#${settings.configuration}` : settings.flake;
  const args = [
    ...(settings.build_host ? ["--build-host", settings.build_host] : []),
    ...(settings.target_host ? ["--target-host", settings.target_host] : []),
    ...(settings.build_progress ? rebuild_progress_args : []),
    ...settings.rebuild_args,
    ...(refreshes(settings.flake) ? ["--refresh"] : []),
  ];
  return [{ argv: [...settings.switch_wrapper, ...sudo(settings), settings.rebuild_bin, mode, "--flake", flake_reference, ...args] }];
}

// Builds the system nixos-rebuild then activates, so a guarded switch's watchdog times the activation alone; none when
// nixos-rebuild builds elsewhere, on build_host or for target_host, or names no configuration to build.
export function rebuild_build_steps(settings: DeploymentSettings): Step[] {
  if (settings.configuration === null || settings.build_host !== null || settings.target_host !== null) return [];
  const installable = `${settings.flake}#nixosConfigurations.${JSON.stringify(settings.configuration)}.config.system.build.toplevel`;
  const refresh = refreshes(settings.flake) ? ["--refresh"] : [];
  return [{ argv: [...settings.switch_wrapper, ...nix(settings), "build", "--no-link", ...progress(settings), ...settings.build_args, ...refresh, installable] }];
}

// Fetches the evaluated closure and activates it in the mode asked, so the host neither evaluates nor builds. The daemon
// fetches the closure from the host's substituters, the cache among them, taking from upstream what the cache left out;
// it substitutes for anyone, so only activation needs sudo.
export function cache_switch_steps(settings: DeploymentSettings, store_path: string, mode: SwitchMode, drv: string | null = null): Step[] {
  const steps: Step[] = [];
  // Only switch and boot make the closure the system profile's next generation, which the boot loader lists.
  if (mode === "switch" || mode === "boot") steps.push({ argv: [...sudo(settings), "nix-env", "-p", system_profile, "--set", store_path] });
  steps.push({ argv: [...sudo(settings), `${store_path}/bin/switch-to-configuration`, mode] });
  return [...cache_fetch_steps(settings, store_path, drv), ...steps.map((step) => ({ ...step, argv: [...settings.switch_wrapper, ...step.argv] }))];
}

// Fetches the closure and checks the host holds all of it, changing nothing the host runs. Given the derivation the
// evaluation named, it builds that, fetching what the host's substituters hold, without evaluating the flake.
export function cache_fetch_steps(settings: DeploymentSettings, store_path: string, drv: string | null = null): Step[] {
  if (!is_store_path(store_path)) throw new Error(`'${store_path}' is not a store path`);
  if (drv !== null && !is_derivation(drv)) throw new Error(`'${drv}' is not a derivation`);
  const realise = drv === null ? [store_path] : [...settings.build_args, `${drv}^*`];
  const steps: Step[] = [
    { argv: [...nix(settings), "build", "--no-link", ...progress(settings), ...realise] },
    { argv: [...nix(settings), "path-info", "--recursive", store_path], quiet: true },
  ];
  return steps.map((step) => ({ ...step, argv: [...settings.switch_wrapper, ...step.argv] }));
}

// post_switch, run as root under sudo, or null when there is none.
export function post_switch_argv(settings: DeploymentSettings): Argv | null {
  if (settings.post_switch === null) return null;
  return settings.require_sudo ? ["sudo", "-n", "/bin/sh", "-c", settings.post_switch] : ["/bin/sh", "-c", settings.post_switch];
}

// Fetches a cached closure onto the target host ahead of its switch, changing nothing the host runs.
export function prefetch_operation(settings: DeploymentSettings, store_path: string): Operation {
  return { kind: "programs", note: `Pre-fetching ${store_path} from the cache`, steps: cache_fetch_steps(settings, store_path) };
}

// Whether the cache holds the evaluated closure and the host can fetch all of it.
export function cache_holds_operation(settings: DeploymentSettings, store_path: string): CacheHoldsOperation {
  if (!is_store_path(store_path)) throw new Error(`'${store_path}' is not a store path`);
  return { kind: "cache_holds", nix: nix(settings), cache_url: settings.cache_url ?? "", store_path };
}

// ── Reboot ───────────────────────────────────────────────────────────────────

export function reboot_operation(settings: Pick<DeploymentSettings, "require_sudo">): Operation {
  return { kind: "programs", steps: [{ argv: [...sudo(settings), "systemctl", "reboot"] }] };
}
