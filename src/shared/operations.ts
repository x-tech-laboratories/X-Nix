// The operations the server asks an agent to perform, as plain data. The agent carries each one out in TypeScript and
// runs only plain programs with their arguments, never a shell script; the only shell left runs a command a person
// wrote into the config, such as a health check, exactly as written.

// ── Imports ──────────────────────────────────────────────────────────────────

import { randomBytes } from "node:crypto";

import type { MediaFormat } from "./action_ids.ts";

// ── Programs ─────────────────────────────────────────────────────────────────

// A program and its arguments.
export type Argv = string[];

// One program an operation runs; its stdout is thrown away when quiet.
export interface Step {
  argv: Argv;
  quiet?: boolean;
  // Runs it on another host over SSH, with the agent's NIX_SSHOPTS as nixos-rebuild uses them, under sudo when asked.
  ssh?: { host: string; sudo: boolean };
}

// ── Reads ────────────────────────────────────────────────────────────────────

// What is running, what was booted, and the system profile's generation.
export interface ProbeOperation {
  kind: "probe";
}

// The Nix store's disk, its garbage collection unit and timer, and every profile's generations.
export interface StoreProbeOperation {
  kind: "store_probe";
  unit: string;
  timer: string;
  store: string;
}

// The boot loader and its entries.
export interface BootProbeOperation {
  kind: "boot_probe";
  require_sudo: boolean;
}

// Every generation of the system profile.
export interface GenerationsOperation {
  kind: "generations";
}

// The Hydra build products a store path lists.
export interface ProductsOperation {
  kind: "products";
  store_path: string;
}

// A product's real path and size, once it is checked to be a regular file inside the store path.
export interface LocateOperation {
  kind: "locate";
  store_path: string;
  path: string;
}

// One piece of a file, as base64.
export interface PieceOperation {
  kind: "piece";
  path: string;
  offset: number;
  length: number;
}

// Which of a build's planned paths each planned derivation needs directly, read from the derivation files; prints a
// record from each derivation to the planned paths it needs.
export interface DerivationsOperation {
  kind: "derivations";
  derivations: string[];
  // Every derivation the build plans to build and every path it plans to fetch.
  planned: string[];
}

// Whether a cache holds a store path and the host can fetch its whole closure.
export interface CacheHoldsOperation {
  kind: "cache_holds";
  nix: Argv;
  cache_url: string;
  store_path: string;
}

// Pauses or resumes long runs on the host, with the Nix daemon processes working for them, so a job force started there
// has the host to itself.
export interface FreezeRunsOperation {
  kind: "freeze_runs";
  action: "freeze" | "thaw";
  run_ids: string[];
}

// The packages, sizes and derivations that differ between two system closures.
export interface ClosureDiffOperation {
  kind: "closure_diff";
  nix: Argv;
  from: string;
  to: string;
}

// Where each remote's refs point, asked with `git ls-remote` rather than any forge's API; prints one RemoteHeads per remote as JSON.
export interface RemoteHeadsOperation {
  kind: "remote_heads";
  remotes: { url: string; refs: string[] }[];
}

// A cache server's garbage collection unit and the filesystem its data is kept on; prints one CacheStorageFacts as JSON.
export interface CacheStorageOperation {
  kind: "cache_storage";
  // The collection unit, or null when none is read.
  unit: string | null;
  // A path on the filesystem whose usage is the cache's size, or null when none is read.
  path: string | null;
}

// The last run of a unit as systemd shows it, each time in seconds; null when it never ran.
export interface UnitRun {
  active_state: string;
  result: string;
  started_epoch: number | null;
  finished_epoch: number | null;
  exit_status: number | null;
}

export interface CacheStorageFacts {
  unit: UnitRun | null;
  used_bytes: number | null;
  size_bytes: number | null;
  // Why part of it could not be read, or null.
  error: string | null;
}

export interface RemoteHeads {
  exit_code: number;
  // Each ref listed, by name, to its commit.
  heads: Record<string, string>;
  error: string;
}

// ── Plain programs ───────────────────────────────────────────────────────────

// Runs each program in turn, stopping at the first that fails, after printing an optional note.
export interface ProgramsOperation {
  kind: "programs";
  note?: string;
  steps: Step[];
  // A unit the host's agent module may declare that does what the steps do, started instead of them when it does; absent from an older server's.
  host_unit?: HostUnit;
}

// A fixed unit of the host's own, started with `systemctl start`, under sudo when asked.
export interface HostUnit {
  unit: string;
  sudo: boolean;
}

// Sends a Wake-on-LAN magic packet from this host.
export interface WakeOperation {
  kind: "wake";
  mac: string;
  broadcast: string;
  port: number;
}

// ── Wrappers ─────────────────────────────────────────────────────────────────

// Holds an inhibitor, a program that blocks sleep until its stdin closes, for as long as the operation runs.
export interface KeptAwakeOperation {
  kind: "kept_awake";
  inhibitor: Step;
  // Printed when the inhibitor cannot be held, before the operation runs anyway.
  warning: string;
  // Run once the inhibitor is held, when the job woke the host; a failure is shown and the operation runs anyway.
  after_wake?: Step;
  operation: Operation;
}

// Stops the operation once it runs past its time, ending with the status `timeout` gives.
export interface TimedOperation {
  kind: "timed";
  seconds: number;
  operation: Operation;
}

// Has every program the operation runs read a nix.conf file, such as one holding access-tokens, through NIX_CONFIG, so
// neither the agent nor the server ever reads the file itself.
export interface NixConfigOperation {
  kind: "nix_config";
  file: string;
  operation: Operation;
}

// Hands the operation a GitHub token the run reads from its stdin, never from the operation, which the server keeps and
// shows: a token of the server's GitHub App, taken just before the run starts. With `nix`, every program the operation
// runs has nix fetch from github.com with it, through NIX_CONFIG; a github_update, github_land or tend_pull_request inside pushes
// and calls GitHub's API with it when it asks to.
export interface GithubTokenOperation {
  kind: "github_token";
  nix: boolean;
  operation: Operation;
}

// ── Deployments ──────────────────────────────────────────────────────────────

// The nix command a deployment or cache runs, with its arguments.
export interface NixSettings {
  nix: Argv;
}

// Evaluates the host's toplevel and reads the flake's metadata, printing each one's result after marker lines.
export interface EvaluateOperation extends NixSettings {
  kind: "evaluate";
  flake: string;
  // The nixosConfigurations attribute; the evaluating host's own hostname when null.
  attribute: string | null;
  refresh: boolean;
  // Other deployments' attributes of the same flake, evaluated with this one in a single pass that fills nix's
  // evaluation cache, so their own evaluations of the same commit on this host read it; absent when none.
  also?: string[];
}

// Realises the host's closure without activating it, unless the cache already holds it.
export interface BuildOperation extends NixSettings {
  kind: "build";
  flake: string;
  attribute: string | null;
  args: string[];
  refresh: boolean;
  // The link that roots the build, replaced by each build; none keeps no root.
  root_link: string | null;
  cache_url: string | null;
  // The system and its derivation the last evaluation of this commit named, so the build need not evaluate the flake
  // again; absent from servers that do not send them, and either may be null when unknown.
  target?: string | null;
  drv?: string | null;
  // When set, pushes the built store path to the cache immediately before exiting so no separate push job is needed.
  push_command?: string | null;
}

// What the watchdog and the guarded switch need to know to roll a switch back.
export interface SwitchWatch {
  token: string;
  // The mode the previous system is activated in when it is rolled back to.
  rollback_mode: "switch" | "test";
  require_sudo: boolean;
  activation_timeout: number;
  confirm_window: number;
  // Whether a switch nobody confirms is rolled back, rather than kept.
  magic_rollback: boolean;
  health_commands: string[];
  // The host's own health commands, by the names its agent module gives them; absent from an older server's.
  host_health_commands?: string[];
  health_period: number;
  health_timeout: number;
  // The reasons the watchdog gives, already worded.
  activation_reason: string;
  unconfirmed_reason: string;
}

// The parts of a system that cannot be swapped while it runs, which can hold a switch until the next boot.
export type DeferPart = "kernel" | "systemd" | "dbus";

export const defer_parts: DeferPart[] = ["kernel", "systemd", "dbus"];

// Sets the new system for the next boot instead of switching when it changes one of the parts.
export interface SwitchDefer {
  parts: DeferPart[];
  // The new system's store path, or the installable whose build gives it, already built by the fetch steps.
  system: string;
  nix: Argv;
  boot_steps: Step[];
}

// Activates a new system, after pre-switch checks and under a watchdog when they are set, then runs post_switch.
export interface SwitchOperation {
  kind: "switch";
  mode: "switch" | "boot" | "test" | "dry-activate";
  // What failed activations are called, such as "nixos-rebuild switch".
  activation_name: string;
  // Fetches the closure before the watchdog starts, so a slow download never counts against activation_timeout; absent
  // from an older server's switch. The steps fetch it again for an agent too old to know these, at no cost once fetched.
  fetch_steps?: Step[];
  steps: Step[];
  // Runs after the activation whatever it returned, without changing the switch's status.
  post_switch: Argv | null;
  pre_switch_checks: string[];
  // The host's own pre-switch checks and post_switch commands, by name; absent from an older server's.
  host_commands?: HostSwitchCommands;
  watch: SwitchWatch | null;
  // Absent from an older server's switch, which always switches.
  defer?: SwitchDefer | null;
  // Stops what holds the Nix store database open once the activation has waited a minute for it; absent when off.
  close_nix_lock_holders?: { sudo: boolean };
  // Where the store path a switch from the cache or of the evaluated system activates comes from, so an agent whose
  // host limits the flakes it switches to can evaluate it and see; absent from a nixos-rebuild switch and an older server's.
  source?: SwitchSource;
}

// The flake, fixed at the commit evaluated when it can be, and the nixosConfigurations attribute a system comes from.
export interface SwitchSource extends NixSettings {
  flake: string;
  // The switching host's own hostname when null.
  attribute: string | null;
}

// The commands a host's agent module declares that a switch runs, by name, so the server never sends their text.
export interface HostSwitchCommands {
  pre_switch_checks: string[];
  post_switch: string[];
  // Whether post_switch runs under sudo.
  sudo: boolean;
}

// The pattern a host command's name follows.
export const host_command_name = /^[A-Za-z0-9_-]+$/;

// What an update checks before it writes or pushes the new lock: each attribute of the flake, evaluated or built.
export interface UpdateCheck {
  attributes: string[];
  build: boolean;
}

// The names of the inputs an update is limited to, leaving out anything that is not an input's name, so none is ever
// read as one of nix's options.
export function input_names(inputs: unknown): string[] {
  return Array.isArray(inputs) ? inputs.filter((name): name is string => typeof name === "string" && /^[A-Za-z0-9_][A-Za-z0-9_'-]*$/.test(name)) : [];
}

// A flake reference fixing an input at one commit, which an update may pin the input to: a forge's owner/repo/commit,
// or a Git URL with its ref and commit, either with the directory its flake sits in. nix keeps the input's `original` as the flake declares it, so the lock stays
// current for later evaluations.
const pin_reference = /^(?:(?:github|gitlab|sourcehut):[A-Za-z0-9._~-]+\/[A-Za-z0-9._-]+\/[0-9a-f]{40}(?:\?(?:dir=[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*(?:&host=[A-Za-z0-9.-]+)?|host=[A-Za-z0-9.-]+))?|git\+(?:https?|ssh|git):\/\/[^\s?#]+\?(?:ref=[^\s&#]+&)?rev=[0-9a-f]{40}(?:&dir=[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*)?)$/;

// The `--override-input` arguments that lock each pinned input at its commit, leaving out any pin whose name is not an
// input's or whose reference is not one fixed at a commit, so none is ever read as one of nix's options.
export function pin_args(pins: unknown): string[] {
  if (typeof pins !== "object" || pins === null || Array.isArray(pins)) return [];
  return Object.entries(pins).flatMap(([name, reference]) => (
    input_names([name]).length === 1 && typeof reference === "string" && pin_reference.test(reference) ? ["--override-input", name, reference] : []
  ));
}

// Clones a github: flake, updates its lock, and pushes a commit back once the check passes.
export interface GithubUpdateOperation extends NixSettings {
  kind: "github_update";
  ssh_url: string;
  branch: string | null;
  // The SSH private key the clone and push use; null when they go over HTTPS with the run's GitHub token instead.
  ssh_key: string | null;
  // Clones and pushes over HTTPS with the GitHub token the run was handed, rather than over SSH; absent or null uses SSH.
  https_url?: string | null;
  author_name: string;
  author_email: string;
  message: string;
  // Absent from an older server's update, which pushes unchecked.
  check?: UpdateCheck | null;
  // Lands the commit as a pull request rather than on the branch; absent or null pushes to the branch.
  pull_request?: UpdatePullRequest | null;
  // An SSH private key file the commit is signed with; absent or null leaves it unsigned.
  signing_key?: string | null;
  // The inputs to update; absent or empty updates every input.
  inputs?: string[];
  // The commit each input named here is locked at, as a reference fixed at that commit, rather than its remote's head;
  // absent or empty pins none. An older agent ignores it.
  pins?: Record<string, string>;
  // Leaves the checked commit on this branch as a candidate the server builds before it lands, rather than landing it:
  // the check only evaluates, whatever `check.build` says, the commit is pushed to the branch and named on a line
  // "Candidate <commit> on <branch>", and a pull request is opened or updated from it but not set to merge. Absent or
  // null lands the commit once the check passes; an older agent ignores it, builds as `check.build` says and lands.
  candidate?: UpdateCandidate | null;
}

// The branch an update leaves its candidate commit on, replaced by each update.
export interface UpdateCandidate {
  branch: string;
}

// Puts the lock of a candidate commit an update left on a branch onto the branch the flake follows, once the server's
// Builds of it passed: pushed as it is when the branch has not moved since, else its flake.lock is committed onto the
// branch's tip when the branch's own lock is still the one the candidate started from; refused when that lock changed
// or the candidate branch no longer holds the commit. The candidate branch is deleted once it landed.
export interface GithubLandOperation {
  kind: "github_land";
  ssh_url: string;
  branch: string | null;
  ssh_key: string | null;
  https_url?: string | null;
  author_name: string;
  author_email: string;
  signing_key?: string | null;
  candidate: UpdateCandidate & { commit: string };
}

// The line an update prints naming the candidate commit it left on a branch.
export const candidate_line = /^Candidate ([0-9a-f]{40}) on (\S+)$/m;

// Where an update's pull request goes, and what opens it: the run's own GitHub token when it has one, else a GitHub App
// when one is given, else the github.com access token of a nix.conf.
export interface UpdatePullRequest {
  // The repository's owner and name, such as "x-tech-laboratories/X-Nix".
  repository: string;
  // The branch the update's commit is pushed to, the pull request's head, replaced by each update.
  head: string;
  token_file: string | null;
  app?: GithubApp | null;
  // Opens and tends it with the GitHub token the run was handed, ahead of `app` and `token_file`; absent means it does not.
  run_token?: boolean;
  // How the pull request merges once the checks the branch requires pass; absent or null leaves it to be merged by hand.
  merge?: MergeMethod | null;
}

export type MergeMethod = "merge" | "squash" | "rebase";

// Looks after the open pull request an update opened: brings its branch up to date with the base, sets it to merge,
// or closes it when its checks fail or it conflicts, so the flake can update afresh. With none open, it asks how the
// pull request it last saw open ended. Prints one TendedPullRequest as JSON.
export interface TendPullRequestOperation {
  kind: "tend_pull_request";
  pull_request: UpdatePullRequest;
  // The number of the pull request X-Nix last saw open; absent or null when none.
  watched?: number | null;
}

export interface TendedPullRequest {
  // none: no pull request is open; waiting: its checks or auto-merge are still running; updated: its branch was brought
  // up to date with the base; merged: it merged, now or since the last look, as GitHub's auto-merge or a person merges
  // it; closed: X-Nix closed it, for `reason`; unmerged: it was closed elsewhere without merging.
  action: "none" | "waiting" | "updated" | "merged" | "closed" | "unmerged";
  number: number | null;
  url: string | null;
  reason: string | null;
}

// A GitHub App installed on the repository, which opens the pull request with a token of its installation.
export interface GithubApp {
  app_id: string;
  // The App's PEM private key, read on the agent's host.
  private_key_file: string;
}

// Updates a local checkout's lock into a spare file, and writes it over the checkout's own once the check passes.
export interface LocalUpdateOperation extends NixSettings {
  kind: "local_update";
  path: string;
  sudo: boolean;
  // sudo keeps NIX_CONFIG, which carries the flake's access tokens.
  keep_nix_config: boolean;
  check: UpdateCheck;
  // The inputs to update; absent or empty updates every input.
  inputs?: string[];
  // As GithubUpdateOperation's.
  pins?: Record<string, string>;
}

// Writes the file that confirms a guarded switch to its watchdog.
export interface ConfirmSwitchOperation {
  kind: "confirm_switch";
  token: string;
}

// Writes the file that tells a guarded switch's watchdog to roll back, with why.
export interface SignalRollbackOperation {
  kind: "signal_rollback";
  token: string;
  reason: string;
}

// Takes a switch's gate before the switch does, so it never begins to change the host, with why; refused, with status 1,
// once the switch has taken it. The token is the switch run's marker token.
export interface StopSwitchOperation {
  kind: "stop_switch";
  token: string;
  reason: string;
}

// ── Caches ───────────────────────────────────────────────────────────────────

export interface CacheTarget {
  name: string;
  installable: string;
  // The attribute of the flake, for one evaluation of every target.
  attribute: string;
  // The link that roots its build, when there is a build_root_dir.
  link: string | null;
  // The closure list kept beside the link once the target is kept only in the cache.
  list: string | null;
  // The file name, under the pushed folder, of the closure the cache last held all of, so a later check asks only about
  // what changed since.
  memo: string;
}

export interface CacheSettings extends NixSettings {
  flake: string;
  cache_url: string;
  // The signing keys of upstream caches, whose paths Attic never stores.
  upstream_keys: string[];
  refresh: boolean;
  build_root_dir: string | null;
  build_args: string[];
  // A command a person wrote, run with a store path appended.
  push_command: string | null;
}

// Evaluates every target, says what the cache lacks of each, then reads the flake's metadata.
export interface CacheCheckOperation {
  kind: "cache_check";
  cache: CacheSettings;
  targets: CacheTarget[];
  // How many targets are evaluated and checked at once; absent from an older server's check, which checks one at a time.
  eval_workers?: number;
}

// Builds one target, pushes it, then checks it; with `drv`, builds the evaluated derivation directly when it is in the store.
export interface CacheBuildOperation {
  kind: "cache_build";
  cache: CacheSettings;
  target: CacheTarget;
  drv?: string | null;
}

// Pushes one target's store path, then checks it.
export interface CachePushOperation {
  kind: "cache_push";
  cache: CacheSettings;
  target: CacheTarget;
  path: string;
}

// Evaluates every target in one pass of nix-eval-jobs, builds each as soon as it is evaluated, then checks them all.
export interface CacheBuildAllOperation {
  kind: "cache_build_all";
  cache: CacheSettings;
  targets: CacheTarget[];
  eval_jobs: string;
  eval_workers: number;
  // The Nix expression of every target's derivation, keyed t0, t1 and so on in the order of the targets.
  expression: string;
}

// ── Provisioning ─────────────────────────────────────────────────────────────

// Installs a flake's configuration on a new host with nixos-anywhere, placing the agent key that arrives on stdin.
export interface InstallOperation {
  kind: "install";
  // What the install installs, kept so the job says so.
  record: Record<string, unknown> & { flake: string; configuration: string; user: string; address: string; port: number };
  tool: string;
  ssh_key: string;
  // Where the key goes on the new system, or null when no key is placed.
  agent_key_path: string | null;
  generate_hardware_config: boolean;
  stop_after_partitioning: boolean;
  // The target's SSH host key line, which every SSH connection of the install must find; absent or null refuses the install unless trust_unknown_host.
  host_key?: string | null;
  // Whether an install with no host key goes ahead, trusting whatever host key answers; absent means it does not.
  trust_unknown_host?: boolean;
  extra_args: string[];
}

// Builds install media with a link that roots it, then prints the store path.
export interface MediaOperation extends NixSettings {
  kind: "media";
  // What the build makes, kept so the job says so.
  record: { flake: string; configuration: string; format: string };
  media_root_dir: string;
  link: string;
  expression: string;
}

// ── Operations ───────────────────────────────────────────────────────────────

// The token the server issues for one run, kept on the operation inside any wrappers; the run puts it after the mark of
// every marker line it prints, and the server reads only marker lines that carry it. Absent from an older server's operation.
export interface Marked {
  marker_token?: string;
}

export type Operation = (
  | ProbeOperation | StoreProbeOperation | BootProbeOperation | GenerationsOperation | ProductsOperation | LocateOperation | PieceOperation
  | DerivationsOperation | CacheHoldsOperation | FreezeRunsOperation | ClosureDiffOperation | RemoteHeadsOperation | CacheStorageOperation | ProgramsOperation | WakeOperation | KeptAwakeOperation | TimedOperation
  | NixConfigOperation | GithubTokenOperation | EvaluateOperation | BuildOperation | SwitchOperation | GithubUpdateOperation | GithubLandOperation | LocalUpdateOperation | ConfirmSwitchOperation | SignalRollbackOperation | StopSwitchOperation
  | CacheCheckOperation | CacheBuildOperation | CachePushOperation | CacheBuildAllOperation | InstallOperation | MediaOperation | TendPullRequestOperation
) & Marked;

export type OperationKind = Operation["kind"];

const operation_kinds: OperationKind[] = [
  "probe", "store_probe", "boot_probe", "generations", "products", "locate", "piece", "derivations", "cache_holds", "freeze_runs", "closure_diff", "remote_heads", "cache_storage", "programs", "wake",
  "kept_awake", "timed", "nix_config", "github_token", "evaluate", "build", "switch", "github_update", "github_land", "local_update", "confirm_switch", "signal_rollback", "stop_switch", "cache_check",
  "cache_build", "cache_push", "cache_build_all", "install", "media", "tend_pull_request",
];

// Whether a value names an operation this protocol knows; the agent checks each field as it reads it.
export function is_operation(value: unknown): value is Operation {
  if (typeof value !== "object" || value === null) return false;
  return (operation_kinds as string[]).includes(String((value as { kind?: unknown }).kind));
}

// The operation a job's command holds, or null for a job from before operations.
export function operation_of(command: string): Operation | null {
  try {
    const value: unknown = JSON.parse(command);
    return is_operation(value) ? value : null;
  } catch {
    // A command that is not JSON is no operation.
    return null;
  }
}

// Whether the operation only wraps another, which it runs in some way.
function is_wrapper(operation: Operation): operation is KeptAwakeOperation | TimedOperation | NixConfigOperation | GithubTokenOperation {
  return operation.kind === "kept_awake" || operation.kind === "timed" || operation.kind === "nix_config" || operation.kind === "github_token";
}

// The operation inside any wrappers.
export function innermost(operation: Operation): Operation {
  let current = operation;
  while (is_wrapper(current)) current = current.operation;
  return current;
}

// ── Nix ──────────────────────────────────────────────────────────────────────

// A Nix string literal holding the text as it is.
export function nix_string(value: string): string {
  return `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("${", "\\${")}"`;
}

// The host's system closure in the flake.
export function toplevel(flake: string, attribute: string): string {
  return `${flake}#nixosConfigurations.${nix_string(attribute)}.config.system.build.toplevel`;
}

// Whether a value is a top-level store path, the only kind handed to a program as one.
export function is_store_path(value: string): boolean {
  return /^\/nix\/store\/[0-9a-z]{32}-[A-Za-z0-9+._?=-]+$/.test(value);
}

// Whether a value is a derivation's store path.
export function is_derivation(value: string): boolean {
  return is_store_path(value) && value.endsWith(".drv");
}

// Asks a cache afresh: nix remembers a path the cache lacked for an hour, so one checked before its push would read as
// missing long after.
export const fresh_lookup = ["--option", "narinfo-cache-negative-ttl", "0"];

// ── Showing ──────────────────────────────────────────────────────────────────

// A program and its arguments as one line a person can read and paste into a shell.
export function show_argv(argv: Argv): string {
  return argv.map((word) => (word !== "" && /^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", `'"'"'`)}'`)).join(" ");
}

// ── Switch folders ───────────────────────────────────────────────────────────

// The variable naming where switch folders go, set by the agent to a folder of its own state that no other user can reach.
export const switch_folders_variable = "X_NIX_SWITCH_FOLDERS";

// The folder where a cache check remembers each target's closure the cache last held all of; none keeps no memory.
export const pushed_folder_variable = "X_NIX_PUSHED_FOLDER";

// Where switches kept their folders before they moved into the agent's state, and where they go when it names none.
export const shared_watch_folder_parent = "/tmp";
export const watch_folder_prefix = "x-nix-switch-";

// The folder the watchdog and X-Nix share for one switch, under the given parent.
export function watch_folder(token: string, parent = watch_folders_parent()): string {
  if (!/^[a-f0-9]+$/.test(token)) throw new Error(`'${token}' is not a switch token`);
  return `${parent}/${watch_folder_prefix}${token}`;
}

export function watch_folders_parent(): string {
  return process.env[switch_folders_variable] || shared_watch_folder_parent;
}

// The file a switch's run and X-Nix race to make first, by the run's marker token: the switch makes it before it
// begins to change the host, and a stop that makes it first keeps the switch from ever beginning.
export function switch_gate(token: string, parent = watch_folders_parent()): string {
  if (!/^[a-f0-9]+$/.test(token)) throw new Error(`'${token}' is not a switch token`);
  return `${parent}/${watch_folder_prefix}${token}.gate`;
}

// ── Markers ──────────────────────────────────────────────────────────────────

// Starts each line an evaluation prints for the server, naming the command and stream that follow.
export const eval_mark = "@@x-nix-eval";

// Starts each line a guarded switch prints for the server rather than for a person.
export const switch_mark = "@@x-nix-switch";

// Starts each line a long run prints about itself once it has gone quiet: what it still runs and what it waits for.
export const stall_mark = "@@x-nix-stall";

// Starts every line a cache operation reports on, so a build's own output is never read as a report.
export const report_mark = "@@x-nix-cache";

// The name the flake's metadata is reported under, never a target's.
export const flake_report_name = "@flake";

// Starts each line a closure diff prints for the server, naming the section that follows.
export const diff_mark = "@@x-nix-diff";

// Surrounds the hardware configuration an install generated.
export const hardware_mark = "@@x-nix-hardware-config";

// Starts the line naming the store path a media build made.
export const media_mark = "@@x-nix-media";

// Starts the line a run prints before anything else when its operation carries a marker token, which shows the server
// that the run's agent puts the token in every marker line.
export const markers_mark = "@@x-nix-markers";

// What every mark starts with, so copied output can be kept from being read as marker lines.
export const mark_start = "@@x-nix-";

// How many random bytes a marker token holds.
const marker_token_bytes = 16;

// The operation with a fresh marker token on the operation inside any wrappers.
export function with_marker_token(operation: Operation): Operation {
  if (is_wrapper(operation)) {
    return { ...operation, operation: with_marker_token(operation.operation) };
  }
  return { ...operation, marker_token: randomBytes(marker_token_bytes).toString("hex") };
}

// The marker token on the operation inside any wrappers, or null when the server issued none or one that is not plain hex.
export function marker_token_of(operation: Operation): string | null {
  const token = innermost(operation).marker_token;
  return typeof token === "string" && /^[0-9a-f]{24,}$/.test(token) ? token : null;
}

// The marker token a job's command carries, or null for a command without one.
export function command_marker_token(command: string): string | null {
  const operation = operation_of(command);
  return operation === null ? null : marker_token_of(operation);
}

// The start of a run's marker lines of one mark: the mark, then the run's token when it has one.
export function mark_prefix(mark: string, token: string | null): string {
  return token === null ? mark : `${mark} ${token}`;
}

// The text as one line, so free text inside a marker line can never start another.
export function one_line(text: string): string {
  return text.replace(/[\r\n]+/g, " ");
}

// Whether a run's output holds the line its agent prints first when it puts the token in every marker line.
function prints_marker_token(output: string, token: string): boolean {
  return `\n${output}\n`.includes(`\n${markers_mark} ${token}\n`);
}

// The start a job's marker lines of one mark must have to be read: the mark and the job's token once its run showed that
// its agent prints the token, else the bare mark that an agent too old to know tokens prints.
export function accepted_prefix(output: string, mark: string, token: string | null): string {
  return mark_prefix(mark, token !== null && prints_marker_token(output, token) ? token : null);
}

// The words after the accepted prefix of a marker line, or null for any other line.
export function marker_words(line: string, prefix: string): string | null {
  if (line === prefix) return "";
  return line.startsWith(`${prefix} `) ? line.slice(prefix.length + 1) : null;
}

// Indents each line of copied output that looks like a marker line, so it is shown but never read as one.
export function quote_markers(text: string): string {
  return text.replace(new RegExp(`^(?=${mark_start})`, "gm"), "> ");
}

// The exit status `timeout` gives a run it stopped.
export const timed_out_exit_code = 124;

// The exit status sh gives a program it cannot find, which an operation also gives for a missing tool.
export const missing_tool_exit_code = 127;

// The exit status a cache_holds gives when the cache holds the store path but the host cannot fetch all of its closure.
export const unfetchable_exit_code = 3;

// The Nix expression for one medium: the configuration's own build when it has one, else it extended with the installer.
export function media_expression(flake: string, configuration: string, format: MediaFormat): string {
  const lines = [
    "let",
    `  system = (builtins.getFlake ${nix_string(flake)}).nixosConfigurations.${nix_string(configuration)};`,
    "  own = system.config.system.build;",
    "  with_module = path: system.extendModules { modules = [ ({ modulesPath, ... }: { imports = [ (modulesPath + path) ]; }) ]; };",
    '  netboot = if own ? netbootRamdisk then system else with_module "/installer/netboot/netboot-minimal.nix";',
    "  parts = netboot.config.system.build;",
    "  kernel_file = netboot.config.system.boot.loader.kernelFile;",
    "in",
  ];
  if (format === "iso") {
    lines.push('if own ? isoImage then own.isoImage else (with_module "/installer/cd-dvd/installation-cd-minimal.nix").config.system.build.isoImage');
  } else if (format === "netboot") {
    lines.push('system.pkgs.linkFarm "netboot" [',
      '  { name = kernel_file; path = "${parts.kernel}/${kernel_file}"; }',
      '  { name = "initrd"; path = "${parts.netbootRamdisk}/initrd"; }',
      '  { name = "netboot.ipxe"; path = "${parts.netbootIpxeScript}/netboot.ipxe"; }',
      "]");
  } else {
    lines.push("if own ? kexecTarball then own.kexecTarball else if own ? kexec_tarball then own.kexec_tarball else parts.kexecTarball or parts.kexecTree");
  }
  return lines.join("\n");
}
