// The host's own limits on what the server may have its agent evaluate, build and switch to, read from the file
// X_NIX_AGENT_POLICY_FILE names, which the agent module writes from `allowedFlakes` and `requireSignedCommits`.
//
// With `allowed_flakes`, every flake the agent evaluates, builds or switches from must start with one of them. With
// `require_signed_commits`, a system is activated only from a commit the agent itself fetched with Git and found signed
// by a key in `allowed_signers`. A store path a switch activates must be a system the agent evaluated itself from an
// allowed flake (and a signed commit, when those are required), recorded in `records`, or one of the host's own system
// generations; given the flake and attribute the system comes from, the agent evaluates it to find out.
//
// The agent checks every operation the server sends and every program those operations run. It does not change the
// sudo rules, so it binds X-Nix's own operations: an admin or a misconfigured server cannot point a host at another
// flake or an unsigned commit, but a compromised server process that runs programs as the agent's user can still use
// the sudo rules directly.

// ── Imports ──────────────────────────────────────────────────────────────────

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { is_store_path, type Argv, type Operation } from "../shared/operations.ts";
import { before, group } from "../shared/text.ts";
import type { Context } from "./programs.ts";

// ── Settings ─────────────────────────────────────────────────────────────────

export const policy_file_variable = "X_NIX_AGENT_POLICY_FILE";

// The exit status of an operation the policy refused, which sudo and nix never give.
export const policy_refused_exit_code = 77;

export interface Policy {
  // Flake reference prefixes; empty allows any flake.
  allowed_flakes: string[];
  require_signed_commits: boolean;
  // Git's allowed signers file the signatures are checked against.
  allowed_signers: string | null;
  // The file of systems and revisions the agent checked itself, kept between runs.
  records: string | null;
  git_bin: string;
}

export const no_policy: Policy = { allowed_flakes: [], require_signed_commits: false, allowed_signers: null, records: null, git_bin: "git" };

// Whether the policy limits anything.
export function is_active(policy: Policy): boolean {
  return policy.allowed_flakes.length > 0 || policy.require_signed_commits;
}

// The policy the module wrote, or none when it names no file. A file that cannot be read refuses everything, as a
// host that asked for a policy must not run without one.
export function read_policy(environment: NodeJS.ProcessEnv = process.env): Policy {
  const file = environment[policy_file_variable];
  if (!file) return no_policy;
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  } catch (error) {
    throw new Error(`Could not read this host's X-Nix agent policy from ${file}: ${(error as Error).message}`, { cause: error });
  }
  const allowed = Array.isArray(raw.allowed_flakes) ? raw.allowed_flakes.filter((entry): entry is string => typeof entry === "string" && entry !== "") : [];
  return {
    allowed_flakes: allowed,
    require_signed_commits: raw.require_signed_commits === true,
    allowed_signers: typeof raw.allowed_signers === "string" ? raw.allowed_signers : null,
    records: typeof raw.records === "string" ? raw.records : null,
    git_bin: typeof raw.git_bin === "string" ? raw.git_bin : "git",
  };
}

// ── Flakes ───────────────────────────────────────────────────────────────────

// The query parameters a reference may add to an allowed prefix: they pick a commit or a folder of the same repository.
// Any other, such as `host`, could fetch from somewhere else, so it must be part of the prefix itself.
const same_repository_parameters = new Set(["rev", "ref", "narHash", "lastModified", "revCount", "dir", "allRefs", "shallow", "submodules", "lfs"]);

// Why the flake reference is not allowed, or null when it is. A prefix that ends in `/`, `:` or `?` allows everything
// after it; any other allows the reference itself and the same repository with a path, query or fragment after it.
export function flake_refusal(reference: string, policy: Policy): string | null {
  if (policy.allowed_flakes.length === 0) return null;
  const base = before(reference, "#");
  const refuse = () => `This host only evaluates, builds and switches the flakes its X-Nix agent's allowedFlakes lists, and ${reference} is not one of them`;
  if (base.split("?").length > 2) return refuse();
  const [path = "", query = ""] = base.split("?", 2);
  if (/(^|\/)\.\.?(\/|$)/.test(path.replace(/^[a-z+]+:(\/\/)?/, ""))) return refuse();
  const params = new URLSearchParams(query);
  const keys = [...params.keys()];
  if (new Set(keys).size !== keys.length) return refuse();
  for (const prefix of policy.allowed_flakes) {
    if (base !== prefix && !base.startsWith(prefix)) continue;
    const rest = base.slice(prefix.length);
    if (rest !== "" && !/[/:?]$/.test(prefix) && !/^[/?]/.test(rest)) continue;
    const added = keys.filter((key) => !same_repository_parameters.has(key) && !prefix.includes(`${key}=`));
    if (added.length === 0) return null;
  }
  return refuse();
}

// The commit a reference is fixed at, or null for one that follows a branch or is not in Git.
export function revision_of(reference: string): string | null {
  const base = before(reference, "#");
  const [path = "", query = ""] = base.split("?", 2);
  const rev = new URLSearchParams(query).getAll("rev").at(-1) ?? null;
  if (rev !== null && /^[0-9a-f]{40}$/.test(rev)) return rev;
  return /^(github|gitlab|sourcehut):[^/]+\/[^/]+\/([0-9a-f]{40})$/.exec(path)?.[2] ?? null;
}

// The Git URL a reference's commits are fetched from, or null for a reference that is not a Git repository.
export function git_url_of(reference: string): string | null {
  const base = before(reference, "#");
  const [path = "", query = ""] = base.split("?", 2);
  const host = new URLSearchParams(query).getAll("host").at(-1) || null;
  const forge = /^(github|gitlab|sourcehut):([^/]+)\/([^/]+)/.exec(path);
  if (forge !== null) {
    const [, kind, owner, repository] = forge;
    const server = host ?? { github: "github.com", gitlab: "gitlab.com", sourcehut: "git.sr.ht" }[kind as "github" | "gitlab" | "sourcehut"];
    return kind === "sourcehut" ? `https://${server}/${owner}/${repository}` : `https://${server}/${owner}/${repository}.git`;
  }
  if (/^git\+(https|ssh|file|http):\/\//.test(path)) return path.slice("git+".length);
  return null;
}

// ── Records ──────────────────────────────────────────────────────────────────

// A system the agent evaluated itself: its derivation, the flake reference it came from and whether that commit was
// found signed.
export interface CheckedSystem {
  drv: string | null;
  flake: string;
  signed: boolean;
}

interface Records {
  systems: Record<string, CheckedSystem>;
  // Commits found signed by an allowed signer.
  revisions: string[];
}

// The most of each kind kept, newest last.
const records_kept = 500;

function read_records(policy: Policy): Records {
  if (policy.records === null) return { systems: {}, revisions: [] };
  try {
    const raw = JSON.parse(readFileSync(policy.records, "utf8")) as Partial<Records>;
    return { systems: raw.systems ?? {}, revisions: raw.revisions ?? [] };
  } catch (error) {
    // None yet is no records; a file that cannot be read starts them afresh, which only checks more, but is said in the
    // journal, as every system and commit vouched for before must be checked again.
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.warn(`Could not read the policy's records in ${policy.records}, so they start afresh: ${(error as Error).message}`);
    return { systems: {}, revisions: [] };
  }
}

function write_records(policy: Policy, change: (records: Records) => void): void {
  if (policy.records === null) return;
  const records = read_records(policy);
  change(records);
  const systems = Object.entries(records.systems).slice(-records_kept);
  const kept: Records = { systems: Object.fromEntries(systems), revisions: [...new Set(records.revisions)].slice(-records_kept) };
  mkdirSync(dirname(policy.records), { recursive: true, mode: 0o700 });
  const part = `${policy.records}.${process.pid}.part`;
  writeFileSync(part, JSON.stringify(kept), { mode: 0o600 });
  renameSync(part, policy.records);
}

// Notes a system the agent evaluated itself from an allowed flake.
export function record_system(policy: Policy, out: string, drv: string | null, flake: string, signed: boolean): void {
  if (!is_active(policy) || !is_store_path(out)) return;
  write_records(policy, (records) => {
    const was_signed = records.systems[out]?.signed ?? false;
    delete records.systems[out];
    records.systems[out] = { drv, flake, signed: signed || was_signed };
  });
}

export function checked_system(policy: Policy, out: string): CheckedSystem | null {
  return read_records(policy).systems[out] ?? null;
}

// Whether the derivation is that of a system the agent evaluated itself.
export function checked_derivation(policy: Policy, drv: string): boolean {
  return Object.values(read_records(policy).systems).some((system) => system.drv === drv);
}

function signed_revision(policy: Policy, revision: string): boolean {
  return read_records(policy).revisions.includes(revision);
}

// ── Signatures ───────────────────────────────────────────────────────────────

// Why a system may not be activated from this reference's commit, or null once that commit is found signed by an allowed
// signer. The commit is fetched with Git into a repository of the agent's own, and only its own signature is checked,
// as pull mode does.
export async function signature_refusal(context: Context, reference: string, policy: Policy): Promise<string | null> {
  if (!policy.require_signed_commits) return null;
  const revision = revision_of(reference);
  if (revision === null) return `This host only switches to signed commits, and ${reference} names no commit`;
  if (signed_revision(policy, revision)) return null;
  if (policy.allowed_signers === null) return "This host only switches to signed commits, but its X-Nix agent names no allowed signers";
  const url = git_url_of(reference);
  if (url === null) return `This host only switches to signed commits, and ${reference} is not a Git repository its agent can fetch the commit from`;
  const repository = join(dirname(policy.records ?? join(process.cwd(), "records")), "policy-git", createHash("sha256").update(url).digest("hex").slice(0, 16));
  const git = (args: string[]) => context.program(context, [policy.git_bin, ...args], { stdout: "keep", stderr: "keep" });
  if (!existsSync(join(repository, "HEAD"))) {
    mkdirSync(repository, { recursive: true, mode: 0o700 });
    const made = await git(["init", "--quiet", "--bare", repository]);
    if (made.exit_code !== 0) return `Could not make a Git repository to check ${revision}'s signature in: ${last_line(made)}`;
  }
  const fetched = await git(["-C", repository, "fetch", "--quiet", "--no-tags", "--depth", "1", "--", url, revision]);
  if (fetched.exit_code !== 0) return `Could not fetch commit ${revision} from ${url} to check its signature: ${last_line(fetched)}`;
  const verified = await git(["-C", repository, "-c", `gpg.ssh.allowedSignersFile=${policy.allowed_signers}`, "verify-commit", "--", revision]);
  if (verified.exit_code !== 0) return `Commit ${revision} is not signed by a key this host's X-Nix agent allows (${last_line(verified)})`;
  write_records(policy, (records) => records.revisions.push(revision));
  return null;
}

function last_line(result: { stdout: string; stderr: string; exit_code: number }): string {
  return (result.stderr || result.stdout).trim().split("\n").pop()?.slice(0, 300) || `status ${result.exit_code}`;
}

// ── Programs ─────────────────────────────────────────────────────────────────


// Options that evaluate something other than the flake named, or swap its inputs.
const substituting_long_options = ["--override-input", "--override-flake", "--inputs-from", "--expr", "--file"];
const safe_nix_options = new Set(["narinfo-cache-negative-ttl", "tarball-ttl"]);
const flake_subcommands = new Set(["metadata", "archive", "show", "check", "info", "prefetch", "lock", "update"]);

// The first option in argv that could substitute a flake, input or Nix setting, or null when none does.
function substituting_option_in(argv: Argv): string | null {
  for (const [index, arg] of argv.entries()) {
    if (substituting_long_options.some((flag) => arg === flag || arg.startsWith(`${flag}=`))) return arg;
    if (arg === "-f" || arg.startsWith("-f") || arg === "-E" || arg.startsWith("-E")) return arg;
    if (arg.startsWith("--option=")) return arg;
    if (arg === "--option" && !safe_nix_options.has(argv[index + 1] ?? "")) return arg;
  }
  return null;
}

// The flakes a program evaluates, builds or switches from: what follows `--flake`, `--flake=...`, bare flake arguments
// to `nix flake <subcommand>`, and every installable with a `#`.
export function flakes_in(argv: Argv): string[] {
  const flakes: string[] = [];
  const flake_index = argv.indexOf("flake");
  const is_flake_command = flake_index !== -1 && flake_subcommands.has(argv[flake_index + 1] ?? "");
  for (const [index, arg] of argv.entries()) {
    if (argv[index - 1] === "--flake") flakes.push(arg);
    else if (arg.startsWith("--flake=")) flakes.push(arg.slice("--flake=".length));
    else if (!arg.startsWith("-") && arg.includes("#") && !is_store_path(before(arg, "#")) && !arg.startsWith("/nix/store/")) flakes.push(arg);
    else if (
      is_flake_command && index > flake_index + 1 && !arg.startsWith("-") &&
      !argv[index - 1]?.startsWith("-") && !is_store_path(arg) && !arg.startsWith("/nix/store/")
    ) flakes.push(arg);
  }
  return flakes;
}

// The store path of a system a program activates as root: the one switch-to-configuration belongs to, or the one the
// system profile is set to.
export function activated_systems(argv: Argv): string[] {
  const systems: string[] = [];
  for (const [index, arg] of argv.entries()) {
    const normalized = arg.replace(/\/+/g, "/");
    const activation = /^(\/nix\/store\/[^/]+)\/bin\/switch-to-configuration$/.exec(normalized);
    if (activation !== null) systems.push(group(activation, 1));
    const next = argv[index + 1]?.replace(/\/+/g, "/");
    if (arg === "--set" && next?.startsWith("/nix/store/")) systems.push(next);
    if (arg.startsWith("--set=")) {
      const target = arg.slice("--set=".length).replace(/\/+/g, "/");
      if (target.startsWith("/nix/store/")) systems.push(target);
    }
  }
  return systems;
}

// The host's own system generations and running system, which a rollback may always go back to.
export function own_systems(profiles = "/nix/var/nix/profiles", running = "/run/current-system"): Set<string> {
  const systems = new Set<string>();
  const add = (path: string) => {
    try {
      systems.add(realpathSync(path));
    } catch {
      // Gone since it was listed.
    }
  };
  add(running);
  add("/run/booted-system");
  try {
    for (const name of readdirSync(profiles)) if (/^system-\d+-link$/.test(name)) add(join(profiles, name));
  } catch {
    // No system profiles here.
  }
  return systems;
}

// Why the program may not run under the policy, or null when it may: one that names a flake the policy leaves out,
// swaps a flake's inputs, switches with nixos-rebuild from a commit not found signed, or activates a system the agent
// has not checked.
export function program_refusal(argv: Argv, policy: Policy, own: () => Set<string> = own_systems): string | null {
  if (!is_active(policy)) return null;
  const names = argv.map((arg) => arg.split("/").pop() ?? "");
  // nix, and nixos-rebuild in any of its forms, such as nixos-rebuild-ng.
  if (names.some((name) => name === "nix" || name.startsWith("nixos-rebuild"))) {
    const option = substituting_option_in(argv);
    if (option !== null) return `This host's X-Nix agent policy refuses ${option}, which evaluates something other than the flake named`;
    for (const flake of flakes_in(argv)) {
      const refusal = flake_refusal(flake, policy);
      if (refusal !== null) return refusal;
    }
    if (policy.require_signed_commits && names.some((name) => name.startsWith("nixos-rebuild"))) {
      for (const flake of flakes_in(argv)) {
        const revision = revision_of(flake);
        if (revision === null || !signed_revision(policy, revision)) return `This host only switches to signed commits, and ${flake} is not a commit its agent found signed`;
      }
    }
  }
  for (const system of activated_systems(argv)) {
    const checked = checked_system(policy, system);
    if (checked !== null && (!policy.require_signed_commits || checked.signed)) continue;
    if (own().has(system)) continue;
    return `This host only activates systems its X-Nix agent evaluated itself from an allowed flake${policy.require_signed_commits ? " and a signed commit" : ""}, and ${system} is not one of them`;
  }
  return null;
}

// ── Operations ───────────────────────────────────────────────────────────────

// The flakes an operation names outside the programs it runs: those of operations that hand a flake to a tool the
// program check cannot read, such as nix-eval-jobs's expression, nixos-anywhere or a lock update's clone.
export function operation_flakes(operation: Operation): string[] {
  switch (operation.kind) {
    // An evaluation says why it refuses in its own marker lines, which the server reads.
    case "build":
      return [operation.flake];
    case "cache_check":
    case "cache_build":
    case "cache_push":
    case "cache_build_all":
      return [operation.cache.flake];
    case "install":
    case "media":
      return [operation.record.flake];
    case "github_update":
    case "github_land": {
      const repository = /^git@github\.com:([^/]+)\/(.+?)(\.git)?$/.exec(operation.ssh_url);
      return [repository === null ? operation.ssh_url : `github:${repository[1]}/${repository[2]}`];
    }
    case "local_update":
      return [operation.path.startsWith("/") ? `git+file://${operation.path}` : operation.path];
    case "tend_pull_request":
      return [`github:${operation.pull_request.repository}`];
    default:
      return [];
  }
}

// Why the operation may not run under the policy, or null when it may.
export function operation_refusal(operation: Operation, policy: Policy): string | null {
  if (policy.allowed_flakes.length === 0) return null;
  for (const flake of operation_flakes(operation)) {
    const refusal = flake_refusal(flake, policy);
    if (refusal === null) continue;
    // A local checkout may be listed by its path, as path: or as git+file://.
    if (operation.kind === "local_update" && [operation.path, `path:${operation.path}`].some((form) => flake_refusal(form, policy) === null)) continue;
    return refusal;
  }
  return null;
}

// Whether the operation's own programs are checked: a lock update evaluates a clone in a folder of its own, checked by
// its flake instead, and an install or install media hands its flake to another tool.
export function checks_programs(operation: Operation): boolean {
  return !["github_update", "github_land", "local_update", "install", "media"].includes(operation.kind);
}
