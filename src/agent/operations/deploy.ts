// A deployment's own operations: evaluating the host's toplevel, building it, asking whether the cache holds it,
// comparing two closures, and updating a flake's lock: a local checkout's in place, or a github: flake's with a commit
// pushed back or opened as a pull request, each only once the new lock evaluates.

// ── Imports ──────────────────────────────────────────────────────────────────

import { createSign } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { dirname, join } from "node:path";

import {
  diff_mark, eval_mark, fresh_lookup, input_names, is_derivation, is_store_path, pin_args, show_argv, toplevel, unfetchable_exit_code, type BuildOperation, type CacheHoldsOperation,
  type ClosureDiffOperation, type EvaluateOperation, type GithubLandOperation, type GithubUpdateOperation, type GithubApp, type LocalUpdateOperation, type MergeMethod, type TendedPullRequest, type TendPullRequestOperation, type UpdateCandidate, type UpdateCheck, type UpdatePullRequest,
} from "../../shared/operations.ts";
import { marker, on_path, person_command, type Context } from "../programs.ts";
import { checked_derivation, flake_refusal, is_active, no_policy, policy_refused_exit_code, record_system, signature_refusal } from "../policy.ts";
import { read_text } from "./reads.ts";

// ── Evaluation ───────────────────────────────────────────────────────────────

// Reads the flake's metadata, then evaluates the toplevel, showing nix's progress live, and prints each one's stdout and
// exit status after marker lines, and the toplevel's derivation after its own; it fails when either did. A remote flake
// is fetched afresh once, by the metadata read, and the toplevel is evaluated from the locked reference that read names,
// so the revision reported is the one evaluated and the source is not fetched a second time. When the read fails, the
// evaluation fetches the flake afresh itself.
export async function evaluate(context: Context, operation: EvaluateOperation): Promise<number> {
  const mark = marker(context, eval_mark);
  const results: { name: string; exit_code: number; stdout: string }[] = [];
  const refresh = operation.refresh ? ["--refresh"] : [];
  const policy = context.policy ?? no_policy;
  // A flake or commit the host's policy leaves out is reported as the evaluation's error, so the page shows why.
  const refuse = (refusal: string) => {
    context.out.write(`\n${mark} eval stderr\n${refusal}\n`);
    for (const result of [...results, { name: "eval", exit_code: policy_refused_exit_code, stdout: "" }]) {
      context.out.write(`\n${mark} ${result.name} stdout\n${result.stdout}\n${mark} ${result.name} exit\n${result.exit_code}\n`);
    }
    return policy_refused_exit_code;
  };
  const refused = flake_refusal(operation.flake, policy);
  if (refused !== null) return refuse(refused);
  context.out.write(`\n${mark} metadata stderr\n`);
  const metadata = await context.program(context, [...operation.nix, "flake", "metadata", "--json", "--no-write-lock-file", ...refresh, operation.flake], { stdout: "keep" });
  results.push({ name: "metadata", ...metadata });
  // A host that only switches to signed commits evaluates a local flake at its locked commit too, so that commit is checked.
  const locks = operation.refresh || policy.require_signed_commits;
  const locked = locks && metadata.exit_code === 0 ? locked_url(metadata.stdout) : null;
  const flake = locked ?? operation.flake;
  if (policy.require_signed_commits) {
    const unsigned = await signature_refusal(context, flake, policy);
    if (unsigned !== null) return refuse(unsigned);
  }
  const args = locked === null ? refresh : [];
  const installable = toplevel(flake, operation.attribute ?? hostname());
  const also = (operation.also ?? []).map((attribute) => toplevel(flake, attribute));
  if (also.length > 0) {
    // One pass evaluates every system, sharing what they have in common, and fills the evaluation cache that this
    // deployment's own evaluation below and the others' next ones read. Its error output, which may be another
    // deployment's error, is kept apart from this one's.
    context.out.write(`\n${mark} shared stderr\n`);
    await context.program(context, [...operation.nix, "path-info", "--derivation", "--no-write-lock-file", ...args, installable, ...also], { stdout: "drop" });
  }
  context.out.write(`\n${mark} eval stderr\n`);
  const evaluated = await evaluate_toplevel(context, operation.nix, installable, args, "show");
  results.push({ name: "eval", ...evaluated });
  if (evaluated.drv !== null) results.push({ name: "drv", exit_code: 0, stdout: evaluated.drv });
  if (evaluated.exit_code === 0) record_system(policy, evaluated.stdout, evaluated.drv, flake, policy.require_signed_commits);
  for (const result of results) {
    context.out.write(`\n${mark} ${result.name} stdout\n${result.stdout}\n${mark} ${result.name} exit\n${result.exit_code}\n`);
  }
  return results.every((result) => result.exit_code === 0) ? 0 : 1;
}

export interface EvaluatedToplevel {
  exit_code: number;
  // The system's store path, or nothing when the evaluation failed.
  stdout: string;
  stderr: string;
  // The derivation that builds it, or null when the evaluation failed.
  drv: string | null;
}

// Evaluates a system's toplevel, answering its store path and derivation. `nix path-info --derivation` answers from nix's
// evaluation cache when this locked flake's toplevel was evaluated before, in a fraction of a second where `nix eval`
// would evaluate the whole system again, as it never reads that cache; the store path is then read from the derivation.
// A cached derivation since collected as garbage is evaluated again by nix itself.
export async function evaluate_toplevel(context: Context, nix: string[], installable: string, args: string[], stderr: "show" | "both" | "drop"): Promise<EvaluatedToplevel> {
  const derived = await context.program(context, [...nix, "path-info", "--derivation", "--no-write-lock-file", ...args, installable], { stdout: "keep", stderr });
  const drv = derived.stdout.trim().split("\n").pop()?.trim() ?? "";
  if (derived.exit_code !== 0 || !drv.endsWith(".drv")) {
    const stderr_text = derived.exit_code === 0 ? `${derived.stderr}nix path-info printed no derivation: ${derived.stdout.trim()}` : derived.stderr;
    return { exit_code: derived.exit_code || 1, stdout: "", stderr: stderr_text, drv: null };
  }
  const output = await context.program(context, [nix_store_of(nix), ...nix.slice(1), "--query", "--binding", "out", drv], { stdout: "keep", stderr });
  if (output.exit_code !== 0) return { exit_code: output.exit_code, stdout: "", stderr: `${derived.stderr}${output.stderr}`, drv: null };
  return { exit_code: 0, stdout: output.stdout.trim(), stderr: derived.stderr, drv };
}

// The nix-store installed beside this nix, or the one on the PATH when no nix is named.
export function nix_store_of(nix: string[]): string {
  return (nix[0] ?? "nix").replace(/nix$/, "nix-store");
}

// The locked reference `nix flake metadata --json` names, fixed at the revision it fetched, or null when it names none.
export function locked_url(metadata: string): string | null {
  try {
    const url: unknown = (JSON.parse(metadata) as { url?: unknown }).url;
    return typeof url === "string" && url !== "" ? url : null;
  } catch {
    // Metadata that is not JSON names no locked URL.
    return null;
  }
}

// ── Build ────────────────────────────────────────────────────────────────────

// Realises the host's closure without activating it, printing its store path; a closure missing here but already in the
// cache is not downloaded just to be rooted, and any failure of that check falls through to the build. Given the
// derivation the evaluation named, and holding it, the host builds that rather than evaluating the flake again.
export async function build(context: Context, operation: BuildOperation): Promise<number> {
  const refresh = operation.refresh ? ["--refresh"] : [];
  const target = toplevel(operation.flake, operation.attribute ?? hostname());
  if (operation.cache_url !== null) {
    let out = operation.target != null && is_store_path(operation.target) ? operation.target : null;
    out ??= (await evaluate_toplevel(context, operation.nix, target, refresh, "drop")).stdout || null;
    if (out !== null && is_store_path(out) && !(await has_path(context, operation.nix, out)) && (await has_path(context, operation.nix, out, operation.cache_url))) {
      context.out.write(`${out} is already in the cache; not building it\n`);
      return 0;
    }
  }
  // Under the host's policy only a derivation the agent evaluated itself stands in for the flake.
  const policy = context.policy ?? no_policy;
  const checked = (path: string) => !is_active(policy) || checked_derivation(policy, path);
  const drv = operation.drv != null && is_derivation(operation.drv) && checked(operation.drv) && (await has_path(context, operation.nix, operation.drv)) ? operation.drv : null;
  if (drv !== null) context.out.write(`Building ${drv}, the derivation the evaluation named, without evaluating the flake again\n`);
  if (operation.root_link !== null) mkdirSync(dirname(operation.root_link), { recursive: true });
  const link = operation.root_link === null ? ["--no-link"] : ["--out-link", operation.root_link];
  const argv = [...operation.nix, "build", ...link, "--print-out-paths", ...operation.args, ...(drv === null ? [...refresh, target] : [`${drv}^*`])];
  const built = await context.program(context, argv, { echo: true, stdout: "both" });
  if (built.exit_code !== 0 || operation.push_command == null) return built.exit_code;
  const out = built.stdout.trim().split("\n").reverse().find((line) => is_store_path(line.trim()))?.trim() ?? "";
  if (out === "") return 0;
  return (await context.program(context, person_command(`${operation.push_command} "$1"`).concat(["x-nix-push", out]), { echo: true })).exit_code;
}

// Whether a store holds the path: this host's own, or the one named.
async function has_path(context: Context, nix: string[], path: string, store: string | null = null): Promise<boolean> {
  const argv = [...nix, "path-info", ...(store === null ? [] : [...fresh_lookup, "--store", store]), path];
  return (await context.program(context, argv, { stdout: "drop", stderr: "drop" })).exit_code === 0;
}

// ── Cache ────────────────────────────────────────────────────────────────────

// Succeeds only when the cache holds the store path and the host can fetch every path of its closure. Caches such as
// Attic leave out what an upstream cache serves, so the closure is checked against the host's own substituters. The dry
// run succeeds even for a path nothing can fetch, so its output is read instead, and a closure the host cannot fetch
// gives its own status.
export async function cache_holds(context: Context, operation: CacheHoldsOperation): Promise<number> {
  if (!is_store_path(operation.store_path)) {
    context.err.write(`'${operation.store_path}' is not a store path`);
    return 2;
  }
  const held = await context.program(context, [...operation.nix, "path-info", ...fresh_lookup, "--store", operation.cache_url, operation.store_path], { stdout: "drop" });
  if (held.exit_code !== 0) return held.exit_code;
  const plan = await context.program(context, [...operation.nix, "build", "--dry-run", "--no-link", operation.store_path], { stdout: "keep", stderr: "keep" });
  if (plan.exit_code !== 0) return plan.exit_code;
  const text = `${plan.stdout}\n${plan.stderr}`;
  return text.includes("know how to build") || text.includes("will be built") ? unfetchable_exit_code : 0;
}

// ── Closure diff ─────────────────────────────────────────────────────────────

// Compares two system closures, printing each part after a marker line; a missing new closure is reported, not fetched.
export async function closure_diff(context: Context, operation: ClosureDiffOperation): Promise<number> {
  const { nix, from, to } = operation;
  const mark = (words: string) => context.out.write(`${marker(context, diff_mark)} ${words}\n`);
  if (!(await has_path(context, nix, to))) {
    mark("missing");
    return 0;
  }
  mark("closures");
  const changes = await context.program(context, [...nix, "store", "diff-closures", from, to], { stdout: "keep", stderr: "keep" });
  const text = `${changes.stdout}${changes.stderr}`;
  context.out.write(text.endsWith("\n") || text === "" ? text : `${text}\n`);
  if (changes.exit_code !== 0) mark(`failed ${changes.exit_code}`);
  mark("sizes");
  await context.program(context, [...nix, "path-info", "-S", "--json", from, to], { stderr: "drop" });
  context.out.write("\n");
  mark("derivations");
  // nix-diff only has something to add when the packages are the same, and needs both derivations in the store.
  if (changes.exit_code !== 0 || from === to || text.trim() !== "") return 0;
  if ((await on_path("nix-diff")) === null) {
    mark("note nix-diff is not installed on the host, so the derivations cannot be compared");
    return 0;
  }
  const deriver = async (path: string) => (await context.program(context, ["nix-store", "-q", "--deriver", path], { stdout: "keep", stderr: "drop" })).stdout.trim();
  const [from_drv, to_drv] = [await deriver(from), await deriver(to)];
  if (!from_drv || !to_drv || !existsSync(from_drv) || !existsSync(to_drv)) {
    mark("note The derivations of both closures are not in the host's store, so they cannot be compared");
    return 0;
  }
  const derivations = await context.program(context, ["nix-diff", "--color", "never", from_drv, to_drv], { stdout: "keep", stderr: "keep" });
  context.out.write(`${derivations.stdout}${derivations.stderr}`.slice(0, 200_000));
  return 0;
}

// ── Update ───────────────────────────────────────────────────────────────────

// Clones the flake's repository, updates its lock and pushes a commit back once the check passes, as the agent's user
// rather than root. With a candidate branch the check only evaluates, and the commit is left on that branch for the
// server to build before it lands (see leave_candidate).
export async function github_update(context: Context, operation: GithubUpdateOperation, fetcher: typeof fetch = fetch): Promise<number> {
  const remote = git_remote(context, operation);
  const candidate = operation.candidate ?? null;
  const check = operation.check == null ? null : candidate === null ? operation.check : { ...operation.check, build: false };
  if (remote === null) return 1;
  const folder = mkdtempSync(join(tmpdir(), "x-nix-update-"));
  const repository = join(folder, "repo");
  const git = (args: string[], options: { stdout?: "show" | "keep" } = {}) => context.program(context, ["git", ...args], { echo: true, env: remote.env, ...options });
  try {
    const branch = operation.branch === null ? [] : ["--branch", operation.branch];
    const cloned = await git(["clone", "--quiet", "--depth", "1", ...branch, remote.url, repository]);
    if (cloned.exit_code !== 0) return cloned.exit_code;
    const identity = ["-c", `user.name=${operation.author_name}`, "-c", `user.email=${operation.author_email}`];
    const signing = operation.signing_key == null ? [] : ["-c", "gpg.format=ssh", "-c", `user.signingkey=${operation.signing_key}`, "-c", "commit.gpgsign=true"];
    let message = operation.message;
    const commit = () => git(["-C", repository, ...identity, ...signing, "commit", "--quiet", "-m", message, "--", "flake.lock"]);
    // Updates the checkout's lock, checks it and commits it; "current" when no input moved.
    const update = async (): Promise<number | "current"> => {
      const updated = await context.program(context, [...operation.nix, "flake", "update", ...input_names(operation.inputs), ...pin_args(operation.pins), "--refresh", "--flake", repository], { echo: true, stdout: "both", stderr: "both" });
      if (updated.exit_code !== 0) return 1;
      const unchanged = await context.program(context, ["git", "-C", repository, "diff", "--quiet", "--", "flake.lock"]);
      if (unchanged.exit_code === 0) {
        context.out.write("Every input is already current\n");
        return "current";
      }
      if (check !== null && !(await check_lock(context, operation.nix, repository, [], check))) {
        context.out.write("The new lock was not pushed\n");
        return 1;
      }
      message = [operation.message, "", ...updated_inputs(updated)].join("\n");
      return (await commit()).exit_code;
    };
    const base = (await git(["-C", repository, "rev-parse", "HEAD"], { stdout: "keep" })).stdout.trim();
    const first = await update();
    if (first !== 0) return first === "current" ? 0 : first;
    if (candidate !== null) return await leave_candidate(context, operation.pull_request ?? null, candidate, repository, git, message, fetcher);
    if (operation.pull_request != null) return await land_as_pull_request(context, operation.pull_request, repository, git, message, fetcher);
    return await push_onto_tip(context, repository, git, base, commit, update);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

// Where the update clones from and pushes to, and the environment git reaches it with: over HTTPS with the run's GitHub
// token, or over SSH with the flake's key; null, said why, when the run lacks what it needs.
function git_remote(context: Context, operation: Pick<GithubUpdateOperation, "https_url" | "ssh_key" | "ssh_url">): { url: string; env: NodeJS.ProcessEnv } | null {
  if (operation.https_url != null) {
    if (context.github_token === undefined) {
      context.out.write("The update pushes with the server's GitHub token, but the run was handed none\n");
      return null;
    }
    return { url: operation.https_url, env: { ...process.env, ...https_token_env(process.env, context.github_token), GIT_TERMINAL_PROMPT: "0" } };
  }
  if (operation.ssh_key === null) {
    context.out.write("The update names no SSH key to push with\n");
    return null;
  }
  // Host keys come from the system known_hosts, so an unpinned github.com fails rather than being trusted.
  const ssh = ["ssh", "-i", operation.ssh_key, "-o", "IdentitiesOnly=yes", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes"];
  return { url: operation.ssh_url, env: { ...process.env, GIT_SSH_COMMAND: show_argv(ssh) } };
}

// Has git send the token to github.com in a header given through its environment, so the token is never an argument
// anyone on the host can list, never written into the clone's .git/config, and never part of a URL git prints.
export function https_token_env(env: NodeJS.ProcessEnv, token: string): Record<string, string> {
  const index = Number(env.GIT_CONFIG_COUNT ?? 0) || 0;
  const basic = Buffer.from(`x-access-token:${token}`).toString("base64");
  return {
    GIT_CONFIG_COUNT: String(index + 1),
    [`GIT_CONFIG_KEY_${index}`]: "http.https://github.com/.extraheader",
    [`GIT_CONFIG_VALUE_${index}`]: `Authorization: Basic ${basic}`,
  };
}

const push_attempts = 3;

// Pushes the update's commit. A push refused because the branch moved during the check is put on the branch's new tip
// and pushed again. When the branch's own lock is still the one the update started from, the checked lock replaces an
// unchanged lock, so the check still holds. When it changed, the update and its check run again on the new tip.
async function push_onto_tip(
  context: Context, repository: string, git: (args: string[], options?: { stdout?: "show" | "keep" }) => Promise<{ exit_code: number; stdout: string }>,
  base: string, commit: () => Promise<{ exit_code: number }>, update: () => Promise<number | "current">,
): Promise<number> {
  const branch = (await git(["-C", repository, "rev-parse", "--abbrev-ref", "HEAD"], { stdout: "keep" })).stdout.trim();
  for (let attempt = 1; ; attempt++) {
    const pushed = await git(["-C", repository, "push", "origin", "HEAD"]);
    if (pushed.exit_code === 0) break;
    if (attempt === push_attempts) return pushed.exit_code;
    const fetched = await git(["-C", repository, "fetch", "--quiet", "--depth", "1", "origin", branch]);
    if (fetched.exit_code !== 0) return fetched.exit_code;
    const locks = await git(["-C", repository, "rev-parse", `${base}:flake.lock`, "FETCH_HEAD:flake.lock"], { stdout: "keep" });
    const [started, now] = locks.stdout.trim().split("\n");
    if (locks.exit_code !== 0) return locks.exit_code;
    if (started !== now) {
      context.out.write(`${branch} moved and changed its lock during the update; updating its new tip again\n`);
      const reset = await git(["-C", repository, "reset", "--quiet", "--hard", "FETCH_HEAD"]);
      if (reset.exit_code !== 0) return reset.exit_code;
      base = (await git(["-C", repository, "rev-parse", "HEAD"], { stdout: "keep" })).stdout.trim();
      const redone = await update();
      if (redone !== 0) return redone === "current" ? 0 : redone;
      continue;
    }
    context.out.write(`${branch} moved during the update; putting the new lock on its new tip\n`);
    const checked = (await git(["-C", repository, "rev-parse", "HEAD"], { stdout: "keep" })).stdout.trim();
    for (const step of [["reset", "--quiet", "--hard", "FETCH_HEAD"], ["checkout", checked, "--", "flake.lock"]]) {
      const moved = await git(["-C", repository, ...step]);
      if (moved.exit_code !== 0) return moved.exit_code;
    }
    const recommitted = await commit();
    if (recommitted.exit_code !== 0) return recommitted.exit_code;
  }
  await git(["-C", repository, "log", "--oneline", "-1"]);
  return 0;
}

// Lands the candidate commit an update left on a branch, once the server's Builds of it passed: it is pushed onto the
// branch the flake follows when that branch has not moved since, else its lock is committed onto the branch's tip when
// that branch's own lock is still the one the candidate started from. Refused when the branch's lock changed, or when
// the candidate branch moved on to another commit. The candidate branch is deleted once the lock landed.
export async function github_land(context: Context, operation: GithubLandOperation): Promise<number> {
  const remote = git_remote(context, operation);
  if (remote === null) return 1;
  const say = (line: string) => context.out.write(`${line}\n`);
  const folder = mkdtempSync(join(tmpdir(), "x-nix-land-"));
  const repository = join(folder, "repo");
  const git: Git = (args, options = {}) => context.program(context, ["git", ...args], { echo: true, env: remote.env, ...options });
  const { branch: from, commit: candidate } = operation.candidate;
  try {
    const branch = operation.branch === null ? [] : ["--branch", operation.branch];
    const cloned = await git(["clone", "--quiet", "--depth", "1", ...branch, remote.url, repository]);
    if (cloned.exit_code !== 0) return cloned.exit_code;
    // The candidate and the commit it was made on, whose lock tells whether the branch's lock moved since.
    const fetched = await git(["-C", repository, "fetch", "--quiet", "--depth", "2", "origin", from]);
    if (fetched.exit_code !== 0) return fetched.exit_code;
    const held = (await git(["-C", repository, "rev-parse", "FETCH_HEAD", `${candidate}^`], { stdout: "keep" })).stdout.trim().split("\n");
    if (held[0] !== candidate || held[1] === undefined || !/^[0-9a-f]{40}$/.test(held[1])) {
      say(`${from} holds ${held[0] || "nothing"} now rather than the candidate ${candidate} whose Builds passed, so it does not land`);
      return 1;
    }
    const message = (await git(["-C", repository, "log", "-1", "--format=%B", candidate], { stdout: "keep" })).stdout.trim();
    const reset = await git(["-C", repository, "reset", "--quiet", "--hard", candidate]);
    if (reset.exit_code !== 0) return reset.exit_code;
    const identity = ["-c", `user.name=${operation.author_name}`, "-c", `user.email=${operation.author_email}`];
    const signing = operation.signing_key == null ? [] : ["-c", "gpg.format=ssh", "-c", `user.signingkey=${operation.signing_key}`, "-c", "commit.gpgsign=true"];
    const commit = () => git(["-C", repository, ...identity, ...signing, "commit", "--quiet", "-m", message, "--", "flake.lock"]);
    const moved = async () => {
      say("The branch changed its lock since the update, so the candidate does not land; the next update starts from the new lock");
      return 1;
    };
    const landed = await push_onto_tip(context, repository, git, held[1], commit, moved);
    if (landed !== 0) return landed;
    // A candidate branch left behind does no harm; the next update replaces it.
    const deleted = await git(["-C", repository, "push", "--quiet", "origin", "--delete", from]);
    say(`Landed the candidate's lock${deleted.exit_code === 0 ? `; deleted ${from}` : ""}`);
    return 0;
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

type Git = (args: string[], options?: { stdout?: "show" | "keep" }) => Promise<{ exit_code: number; stdout: string }>;

// Leaves the checked commit on the candidate branch for the server to build, naming it on its own line, without landing
// it: with a pull request, the pull request is opened or brought up to date from that branch but not set to merge, and
// an auto-merge left on it is turned off, so nothing merges before the server's Builds pass.
async function leave_candidate(
  context: Context, request: UpdatePullRequest | null, candidate: UpdateCandidate, repository: string, git: Git, message: string, fetcher: typeof fetch,
): Promise<number> {
  if (request !== null) return land_as_pull_request(context, { ...request, head: candidate.branch }, repository, git, message, fetcher, true);
  const pushed = await git(["-C", repository, "push", "--force", "origin", `HEAD:refs/heads/${candidate.branch}`]);
  if (pushed.exit_code !== 0) return pushed.exit_code;
  return name_candidate(context, repository, git, candidate.branch);
}

// Prints the line naming the candidate commit and the branch it was left on.
async function name_candidate(context: Context, repository: string, git: Git, branch: string): Promise<number> {
  const head = await git(["-C", repository, "rev-parse", "HEAD"], { stdout: "keep" });
  if (head.exit_code !== 0) return head.exit_code;
  context.out.write(`Candidate ${head.stdout.trim()} on ${branch}\n`);
  return 0;
}

// Pushes the update's commit to its own branch, replacing the last update there, and opens a pull request from it to
// the branch the flake follows, or brings the one already open up to date. A candidate (`hold`) is not set to merge,
// and an auto-merge already set on the open pull request is turned off before the new commit is pushed to it.
async function land_as_pull_request(
  context: Context, request: UpdatePullRequest, repository: string, git: Git, message: string, fetcher: typeof fetch, hold = false,
): Promise<number> {
  const say = (line: string) => context.out.write(`${line}\n`);
  const token = await pull_request_token(context, request, fetcher, say);
  if (token === null) return 1;
  const base = (await git(["-C", repository, "rev-parse", "--abbrev-ref", "HEAD"], { stdout: "keep" })).stdout.trim();

  const api = (path: string, init: { method?: string; body?: unknown } = {}) => fetcher(`https://api.github.com/repos/${request.repository}${path}`, {
    method: init.method ?? "GET",
    headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "content-type": "application/json" },
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  });
  const refused = async (answer: Response, what: string) => {
    say(`GitHub refused to ${what}: ${answer.status} ${(await answer.text()).slice(0, 300)}`);
    return 1;
  };
  const [title, ...rest] = message.split("\n");
  const words = { title, body: rest.join("\n").trim() };
  const owner = request.repository.split("/")[0];
  const open = await api(`/pulls?state=open&head=${encodeURIComponent(`${owner}:${request.head}`)}&base=${encodeURIComponent(base)}`);
  if (!open.ok) return refused(open, "list its pull requests");
  const [existing] = (await open.json()) as PullRequest[];
  if (hold && existing?.auto_merge != null && !(await stop_auto_merge(github_api(token, request.repository, fetcher), existing, say))) return 1;
  const pushed = await git(["-C", repository, "push", "--force", "origin", `HEAD:refs/heads/${request.head}`]);
  if (pushed.exit_code !== 0) return pushed.exit_code;
  let pull: PullRequest;
  if (existing !== undefined) {
    const edited = await api(`/pulls/${existing.number}`, { method: "PATCH", body: words });
    if (!edited.ok) return refused(edited, `update pull request #${existing.number}`);
    pull = existing;
    say(`Updated pull request ${pull.html_url}`);
  } else {
    const created = await api("/pulls", { method: "POST", body: { ...words, head: request.head, base } });
    if (!created.ok) return refused(created, "open the pull request");
    pull = (await created.json()) as PullRequest;
    say(`Opened pull request ${pull.html_url}`);
  }
  if (hold) return name_candidate(context, repository, git, request.head);
  if (request.merge == null) return 0;
  const set = await set_to_merge(github_api(token, request.repository, fetcher), pull.node_id, pull.number, request.merge, say);
  return set === "refused" ? 1 : 0;
}

// The token that opens and tends the pull request: the run's own, handed by the server's GitHub App, when it asks for
// it; else a GitHub App installation's when one is given, else the github.com token of the nix.conf; null, said why,
// when there is none.
async function pull_request_token(context: Context, request: UpdatePullRequest, fetcher: typeof fetch, say: (line: string) => void): Promise<string | null> {
  if (request.run_token === true) {
    if (context.github_token === undefined) say("The pull request is opened with the server's GitHub token, but the run was handed none");
    return context.github_token ?? null;
  }
  if (request.app != null) {
    const minted = await installation_token(request.app, request.repository, fetcher);
    if ("refusal" in minted) {
      say(`The GitHub App ${request.app.app_id} could not take a token for ${request.repository}, so the update cannot open a pull request: ${minted.refusal}`);
      return null;
    }
    return minted.token;
  }
  const token = request.token_file === null ? null : github_token(request.token_file);
  if (token === null) say(`${request.token_file ?? "No access_tokens_file"} holds no github.com access token, so the update cannot open a pull request`);
  return token;
}

interface GithubApi {
  rest: (path: string, init?: { method?: string; body?: unknown }) => Promise<Response>;
  graphql: (query: string, variables: Record<string, unknown>) => Promise<Response>;
}

function github_api(token: string, repository: string, fetcher: typeof fetch): GithubApi {
  const headers = { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "content-type": "application/json" };
  return {
    rest: (path, init = {}) => fetcher(`https://api.github.com/repos/${repository}${path}`, {
      method: init.method ?? "GET", headers, ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    }),
    graphql: (query, variables) => fetcher("https://api.github.com/graphql", { method: "POST", headers, body: JSON.stringify({ query, variables }) }),
  };
}

// Turns on the pull request's auto-merge. GitHub refuses it for a pull request with no required check left to wait
// for, which is merged at once instead.
async function set_to_merge(api: GithubApi, node_id: string, number: number, merge: MergeMethod, say: (line: string) => void): Promise<"waiting" | "merged" | "refused"> {
  const graphql = await api.graphql(
    "mutation($id: ID!, $method: PullRequestMergeMethod!) { enablePullRequestAutoMerge(input: { pullRequestId: $id, mergeMethod: $method }) { clientMutationId } }",
    { id: node_id, method: merge.toUpperCase() },
  );
  if (!graphql.ok) {
    say(`GitHub refused to set pull request #${number} to merge: ${graphql.status} ${(await graphql.text()).slice(0, 300)}`);
    return "refused";
  }
  const errors = ((await graphql.json()) as { errors?: { message: string }[] }).errors ?? [];
  if (errors.length === 0) {
    say(`Pull request #${number} will ${merge} once its required checks pass`);
    return "waiting";
  }
  if (!errors.some((error) => /clean status/i.test(error.message))) {
    say(`GitHub refused to set pull request #${number} to merge: ${errors.map((error) => error.message).join("; ").slice(0, 300)}`);
    return "refused";
  }
  const merged = await api.rest(`/pulls/${number}/merge`, { method: "PUT", body: { merge_method: merge } });
  if (!merged.ok) {
    say(`GitHub refused to merge pull request #${number}: ${merged.status} ${(await merged.text()).slice(0, 300)}`);
    return "refused";
  }
  say(`Merged pull request #${number} (${merge})`);
  return "merged";
}

// ── Pull request upkeep ──────────────────────────────────────────────────────

const open_pull_request_query = `query($owner: String!, $name: String!, $head: String!) {
  repository(owner: $owner, name: $name) {
    pullRequests(headRefName: $head, states: OPEN, first: 1) {
      nodes { id number url mergeStateStatus headRefOid autoMergeRequest { mergeMethod } commits(last: 1) { nodes { commit { statusCheckRollup { state } } } } }
    }
  }
}`;

interface OpenPullRequest {
  id: string;
  number: number;
  url: string;
  mergeStateStatus: string;
  headRefOid: string;
  autoMergeRequest: { mergeMethod: string } | null;
  commits: { nodes: { commit: { statusCheckRollup: { state: string } | null } }[] };
}

// Looks after the update's open pull request, printing what it did as one JSON line: closes it, with a comment saying
// why, once its checks fail or it conflicts with the base; brings its branch up to date when the base moved past it;
// and sets it to merge when it is not yet.
export async function tend_pull_request(context: Context, operation: TendPullRequestOperation, fetcher: typeof fetch = fetch): Promise<number> {
  const request = operation.pull_request;
  const say = (line: string) => context.err.write(`${line}\n`);
  const report = (tended: TendedPullRequest) => {
    context.out.write(`${JSON.stringify(tended)}\n`);
    return 0;
  };
  const token = await pull_request_token(context, request, fetcher, say);
  if (token === null) return 1;
  const api = github_api(token, request.repository, fetcher);
  const [owner, name] = request.repository.split("/");
  const found = await api.graphql(open_pull_request_query, { owner, name, head: request.head });
  const answer = found.ok ? ((await found.json()) as { data?: { repository?: { pullRequests: { nodes: OpenPullRequest[] } } }; errors?: { message: string }[] }) : null;
  const nodes = answer?.data?.repository?.pullRequests.nodes;
  if (nodes === undefined) {
    say(`GitHub did not list the open pull requests: ${found.status} ${answer?.errors?.map((error) => error.message).join("; ") ?? ""}`.trim());
    return 1;
  }
  const [pull] = nodes;
  const watched = operation.watched;
  if (pull === undefined && typeof watched === "number" && Number.isSafeInteger(watched) && watched > 0) return ended(api, watched, report, say);
  if (pull === undefined) return report({ action: "none", number: null, url: null, reason: null });
  const at = { number: pull.number, url: pull.url };
  const checks = pull.commits.nodes[0]?.commit.statusCheckRollup?.state ?? null;
  const problem = checks === "FAILURE" || checks === "ERROR" ? "its checks failed"
    : pull.mergeStateStatus === "DIRTY" ? `it conflicts with the base branch` : null;
  if (problem !== null) return close(api, pull.number, problem, say).then((closed) => (closed ? report({ action: "closed", ...at, reason: problem }) : 1));
  if (pull.mergeStateStatus === "BEHIND") {
    const updated = await api.rest(`/pulls/${pull.number}/update-branch`, { method: "PUT", body: { expected_head_sha: pull.headRefOid } });
    if (updated.ok) return report({ action: "updated", ...at, reason: "the base branch moved past it" });
    const why = `GitHub could not bring its branch up to date: ${updated.status} ${(await updated.text()).slice(0, 200)}`;
    if (updated.status !== 422) {
      say(why);
      return 1;
    }
    return close(api, pull.number, why, say).then((closed) => (closed ? report({ action: "closed", ...at, reason: why }) : 1));
  }
  if (request.merge != null && pull.autoMergeRequest === null) {
    const set = await set_to_merge(api, pull.id, pull.number, request.merge, say);
    if (set === "refused") return 1;
    return report({ action: set, ...at, reason: null });
  }
  return report({ action: "waiting", ...at, reason: null });
}

// Reports how the pull request X-Nix last saw open ended, once none is open: merged, or closed without merging.
async function ended(api: GithubApi, number: number, report: (tended: TendedPullRequest) => number, say: (line: string) => void): Promise<number> {
  const found = await api.rest(`/pulls/${number}`);
  if (!found.ok) {
    say(`GitHub did not show pull request #${number}: ${found.status} ${(await found.text()).slice(0, 300)}`);
    return 1;
  }
  const pull = (await found.json()) as { html_url: string; state: string; merged?: boolean; merged_at?: string | null };
  const at = { number, url: pull.html_url };
  if (pull.merged === true || (pull.merged_at ?? null) !== null) return report({ action: "merged", ...at, reason: null });
  // One reopened since the list was read is looked after on the next look.
  if (pull.state === "open") return report({ action: "waiting", ...at, reason: null });
  return report({ action: "unmerged", ...at, reason: "it was closed without merging" });
}

// Closes the pull request with a comment saying why; its branch stays, for the next update to replace.
async function close(api: GithubApi, number: number, reason: string, say: (line: string) => void): Promise<boolean> {
  await api.rest(`/issues/${number}/comments`, { method: "POST", body: { body: `X-Nix closed this pull request because ${reason}. The next update opens a new one.` } });
  const closed = await api.rest(`/pulls/${number}`, { method: "PATCH", body: { state: "closed" } });
  if (!closed.ok) say(`GitHub refused to close pull request #${number}: ${closed.status} ${(await closed.text()).slice(0, 300)}`);
  return closed.ok;
}

interface PullRequest {
  number: number;
  node_id: string;
  html_url: string;
  // The auto-merge set on it, or null when none is.
  auto_merge?: unknown;
}

// Turns off the auto-merge set on the pull request, so a candidate pushed to it waits for the server's Builds.
async function stop_auto_merge(api: GithubApi, pull: PullRequest, say: (line: string) => void): Promise<boolean> {
  const answer = await api.graphql(
    "mutation($id: ID!) { disablePullRequestAutoMerge(input: { pullRequestId: $id }) { clientMutationId } }", { id: pull.node_id },
  );
  const errors = answer.ok ? ((await answer.json()) as { errors?: { message: string }[] }).errors ?? [] : [{ message: `${answer.status} ${(await answer.text()).slice(0, 300)}` }];
  if (errors.length > 0) {
    say(`GitHub refused to turn off the auto-merge of pull request #${pull.number}: ${errors.map((error) => error.message).join("; ").slice(0, 300)}`);
    return false;
  }
  say(`Turned off the auto-merge of pull request #${pull.number} until the new lock's Builds pass`);
  return true;
}

// A token of the App's installation on the repository, good for an hour and for that repository alone: a JWT the App
// signs finds the installation, then takes the token.
async function installation_token(app: GithubApp, repository: string, fetcher: typeof fetch): Promise<{ token: string } | { refusal: string }> {
  const key = read_text(app.private_key_file);
  if (key === null) return { refusal: `${app.private_key_file} cannot be read` };
  let jwt: string;
  try {
    jwt = app_jwt(app.app_id, key);
  } catch (error) {
    return { refusal: `${app.private_key_file} holds no RSA private key (${(error as Error).message})` };
  }
  const call = (path: string, method = "GET", body?: unknown) => fetcher(`https://api.github.com${path}`, {
    method,
    headers: { authorization: `Bearer ${jwt}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const refusal = async (answer: Response, what: string) => ({ refusal: `${what}: ${answer.status} ${(await answer.text()).slice(0, 300)}` });
  const found = await call(`/repos/${repository}/installation`);
  if (!found.ok) return refusal(found, "GitHub found no installation of it there");
  const { id } = (await found.json()) as { id: number };
  const name = repository.split("/")[1];
  const taken = await call(`/app/installations/${id}/access_tokens`, "POST", { repositories: [name] });
  if (!taken.ok) return refusal(taken, `GitHub refused installation ${id} a token`);
  return { token: ((await taken.json()) as { token: string }).token };
}

// A JWT the App signs, back-dated a minute for clock drift and good for nine, under GitHub's ten-minute limit.
function app_jwt(app_id: string, private_key: string): string {
  const now = Math.floor(Date.now() / 1000);
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const unsigned = `${part({ alg: "RS256", typ: "JWT" })}.${part({ iat: now - 60, exp: now + 540, iss: app_id })}`;
  return `${unsigned}.${createSign("RSA-SHA256").update(unsigned).sign(private_key, "base64url")}`;
}

// The github.com token of a nix.conf's access-tokens, read only to call GitHub's API with; null when it has none.
function github_token(file: string): string | null {
  for (const line of (read_text(file) ?? "").split("\n")) {
    const tokens = /^\s*(?:extra-)?access-tokens\s*=(.*)$/.exec(line)?.[1] ?? "";
    for (const pair of tokens.trim().split(/\s+/)) {
      const split = pair.indexOf("=");
      if (split > 0 && pair.slice(0, split) === "github.com" && split < pair.length - 1) return pair.slice(split + 1);
    }
  }
  return null;
}

// Updates the checkout's lock into a spare file, checks it, and only then copies it over the checkout's own.
export async function local_update(context: Context, operation: LocalUpdateOperation): Promise<number> {
  const folder = mkdtempSync(join(tmpdir(), "x-nix-update-"));
  const new_lock = join(folder, "flake.lock");
  const lock = join(operation.path, "flake.lock");
  const sudo = operation.sudo ? ["sudo", "-n", ...(operation.keep_nix_config ? ["--preserve-env=NIX_CONFIG"] : [])] : [];
  try {
    const update = [...sudo, ...operation.nix, "flake", "update", ...input_names(operation.inputs), ...pin_args(operation.pins), "--flake", operation.path, "--refresh", "--output-lock-file", new_lock];
    const updated = await context.program(context, update, { echo: true, stdout: "both", stderr: "both" });
    if (updated.exit_code !== 0) return 1;
    const written = read_text(new_lock);
    if (written === null) {
      context.out.write(`nix wrote no lock to ${new_lock}\n`);
      return 1;
    }
    if (written === read_text(lock)) {
      context.out.write("Every input is already current\n");
      return 0;
    }
    if (!(await check_lock(context, operation.nix, operation.path, ["--reference-lock-file", new_lock], operation.check))) {
      context.out.write("The lock was left as it was\n");
      return 1;
    }
    const copied = await context.program(context, [...(operation.sudo ? ["sudo", "-n"] : []), "cp", "--remove-destination", "-T", new_lock, lock], { echo: true });
    if (copied.exit_code !== 0) return copied.exit_code;
    context.out.write(`Wrote ${lock}\n`);
    return 0;
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

// Evaluates or builds each attribute against the new lock, going on past a failure so the log names every one that broke.
async function check_lock(context: Context, nix: string[], flake: string, lock_args: string[], check: UpdateCheck): Promise<boolean> {
  const failed: string[] = [];
  for (const attribute of check.attributes) {
    context.out.write(`${check.build ? "Building" : "Evaluating"} ${attribute} with the new lock\n`);
    const argv = check.build
      ? [...nix, "build", "--no-link", "--no-write-lock-file", ...lock_args, `${flake}#${attribute}`]
      : [...nix, "eval", "--raw", "--no-write-lock-file", ...lock_args, `${flake}#${attribute}.drvPath`];
    const result = await context.program(context, argv, { echo: true, stdout: check.build ? "show" : "drop" });
    if (result.exit_code !== 0) failed.push(attribute);
  }
  if (failed.length > 0) context.out.write(`The new lock breaks ${failed.join(", ")}\n`);
  return failed.length === 0;
}

// The inputs nix said it moved, one line each.
function updated_inputs(updated: { stdout: string; stderr: string }): string[] {
  return [...`${updated.stdout}\n${updated.stderr}`.matchAll(/Updated input '([^']*)'/g)].map((match) => `- ${match[1]}`);
}
