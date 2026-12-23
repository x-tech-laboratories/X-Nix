// Reads flake references and the JSON `nix flake metadata` prints.

import { before, finite_number, split_once } from "../../shared/text.ts";
import type { InputRemote, LockedInput } from "../../shared/api_types.ts";
export type { InputRemote, LockedInput } from "../../shared/api_types.ts";

// ── References ───────────────────────────────────────────────────────────────

const local_schemes = ["path:", "git+file://", "file://"];

// The flake's filesystem path when it is a local checkout, whose lock file `nix flake update` can write.
export function local_path(flake: string): string | null {
  let reference = flake;
  const scheme = local_schemes.find((prefix) => reference.startsWith(prefix));
  if (scheme !== undefined) reference = reference.slice(scheme.length);
  else if (!reference.startsWith("/") && !reference.startsWith(".")) return null;
  const path = before(before(reference, "?"), "#");
  return path || null;
}

export interface GithubRepository {
  // The owner and name, such as "x-tech-laboratories/X-Nix".
  name: string;
  ssh_url: string;
  branch: string | null;
}

// The repository of a `github:owner/repo[/ref]` flake.
export function github_repository(flake: string): GithubRepository | null {
  if (!flake.startsWith("github:")) return null;
  const [path, query] = split_once(flake.slice("github:".length), "?");
  const parts = path.split("/");
  if (parts.length < 2 || !parts[0] || !parts[1]) return null;
  const ref = new URLSearchParams(query).get("ref") || parts.slice(2).join("/") || null;
  return { name: `${parts[0]}/${parts[1]}`, ssh_url: `git@github.com:${parts[0]}/${parts[1]}.git`, branch: ref };
}

// ── Pins ─────────────────────────────────────────────────────────────────────

// A pin is a full git commit hash or a tag name.
export function is_pin(pin: string): boolean {
  return /^[A-Za-z0-9_][A-Za-z0-9._/-]{0,127}$/.test(pin) && !pin.includes("..") && !pin.endsWith("/");
}

function is_commit(pin: string): boolean {
  return /^[0-9a-f]{40}$/.test(pin);
}

// The forge flake types whose path may carry a ref after the owner and repository.
const forge_schemes = ["github:", "gitlab:", "sourcehut:"];

// The flake reference fixed at a commit or tag, or null for a flake that cannot be pinned, such as a path: or a tarball.
export function pinned_flake(flake: string, pin: string): string | null {
  if (!is_pin(pin)) return null;
  const [base, query] = split_once(flake, "?");
  const params = new URLSearchParams(query);
  params.delete("ref");
  params.delete("rev");
  const forge = forge_schemes.find((scheme) => base.startsWith(scheme));
  if (forge !== undefined) {
    const parts = base.slice(forge.length).split("/");
    if (parts.length < 2 || !parts[0] || !parts[1]) return null;
    params.set(is_commit(pin) ? "rev" : "ref", pin);
    return `${forge}${parts[0]}/${parts[1]}?${params.toString()}`;
  }
  let git_base: string | null = null;
  if (base.startsWith("git+")) git_base = base;
  else if (base.startsWith("git://")) git_base = `git+${base}`;
  else if (base.startsWith("/")) git_base = `git+file://${base}`;
  else if (base.startsWith("file://")) git_base = `git+${base}`;
  if (git_base === null) return null;
  if (is_commit(pin)) {
    // A commit off the default branch is only fetched when every ref is.
    params.set("rev", pin);
    if (!params.has("allRefs")) params.set("allRefs", "1");
  } else {
    params.set("ref", pin.startsWith("refs/") ? pin : `refs/tags/${pin}`);
  }
  return `${git_base}?${params.toString()}`;
}

// ── Repositories ─────────────────────────────────────────────────────────────

const forge_hosts: Record<string, string> = { "github:": "github.com", "gitlab:": "gitlab.com", "sourcehut:": "git.sr.ht" };

// A repository URL as host and path, lowercased and without scheme, user, port or .git, so the forms a forge sends compare equal.
export function normalize_repository(url: string): string | null {
  let address = url.trim().replace(/^git\+/, "");
  // An scp-like address such as git@github.com:owner/repo.git.
  const scp = address.includes("://") ? null : /^(?:[^@/]+@)?([^:/]+):(.+)$/.exec(address);
  if (scp !== null) address = `ssh://${scp[1]}/${scp[2]}`;
  let parsed: URL;
  try {
    parsed = new URL(address);
  } catch {
    // Not a URL, so no repository a forge can name.
    return null;
  }
  if (parsed.protocol === "file:" || parsed.hostname === "") return null;
  const path = without_trailing_slashes(parsed.pathname).replace(/\.git$/, "").replace(/^\/+/, "");
  if (path === "") return null;
  return `${parsed.hostname}/${path}`.toLowerCase();
}

// The text without the slashes it ends in, in one pass however many there are.
export function without_trailing_slashes(path: string): string {
  let end = path.length;
  while (end > 0 && path[end - 1] === "/") end--;
  return path.slice(0, end);
}

export interface FlakeRepository {
  // The repository as normalize_repository gives it.
  repository: string;
  // The branch the flake follows, or null for the repository's default branch.
  branch: string | null;
}

// The remote repository and branch a flake follows, or null for a local flake or one that names no repository.
export function repository_of(flake: string): FlakeRepository | null {
  const [base, query] = split_once(flake, "?");
  const params = new URLSearchParams(query);
  const branch_of = (ref: string | null) => (ref === null || ref === "" || is_commit(ref) || ref.startsWith("refs/tags/") ? null : ref.replace(/^refs\/heads\//, ""));
  const forge = forge_schemes.find((scheme) => base.startsWith(scheme));
  if (forge !== undefined) {
    const parts = base.slice(forge.length).split("/");
    if (parts.length < 2 || !parts[0] || !parts[1]) return null;
    // Nix's flake parser overrides earlier query keys with later ones, so read the last occurrence.
    const host = params.getAll("host").at(-1) || forge_hosts[forge];
    const ref = params.getAll("ref").at(-1) ?? (parts.slice(2).join("/") || null);
    return { repository: `${host}/${parts[0]}/${parts[1]}`.toLowerCase(), branch: branch_of(ref) };
  }
  if (!base.startsWith("git+") || base.startsWith("git+file:")) return null;
  const repository = normalize_repository(base);
  return repository === null ? null : { repository, branch: branch_of(params.getAll("ref").at(-1) ?? null) };
}

// A flake revision cut to twelve characters, keeping the -dirty mark of a checkout with uncommitted changes.
export function short_revision(revision: string | null | undefined): string {
  if (!revision) return "—";
  const dash = revision.indexOf("-");
  return dash === -1 ? revision.slice(0, 12) : revision.slice(0, Math.min(dash, 12)) + revision.slice(dash);
}

// ── Metadata ─────────────────────────────────────────────────────────────────

export interface FlakeMetadata {
  revision: string | null;
  // The hash of the flake's source, which names a revision of a flake with no commit, such as a path: flake.
  nar_hash: string | null;
  last_modified_epoch: number | null;
  oldest_input: string | null;
  inputs_last_modified_epoch: number | null;
  // The flake's own inputs, as its lock holds them.
  inputs: LockedInput[];
}

export function parse_metadata(raw: string): FlakeMetadata | null {
  const data = as_object(parse_json(raw));
  if (data === null || Object.keys(data).length === 0) return null;
  const locked = as_object(data.locked) ?? {};
  const oldest = oldest_input(as_object(data.locks) ?? {});
  return {
    // An uncommitted local checkout has no `rev`, only a `dirtyRev`.
    revision: text(data.revision) ?? text(locked.rev) ?? text(locked.dirtyRev),
    nar_hash: text(locked.narHash) ?? text(data.narHash),
    last_modified_epoch: finite_number(data.lastModified) ?? finite_number(locked.lastModified),
    oldest_input: oldest.name,
    inputs_last_modified_epoch: oldest.epoch,
    inputs: root_inputs(as_object(data.locks) ?? {}),
  };
}

// The root's inputs in the lock, each with its locked source and revision, or the input it follows.
function root_inputs(locks: Record<string, unknown>): LockedInput[] {
  const nodes = as_object(locks.nodes) ?? {};
  const root = as_object(nodes[text(locks.root) ?? "root"]);
  const inputs = as_object(root?.inputs) ?? {};
  return Object.entries(inputs).map(([name, target]): LockedInput => {
    if (Array.isArray(target)) return { name, source: null, follows: target.join("/"), revision: null, last_modified_epoch: null, remote: null };
    const node = as_object(nodes[String(target)]);
    const locked = as_object(node?.locked) ?? {};
    const stamp = finite_number(locked.lastModified);
    return {
      name, source: source_of(locked), follows: null, revision: text(locked.rev), last_modified_epoch: stamp === null ? null : Math.floor(stamp),
      remote: remote_of(as_object(node?.original) ?? {}),
    };
  });
}

// The remote an input's original reference follows; one pinned to a commit, a path, a tarball or a registry name follows none.
function remote_of(original: Record<string, unknown>): InputRemote | null {
  if (text(original.rev) !== null) return null;
  const type = text(original.type);
  const ref = text(original.ref);
  const dir = text(original.dir);
  const owner = text(original.owner);
  const repo = text(original.repo);
  if (type === "github" || type === "gitlab" || type === "sourcehut") {
    if (owner === null || repo === null) return null;
    const host = text(original.host) ?? forge_hosts[`${type}:`];
    return { url: `https://${host}/${owner}/${repo}${type === "gitlab" ? ".git" : ""}`, ref, dir };
  }
  const url = text(original.url);
  if (type !== "git" || url === null || !/^(https?|ssh|git):\/\//.test(url)) return null;
  return { url: before(url, "?"), ref, dir };
}

// A reference fixing a locked input at the commit, as an update pins it to with `--override-input`: a forge input as
// owner/repo/commit on its own host, a Git one as its remote's URL with its ref and the commit; null for any other.
// Either keeps the directory the flake sits in, since nix reads flake.nix from the root of a reference that names none;
// a directory that would need escaping in a reference gets no pin, nor does a remote saved before X-Nix kept its
// directory, as it cannot say whether the flake sits at the root.
export function pin_reference(input: LockedInput, revision: string): string | null {
  if (!/^[0-9a-f]{40}$/.test(revision) || input.remote == null || input.remote.dir === undefined) return null;
  const dir = input.remote.dir;
  if (dir !== null && !/^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/.test(dir)) return null;
  const forge = /^(github|gitlab|sourcehut):([^/]+\/[^/]+)$/.exec(input.source ?? "");
  if (forge !== null) {
    const host = new URL(input.remote.url).host;
    const query = [dir === null ? null : `dir=${dir}`, host === forge_hosts[`${forge[1]}:`] ? null : `host=${host}`].filter((part) => part !== null);
    return `${forge[1]}:${forge[2]}/${revision}${query.length === 0 ? "" : `?${query.join("&")}`}`;
  }
  return `git+${input.remote.url}?${input.remote.ref === null ? "" : `ref=${encodeURIComponent(input.remote.ref)}&`}rev=${revision}${dir === null ? "" : `&dir=${dir}`}`;
}

// The refs to ask a remote for to learn where the ref points, a tag's peeled commit among them.
export function refs_to_ask(ref: string | null): string[] {
  if (ref === null) return ["HEAD"];
  if (ref.startsWith("refs/")) return [ref, `${ref}^{}`];
  return [`refs/heads/${ref}`, `refs/tags/${ref}`, `refs/tags/${ref}^{}`];
}

// The commit a ref points at among the heads a remote listed, a branch before a tag, or null when it lists none.
export function resolve_ref(ref: string | null, heads: Record<string, string>): string | null {
  const wanted = ref === null ? ["HEAD"] : ref.startsWith("refs/") ? [`${ref}^{}`, ref] : [`refs/heads/${ref}`, `refs/tags/${ref}^{}`, `refs/tags/${ref}`];
  for (const name of wanted) if (heads[name] !== undefined) return heads[name];
  return null;
}

// A locked input's source in the short form a flake reference takes.
function source_of(locked: Record<string, unknown>): string | null {
  const type = text(locked.type);
  if (type === "github" || type === "gitlab" || type === "sourcehut") return `${type}:${text(locked.owner) ?? "?"}/${text(locked.repo) ?? "?"}`;
  if (type === "path") return `path:${text(locked.path) ?? "?"}`;
  return text(locked.url) ?? type;
}

// The locked input updated least recently, which `nix flake update` would move furthest.
function oldest_input(locks: Record<string, unknown>): { name: string | null; epoch: number | null } {
  const nodes = as_object(locks.nodes);
  if (nodes === null) return { name: null, epoch: null };
  const root = text(locks.root) ?? "root";
  let oldest: { name: string | null; epoch: number | null } = { name: null, epoch: null };
  for (const [name, node] of Object.entries(nodes)) {
    if (name === root) continue;
    const stamp = finite_number(as_object(as_object(node)?.locked)?.lastModified);
    if (stamp !== null && (oldest.epoch === null || stamp < oldest.epoch)) oldest = { name, epoch: Math.floor(stamp) };
  }
  return oldest;
}

// ── Helpers ──────────────────────────────────────────────────────────────────

function parse_json(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    // Output that is not JSON reads as nothing.
    return null;
  }
}

function as_object(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function text(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

