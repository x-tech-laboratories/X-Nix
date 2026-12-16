// The cheap reads of a host, each printing its facts as one JSON value: the running system, the Nix store and its
// garbage collection, a cache server's storage, the system profile's generations, a build's products, and where remote refs point.

// ── Imports ──────────────────────────────────────────────────────────────────

import { lstatSync, readFileSync, readdirSync, readlinkSync, realpathSync, statSync, statfsSync } from "node:fs";
import { open, opendir } from "node:fs/promises";
import { hostname } from "node:os";
import { basename, resolve } from "node:path";

import { boot_parts, generation_of, type BuildProduct, type GcFields, type Generation, type ProbeFields, type Profile } from "../../shared/facts.ts";
import {
  is_store_path,
  type CacheStorageFacts, type CacheStorageOperation, type LocateOperation, type PieceOperation, type ProductsOperation, type RemoteHeads, type RemoteHeadsOperation, type StoreProbeOperation, type UnitRun,
} from "../../shared/operations.ts";
import type { Context } from "../programs.ts";

// ── Files ────────────────────────────────────────────────────────────────────

const system_profile = "/nix/var/nix/profiles/system";
const profiles_folder = "/nix/var/nix/profiles";

// Where a link finally leads, or null when it leads nowhere.
export function real(path: string): string | null {
  try {
    return realpathSync(path);
  } catch {
    // A link that leads nowhere.
    return null;
  }
}

// What a link points at, as written.
export function link_target(path: string): string | null {
  try {
    return readlinkSync(path);
  } catch {
    // No link there.
    return null;
  }
}

// When a link itself was made or last changed, in seconds.
function link_epoch(path: string): number | null {
  try {
    return Math.floor(lstatSync(path).mtimeMs / 1000);
  } catch {
    // No link there.
    return null;
  }
}

// The file's text, or null when it cannot be read.
export function read_text(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    // Missing or unreadable, which the caller reports.
    return null;
  }
}

// The file's text without surrounding white space, or null when it cannot be read or holds none.
function read_trimmed(path: string): string | null {
  return read_text(path)?.trim() || null;
}

function is_link(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    // Nothing there is no link.
    return false;
  }
}

function entries(folder: string): string[] {
  try {
    return readdirSync(folder);
  } catch {
    // A folder missing or unreadable has nothing to list.
    return [];
  }
}

function print(context: Context, value: unknown): number {
  context.out.write(JSON.stringify(value));
  return 0;
}

// ── Probe ────────────────────────────────────────────────────────────────────

export async function probe(context: Context): Promise<number> {
  const profile_link = link_target(system_profile);
  const fields: ProbeFields = {
    hostname: hostname(),
    current: real("/run/current-system"),
    booted: real("/run/booted-system"),
    switched_epoch: link_epoch("/run/current-system"),
    profile_created_epoch: profile_link === null ? null : link_epoch(resolve(profiles_folder, profile_link)),
    generation: generation_of(profile_link ?? ""),
    version: read_trimmed("/run/current-system/nixos-version") ?? (await version_from_tool(context)),
    booted_parts: boot_parts.map((part) => real(`/run/booted-system/${part}`) ?? ""),
    current_parts: boot_parts.map((part) => real(`/run/current-system/${part}`) ?? ""),
  };
  return print(context, fields);
}

async function version_from_tool(context: Context): Promise<string | null> {
  const result = await context.program(context, ["nixos-version", "--json"], { stdout: "keep", stderr: "drop" });
  try {
    const data = JSON.parse(result.stdout) as { nixosVersion?: unknown };
    return typeof data.nixosVersion === "string" ? data.nixosVersion : null;
  } catch {
    // Not NixOS, or a version that prints no JSON.
    return null;
  }
}

// ── Store ────────────────────────────────────────────────────────────────────

export async function store_probe(context: Context, operation: StoreProbeOperation): Promise<number> {
  const journal = (pattern: string, since: number | null = null) => last_journal_line(context, operation.unit, pattern, since);
  const [service, timer, outcome, paths, roots] = await Promise.all([
    systemd_properties(context, operation.unit, ["ActiveState", "Result", "InactiveEnterTimestamp"]),
    systemd_properties(context, operation.timer, ["LoadState", "ActiveState", "NextElapseUSecRealtime"]),
    journal("Finished |Failed with result"),
    count_entries(operation.store),
    count_entries("/nix/var/nix/gcroots/auto"),
  ]);
  // A run's summary and error lines come just before its outcome line, so they are looked for only around the last run,
  // rather than back through the whole journal when there are none, which is the usual case for errors.
  const since = run_start(outcome, service.get("InactiveEnterTimestamp") ?? "");
  const [summary, error] = await Promise.all([journal("store paths deleted", since), journal("error:", since)]);
  const fields: GcFields = {
    hostname: hostname(),
    ...filesystem(operation.store),
    paths,
    roots,
    svc_state: service.get("ActiveState") ?? "",
    svc_result: service.get("Result") ?? "",
    svc_exit: service.get("InactiveEnterTimestamp") ?? "",
    timer_load: timer.get("LoadState") ?? "",
    timer_state: timer.get("ActiveState") ?? "",
    timer_next: timer.get("NextElapseUSecRealtime") ?? "",
    summary,
    outcome,
    error,
    profiles: profiles(),
  };
  return print(context, fields);
}

// How long before the end of the last collection its summary and error lines may be, matching the server's window for
// taking them as that run's.
const collection_window_in_seconds = 300;

// The epoch from which to look for the last collection's lines: shortly before the earlier of its outcome line and the
// unit's last stop, or null to look through the whole journal when neither is known.
function run_start(outcome: string, stopped: string): number | null {
  const epochs = [Number(outcome.split(" ", 1)[0]), Number(stopped.replace(/^@/, ""))].filter((epoch) => Number.isFinite(epoch) && epoch > 0);
  return epochs.length === 0 ? null : Math.floor(Math.min(...epochs)) - collection_window_in_seconds;
}

function filesystem(path: string): Pick<GcFields, "size_bytes" | "used_bytes" | "avail_bytes"> {
  try {
    const stats = statfsSync(path);
    return { size_bytes: stats.blocks * stats.bsize, used_bytes: (stats.blocks - stats.bfree) * stats.bsize, avail_bytes: stats.bavail * stats.bsize };
  } catch {
    // A filesystem that cannot be read reports no sizes.
    return { size_bytes: null, used_bytes: null, avail_bytes: null };
  }
}

// How many entries a folder holds, leaving out hidden ones as ls does; null when it cannot be read. The store holds
// hundreds of thousands, so they are read in batches off the event loop rather than in one blocking call.
async function count_entries(folder: string): Promise<number | null> {
  try {
    let count = 0;
    for await (const entry of await opendir(folder, { bufferSize: 1024 })) if (!entry.name.startsWith(".")) count += 1;
    return count;
  } catch {
    // A store that cannot be listed has no count.
    return null;
  }
}

async function systemd_properties(context: Context, unit: string, names: string[]): Promise<Map<string, string>> {
  const argv = ["systemctl", "show", unit, "--timestamp=unix", ...names.flatMap((name) => ["-p", name])];
  const result = await context.program(context, argv, { stdout: "keep", stderr: "drop" });
  const values = new Map<string, string>();
  for (const line of result.stdout.split("\n")) {
    const separator = line.indexOf("=");
    if (separator !== -1) values.set(line.slice(0, separator), line.slice(separator + 1).trim());
  }
  return values;
}

async function last_journal_line(context: Context, unit: string, pattern: string, since: number | null): Promise<string> {
  const argv = ["journalctl", "-u", unit, "-o", "short-unix", "--no-pager", ...(since === null ? [] : [`--since=@${since}`]), "-n", "1", "-g", pattern];
  const result = await context.program(context, argv, { stdout: "keep", stderr: "drop" });
  return result.stdout.trim().split("\n").pop() ?? "";
}

// Every profile and its generation links; a profile links to its own generation link, which rules out ones like
// /nix/var/nix/profiles/default that point at another profile and would be counted twice.
function profiles(): Profile[] {
  const folders = [profiles_folder, ...entries(`${profiles_folder}/per-user`).map((user) => `${profiles_folder}/per-user/${user}`)];
  const found: Profile[] = [];
  for (const folder of folders) {
    const names = entries(folder);
    for (const name of names) {
      const path = `${folder}/${name}`;
      if (!is_link(path)) continue;
      const target = link_target(path) ?? "";
      const own_link = (candidate: string) => candidate.startsWith(`${name}-`) && candidate.endsWith("-link");
      if (!own_link(target)) continue;
      const stamps = names.filter(own_link).filter((link) => is_link(`${folder}/${link}`)).map((link) => link_epoch(`${folder}/${link}`));
      const known = stamps.filter((stamp): stamp is number => stamp !== null);
      const generation = target.slice(name.length + 1, -"-link".length);
      found.push({
        path,
        generation: /^\d+$/.test(generation) ? Number(generation) : null,
        count: stamps.length,
        oldest_epoch: known.length > 0 ? Math.min(...known) : null,
      });
    }
  }
  return found;
}

// ── Cache storage ────────────────────────────────────────────────────────────

// The cache server's collection unit's last run and the size of the filesystem its data is kept on.
export async function cache_storage(context: Context, operation: CacheStorageOperation): Promise<number> {
  const errors: string[] = [];
  let unit: UnitRun | null = null;
  if (operation.unit !== null) {
    const properties = await systemd_properties(context, operation.unit, ["LoadState", "ActiveState", "Result", "ExecMainStartTimestamp", "ExecMainExitTimestamp", "ExecMainStatus"]);
    const load_state = properties.get("LoadState") ?? "";
    if (load_state === "loaded") unit = unit_run(properties);
    else errors.push(`${operation.unit} is ${load_state === "" ? "unreadable" : load_state.replace("-", " ")} on this host`);
  }
  const sizes = operation.path === null ? null : filesystem(operation.path);
  if (sizes !== null && sizes.size_bytes === null) errors.push(`The filesystem of ${operation.path} cannot be read`);
  const facts: CacheStorageFacts = { unit, used_bytes: sizes?.used_bytes ?? null, size_bytes: sizes?.size_bytes ?? null, error: errors.length === 0 ? null : errors.join("; ") };
  return print(context, facts);
}

// A unit's last run from its properties, a time systemd leaves empty or zero being none.
export function unit_run(properties: Map<string, string>): UnitRun {
  const epoch = (name: string) => {
    const value = Number((properties.get(name) ?? "").replace(/^@/, ""));
    return value > 0 && Number.isFinite(value) ? Math.floor(value) : null;
  };
  const started_epoch = epoch("ExecMainStartTimestamp");
  const status = properties.get("ExecMainStatus") ?? "";
  return {
    active_state: properties.get("ActiveState") ?? "",
    result: properties.get("Result") ?? "",
    started_epoch,
    finished_epoch: epoch("ExecMainExitTimestamp"),
    // A unit that never ran shows status 0, which says nothing.
    exit_status: started_epoch === null || !/^\d+$/.test(status) ? null : Number(status),
  };
}

// ── Generations ──────────────────────────────────────────────────────────────

export async function generations(context: Context): Promise<number> {
  const current = real("/run/current-system");
  const booted = real("/run/booted-system");
  const profile = link_target(system_profile);
  const found: Generation[] = [];
  for (const name of entries(profiles_folder)) {
    const number = generation_of(name);
    const path = number === null ? null : real(`${profiles_folder}/${name}`);
    if (number === null || path === null) continue;
    found.push({
      generation: number,
      created_epoch: link_epoch(`${profiles_folder}/${name}`),
      path,
      version: read_trimmed(`${profiles_folder}/${name}/nixos-version`),
      current: path === current,
      booted: path === booted,
      profile: name === profile,
    });
  }
  return print(context, found.sort((first, second) => second.generation - first.generation));
}

// ── Products ─────────────────────────────────────────────────────────────────

const default_store_dir = "/nix/store";
export const max_piece_length = 16 * 1024 * 1024;

// The resolved Nix store root that product reads must stay inside.
function store_root(context: Context): string {
  const configured = context.store_dir ?? default_store_dir;
  return real(configured) ?? configured;
}

// Whether a store_path argument names a valid store entry under the store root.
function allowed_store_path(context: Context, store_path: string): boolean {
  if (context.store_dir === undefined) return is_store_path(store_path);
  return resolve(store_path).startsWith(`${store_root(context)}/`);
}

// A path's size when it is a regular file inside the store path, else null.
function size_inside(store_path: string, path: string): number | null {
  const resolved = real(path);
  if (resolved === null || !resolved.startsWith(`${store_path}/`)) return null;
  const stats = statSync(resolved);
  return stats.isFile() ? stats.size : null;
}

export async function products(context: Context, operation: ProductsOperation): Promise<number> {
  if (!allowed_store_path(context, operation.store_path)) return fail(context, "It is not a store path", 3);
  const list = read_trimmed(`${operation.store_path}/nix-support/hydra-build-products`) ?? "";
  const found: BuildProduct[] = [];
  for (const line of list.split("\n")) {
    const [type, subtype, quoted] = line.trim().split(/\s+/);
    if (type === undefined || subtype === undefined || quoted === undefined) continue;
    const path = quoted.replace(/^"/, "").replace(/"$/, "");
    found.push({ type, subtype, path, name: basename(path), size_bytes: size_inside(operation.store_path, path) });
  }
  return print(context, found);
}

export async function locate(context: Context, operation: LocateOperation): Promise<number> {
  if (!allowed_store_path(context, operation.store_path)) return fail(context, "It is not a store path", 3);
  const resolved_store = real(operation.store_path);
  const resolved = real(operation.path);
  if (resolved_store === null || resolved === null) return fail(context, "It is no longer in the store", 2);
  if (!resolved.startsWith(`${resolved_store}/`) || !resolved.startsWith(`${store_root(context)}/`)) {
    return fail(context, "It is not inside the build's store path", 3);
  }
  const stats = statSync(resolved);
  if (!stats.isFile()) return fail(context, "It is not a regular file", 4);
  return print(context, { path: resolved, size: stats.size });
}

// Reads a piece of a file the server located, as base64 so it travels as text.
export async function piece(context: Context, operation: PieceOperation): Promise<number> {
  if (!Number.isInteger(operation.length) || operation.length < 1 || operation.length > max_piece_length) {
    return fail(context, `Piece length must be between 1 and ${max_piece_length} bytes`, 5);
  }
  if (!Number.isInteger(operation.offset) || operation.offset < 0) {
    return fail(context, "Piece offset must be a non-negative integer", 5);
  }
  const resolved = real(operation.path);
  if (resolved === null) return fail(context, "It is no longer in the store", 2);
  if (!resolved.startsWith(`${store_root(context)}/`)) return fail(context, "It is not inside the Nix store", 3);
  const stats = statSync(resolved);
  if (!stats.isFile()) return fail(context, "It is not a regular file", 4);
  const handle = await open(resolved, "r");
  try {
    const buffer = Buffer.alloc(operation.length);
    const { bytesRead } = await handle.read(buffer, 0, operation.length, operation.offset);
    context.out.write(buffer.subarray(0, bytesRead).toString("base64"));
    return 0;
  } finally {
    await handle.close();
  }
}

function fail(context: Context, message: string, exit_code: number): number {
  context.err.write(message);
  return exit_code;
}

// ── Remote heads ─────────────────────────────────────────────────────────────

// Lists each remote's refs over Git's own protocol, never prompting for a login, so one private remote fails rather than waits.
export async function remote_heads(context: Context, operation: RemoteHeadsOperation): Promise<number> {
  const { SSH_ASKPASS: _ssh_askpass, GIT_ASKPASS: _git_askpass, ...inherited } = process.env;
  const env = { ...inherited, GIT_TERMINAL_PROMPT: "0", GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND ?? "ssh -o BatchMode=yes" };
  const answers: RemoteHeads[] = [];
  for (const remote of operation.remotes) {
    const argv = ["git", "-c", "core.askPass=", "ls-remote", "--", remote.url, ...remote.refs];
    const listed = await context.program(context, argv, { stdout: "keep", stderr: "keep", env });
    const heads: Record<string, string> = {};
    for (const line of listed.stdout.split("\n")) {
      const [commit, name] = line.trim().split("\t");
      if (commit && name) heads[name] = commit;
    }
    answers.push({ exit_code: listed.exit_code, heads, error: listed.stderr.trim().slice(0, 400) });
  }
  return print(context, answers);
}
