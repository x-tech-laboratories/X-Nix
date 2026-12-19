// Reads the config file: the hosts X-Nix reaches, the flakes it updates, and the deployments and caches it watches, each naming a flake.

// ── Imports ──────────────────────────────────────────────────────────────────

import { readFileSync } from "node:fs";
import { hostname } from "node:os";

import { AgentKeyError, parse_public_key } from "@x-tech-laboratories/x-app-agent/keys";
import { parse_duration } from "@x-tech-laboratories/x-app/durations";
import { read_channels, type Channel } from "@x-tech-laboratories/x-app/server/notify/channels";

import type { WakeSettings } from "./agents/wake.ts";
import { day_names, known_time_zone, type DayName, type MaintenanceWindow } from "./windows.ts";
import { is_pin, pinned_flake } from "./nixos/flake.ts";
import { defer_parts, host_command_name, type DeferPart, type GithubApp, type MergeMethod } from "../shared/operations.ts";
import type { Status, DirectOn } from "../shared/api_types.ts";
export type { Status, DirectOn } from "../shared/api_types.ts";

// ── Shapes ───────────────────────────────────────────────────────────────────

const status_severity: Record<Status, number> = { online: 0, info: 1, unavailable: 2, warning: 3, failed: 4 };

const direct_on_values: DirectOn[] = ["host", "server", "ranked"];

// What a flake's update does to every deployment and cache naming the flake before it writes the new lock.
export type CheckUpdate = "evaluate" | "build" | "none";

const check_update_values: CheckUpdate[] = ["evaluate", "build", "none"];

// How a github: flake's update lands its new lock: pushed to the branch the flake follows, or as a pull request to it.
export type LandUpdate = "push" | "pull_request";

const land_update_values: LandUpdate[] = ["push", "pull_request"];
const merge_methods: MergeMethod[] = ["merge", "squash", "rebase"];

export const level_of_status: Record<Status, "info" | "warning" | "error"> = { online: "info", info: "info", unavailable: "warning", warning: "warning", failed: "error" };

// A time of day as hours and minutes, local to the server.
export interface TimeOfDay {
  hour: number;
  minute: number;
}

// How the host's Nix store is watched and collected.
export interface GcSettings {
  unit: string;
  timer: string;
  store: string;
  // How long since the last collection before it reads as stale.
  max_age: number;
  stale_status: Status;
  timer_status: Status;
  // How full the store may be, in percent, before it warns and fails; null turns that level off.
  warning: number | null;
  threshold: number | null;
  max_generations: number | null;
  max_generation_age: number | null;
  gc_bin: string;
  gc_args: string[];
  // When X-Nix runs Collect Garbage each day, instead of the timer; null leaves collecting to the timer.
  collect_at: TimeOfDay | null;
}

// One machine X-Nix reaches through its agent: how it is woken, its Nix store and its boot entries.
export interface HostSettings {
  // The name its agent answers to.
  id: string;
  name: string;
  // Its agent's OpenSSH public key line; null for the server's own host, or a host X-Nix provisioned.
  agent_key: string | null;
  wake: WakeSettings | null;
  // Whether every job on the host, and every switch activating it, holds off sleep until it ends.
  keep_awake: boolean;
  interval: number;
  job_poll: number;
  require_sudo: boolean;
  // How many whole-system builds may run at once on this host; 1 by default so builds never run a small host out of memory.
  max_concurrent_builds: number;
  // Null when the store is not watched.
  gc: GcSettings | null;
  // Whether the boot entries are read, and the next boot may be picked.
  boot: boolean;
}

// One flake whose lock X-Nix keeps up to date, which deployments and caches name instead of repeating its reference.
export interface FlakeSettings {
  id: string;
  name: string;
  url: string;
  // The host whose agent reads and updates the flake; the server's own host when null.
  host: string | null;
  interval: number;
  job_poll: number;
  // The longest one read of the flake's metadata may take.
  timeout: number;
  // The longest an update may run before it is killed.
  update_timeout: number;
  max_input_age: number | null;
  update_at: TimeOfDay | null;
  // How often the inputs that are not taken at once are updated together once one moved, when update_at is not set;
  // null never updates them by itself.
  update_every: number | null;
  // How often the inputs' remotes are asked whether they moved, starting an update when one did; null never asks.
  input_check_interval: number | null;
  // The inputs that check watches; null watches every one.
  watch_inputs: string[] | null;
  // Holds a move of an input taken at once until the GitHub Actions runs that publish its binary cache finished on the
  // new commit; null takes it as soon as it moves.
  wait_for_cache: WaitForCache | null;
  // A nix.conf file on the flake's host holding access-tokens, which nix reads when it reads or updates the flake. The
  // server's GitHub App supersedes it: a job handed the App's token for nix reads no file.
  access_tokens_file: string | null;
  // A GitHub App that opens a pull_request update's pull request in place of access_tokens_file's token; null uses the
  // token. The server's GitHub App, installed on the repository, supersedes it.
  github_app: GithubApp | null;
  // The SSH key a github: flake's update pushes with; the server's GitHub App, installed on the repository, supersedes it
  // and pushes over HTTPS.
  push_ssh_key: string | null;
  // An SSH private key file a github: flake's update commit is signed with, so a host that only takes signed commits can deploy it.
  commit_signing_key: string | null;
  commit_author: string;
  commit_message: string;
  check_update: CheckUpdate;
  land_update: LandUpdate;
  // How a pull_request update's pull request merges once its required checks pass; null leaves it open.
  merge_pull_request: MergeMethod | null;
  require_sudo: boolean;
  nix_bin: string;
  nix_args: string[];
}

// The GitHub Actions workflows whose runs on an input's new commit publish its binary cache, and how long a move waits.
export interface WaitForCache {
  // Workflow file names, such as nix-cache.yml, or workflow names, such as "Nix cache".
  workflows: string[];
  // The longest a move is held, counted from when the input first moved past its lock; then it is taken anyway.
  max_wait: number;
  // How long after the new commit was first seen a matching run may take to appear; with none by then the move is taken.
  grace: number;
}

export interface DeploymentSettings {
  id: string;
  name: string;
  // The host whose agent reads the running system and reboots it; the server's own host when null.
  host: string | null;
  // The flake's reference, taken from the flake the deployment names when it names one.
  flake: string;
  // The declared flake the deployment names, or null for a plain reference.
  flake_id: string | null;
  // The nixosConfigurations attribute; the host's own hostname when null.
  configuration: string | null;
  interval: number;
  eval_agent: string | null;
  eval_interval: number;
  retry_interval: number;
  eval_timeout: number;
  job_poll: number;
  drift_status: Status;
  reboot_status: Status;
  require_sudo: boolean;
  nix_bin: string;
  rebuild_bin: string;
  nix_args: string[];
  rebuild_args: string[];
  build_host: string | null;
  // The hosts that run Build, most preferred first; the deployment's own host when empty.
  build_agents: string[];
  build_args: string[];
  build_root_dir: string | null;
  // Which waiting build takes a free slot on a build host first: the higher, the sooner (see deployment/build_gate.ts).
  build_priority: number;
  // The cache's URL, taken from the cache the deployment names when it names one.
  cache_url: string | null;
  // The declared cache that builds the deployment's system, or null when it builds on its own.
  cache_id: string | null;
  switch_agent: string | null;
  // Where Build and a switch build; elsewhere than the switching host, the build pushes the system to cache_url for the host to fetch.
  direct_on: DirectOn;
  // Hold off sleep on the activated host while a switch or rollback runs, as its host's keep_awake says.
  inhibit_sleep: boolean;
  target_host: string | null;
  auto_switch: boolean;
  auto_switch_after: number;
  // How old the oldest locked input may be for a switch to start by itself; null lets any age switch.
  auto_switch_max_input_age: number | null;
  // When an automatic switch may start, its own or else the fleet's; none is any time.
  auto_switch_windows: MaintenanceWindow[];
  // The time zone the windows are read in, the fleet's; the server's own when null.
  time_zone: string | null;
  build_at: TimeOfDay | null;
  switch_wrapper: string[];
  post_switch: string | null;
  // Commands run on the host before a switch changes anything; the first to fail refuses the switch.
  pre_switch_checks: string[];
  // Whether a switch X-Nix cannot confirm reaching the host after within confirm_timeout is rolled back.
  magic_rollback: boolean;
  // Whether a switch whose activation waits a minute for the Nix store database stops what holds it open.
  close_nix_lock_holders: boolean;
  // The parts whose change sets a switch for the next boot instead.
  defer_switch_on: DeferPart[];
  activation_timeout: number;
  confirm_timeout: number;
  // Commands run on the host and URLs fetched from X-Nix after a switch, until they pass or health_timeout passes.
  health_commands: string[];
  health_urls: string[];
  health_period: number;
  health_timeout: number;
  // The host's own pre-switch checks, health commands and post_switch commands, by the names its agent module's switchCommands gives them.
  host_pre_switch_checks: string[];
  host_health_commands: string[];
  host_post_switch: string[];
  // Whether Build and a switch read nix's structured log, so their jobs show what is building and downloading.
  build_progress: boolean;
  // Names a fleet selector picks the deployment by, as @tag.
  tags: string[];
  // The commit or tag evaluation, build and switch use instead of the branch head; null follows the head.
  pin: string | null;
  // Whether a newer revision of the flake stops a running evaluation, build or automatic switch still building, never an activation.
  cancel_superseded: boolean;
  // How long jobs may keep being superseded before the next one runs to its end.
  max_supersede_delay: number;
}

// How fleet runs act on many deployments at once.
export interface FleetSettings {
  // How many deployments a run acts on at once.
  parallel: number;
  // The selectors a staged rollout goes through in order, such as "@canary".
  stages: string[];
  // How long a staged switch may take to read as in sync before the rollout stops.
  sync_timeout: number;
  // How long each finished stage must stay healthy before the next starts.
  soak: number;
  // Whether an admin must approve each next stage.
  approve_stages: boolean;
  // Whether an automatic switch waits for every earlier stage to have switched to the same revision and soaked.
  auto_switch_staged: boolean;
  // When every deployment's automatic switch may start, unless it names its own windows; none is any time.
  auto_switch_windows: MaintenanceWindow[];
  // The time zone maintenance windows are read in, such as "Europe/Berlin"; the server's own when null.
  time_zone: string | null;
}

// A host that builds the fleet's closures, and the Attic cache they are pushed to.
export interface CacheSettings {
  id: string;
  name: string;
  // The hosts that evaluate, build and push, most preferred first; the server's own host when empty.
  hosts: string[];
  flake: string;
  flake_id: string | null;
  // nixosConfigurations names, tracked by their system toplevel.
  configurations: string[];
  // Any other derivation, as a name and its flake attribute.
  installables: Record<string, string>;
  cache_url: string;
  // Signing keys of upstream caches, whose paths Attic never stores.
  upstream_keys: string[];
  missing_limit: number;
  pending_status: Status;
  interval: number;
  job_poll: number;
  // The longest a check may run before it is killed.
  timeout: number;
  // The longest a build, Build all or push may run before it is killed.
  build_timeout: number;
  nix_bin: string;
  nix_args: string[];
  build_args: string[];
  // Whether Build and Build all read nix's structured log, so their jobs show what is building and downloading.
  build_progress: boolean;
  build_root_dir: string | null;
  build_links: Record<string, string>;
  // When Build all runs daily, local to the server.
  build_at: TimeOfDay | null;
  push_command: string | null;
  // Whether a check that finds a target built here but not fully pushed pushes it again.
  retry_push: boolean;
  // Whether a check that finds targets not built from the flake's revision starts Build all, once per revision.
  build_pending: boolean;
  // Whether a newer revision of the flake stops a running check, Build all or build, never a push.
  cancel_superseded: boolean;
  // How long jobs may keep being superseded before the next one runs to its end.
  max_supersede_delay: number;
  // Targets kept only in the cache once fully pushed.
  drop_pushed: string[];
  // The nix-eval-jobs program Build all evaluates with, and how many workers it evaluates on.
  eval_jobs_bin: string;
  eval_workers: number;
  // The cache server's own endpoints, each read by the X-Nix server; null when not read.
  info_url: string | null;
  health_url: string | null;
  metrics_url: string | null;
  // The metric whose samples add up to the cache's size in bytes.
  size_metric: string | null;
  // The status an unreachable or unhealthy cache server raises.
  server_status: Status;
  // The cache server's garbage collection unit on the cache's first host, which Collect now starts; null when there is none.
  gc_unit: string | null;
  // How long the cache server keeps paths, as a person wrote it, only shown.
  retention: string | null;
  // A path on the cache's first host whose filesystem's usage is the cache's size; null when it is not read.
  storage_path: string | null;
  // Whether Collect now starts gc_unit under sudo.
  require_sudo: boolean;
}

// How new hosts are installed with nixos-anywhere, and where install media is built.
export interface ProvisioningSettings {
  // The private key nixos-anywhere logs in to targets with, as a path on the host that runs it.
  ssh_key: string | null;
  // The host that runs nixos-anywhere unless an install names another; the server's own host when null.
  install_agent: string | null;
  nixos_anywhere_bin: string;
  nixos_anywhere_args: string[];
  // Where a new host's agent key is placed on its disk.
  agent_key_path: string;
  // The server's agent endpoint, as a new host's agent dials it, for the snippets the page shows.
  agent_url: string | null;
  nix_bin: string;
  nix_args: string[];
  // Where each built install medium is linked, so it stays rooted until it is removed; under the state folder when null.
  media_root_dir: string | null;
  // Flake references, or prefixes ending in /, that installs and media may use beside the configured flakes.
  allowed_flakes: string[];
  job_poll: number;
}

export interface Config {
  // Every declared host, and every host a deployment names, the server's own included.
  hosts: HostSettings[];
  flakes: FlakeSettings[];
  deployments: DeploymentSettings[];
  caches: CacheSettings[];
  provisioning: ProvisioningSettings;
  // Each other host's agent key, as its OpenSSH public key line, taken from hosts.
  agents: Map<string, string>;
  // How each host that sleeps is woken before an operation on it, taken from hosts.
  wake_on_lan: Map<string, WakeSettings>;
  keep_awake: Set<string>;
  fleet: FleetSettings;
  // Where notifications go, such as of a job running well past its time.
  notifications: Channel[];
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

// ── Statuses ─────────────────────────────────────────────────────────────────

export function worse(first: Status, second: Status): Status {
  return status_severity[second] > status_severity[first] ? second : first;
}

// ── Reading ──────────────────────────────────────────────────────────────────

// The config file as JSON, an object of keys; the base app reads the same file for its own keys.
export function read_config_file(path: string): Record<string, unknown> {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new ConfigError(`Could not read the config at ${path}: ${(error as Error).message}`);
  }
  if (raw !== null && (typeof raw !== "object" || Array.isArray(raw))) throw new ConfigError(`The config at ${path} must be a JSON object`);
  return (raw ?? {}) as Record<string, unknown>;
}


// Reads the whole config; a deployment naming no host is on own_host, the server's own.
export function parse_config(raw: unknown, own_host = hostname()): Config {
  const values = (raw ?? {}) as Record<string, unknown>;
  const list = (key: "hosts" | "flakes" | "deployments" | "caches"): unknown[] => {
    const entries = values[key] ?? [];
    if (!Array.isArray(entries)) throw new ConfigError(`\`${key}\` must be a list`);
    return entries;
  };
  for (const key of ["agents", "wake_on_lan"]) {
    if (values[key] !== undefined && values[key] !== null) throw new ConfigError(`\`${key}\` belongs to each host: set agent_key and wake_on_lan under hosts`);
  }
  const hosts = new Map(list("hosts").map((entry, index) => host_settings(entry, index)).map((host) => [host.id, host]));
  const host_of = (name: string | null): HostSettings => {
    const id = name ?? own_host;
    if (!hosts.has(id)) hosts.set(id, host_settings({ id }));
    return hosts.get(id)!;
  };
  const flakes = list("flakes").map((entry, index) => flake_settings(entry, index));
  const by_id = new Map(flakes.map((flake) => [flake.id, flake]));
  const parsed_caches = list("caches").map((entry, index) => cache_settings(entry, index, by_id));
  const caches_by_id = new Map(parsed_caches.map((cache) => [cache.id, cache]));
  const fleet = fleet_settings(values.fleet);
  const parsed = list("deployments").map((entry, index) => deployment_settings(entry, index, by_id, host_of, caches_by_id, own_host, fleet));
  // Jobs and events are kept by id, so no two flakes, deployments or caches may share one.
  const seen = new Set<string>();
  for (const { id } of [...flakes, ...parsed, ...parsed_caches]) {
    if (seen.has(id)) throw new ConfigError(`Two flakes, deployments or caches are named '${id}'`);
    seen.add(id);
  }
  // A host runs one system, so two deployments switching it would undo each other.
  const deployed = new Map<string, string>();
  for (const { id, host } of parsed) {
    const host_id = host ?? own_host;
    const other = deployed.get(host_id);
    if (other !== undefined) throw new ConfigError(`Deployments '${other}' and '${id}' both run on host '${host_id}'; a host runs one deployment`);
    deployed.set(host_id, id);
  }
  const every_host = [...hosts.values()];
  return {
    hosts: every_host, flakes, deployments: parsed, caches: parsed_caches, provisioning: provisioning_settings(values.provisioning),
    ...host_lookups(every_host),
    fleet,
    notifications: notification_channels(values.notifications),
  };
}

// Each host's agent key, how it is woken and whether it keeps awake, by its id.
export function host_lookups(hosts: HostSettings[]): Pick<Config, "agents" | "wake_on_lan" | "keep_awake"> {
  return {
    agents: new Map(hosts.filter((host) => host.agent_key !== null).map((host) => [host.id, host.agent_key!])),
    wake_on_lan: new Map(hosts.filter((host) => host.wake !== null).map((host) => [host.id, host.wake!])),
    keep_awake: new Set(hosts.filter((host) => host.keep_awake).map((host) => host.id)),
  };
}

function notification_channels(entries: unknown): Channel[] {
  try {
    return read_channels(entries);
  } catch (error) {
    throw new ConfigError((error as Error).message);
  }
}

export function host_settings(entry: unknown, index = 0): HostSettings {
  if (typeof entry !== "object" || entry === null) throw new ConfigError(`Host ${index + 1} must be an object`);
  const values = entry as Record<string, unknown>;
  const read = new Reader(values, `host ${typeof values.id === "string" ? `'${values.id}'` : index + 1}`);
  const id = read.text("id");
  if (id === null || !/^[A-Za-z0-9_.-]+$/.test(id)) throw new ConfigError(`Host ${index + 1} needs an \`id\`, its agent's name, of letters, digits, ., - and _`);
  const wake = wake_settings(values.wake_on_lan, id);
  const max_concurrent_builds = read.limit("max_concurrent_builds", 1) ?? 1;
  if (!Number.isInteger(max_concurrent_builds) || max_concurrent_builds < 1) {
    throw new ConfigError(`\`max_concurrent_builds\` of host '${id}' must be a whole number of at least 1`);
  }
  return {
    id,
    name: read.text("name") ?? id,
    agent_key: agent_key(read.text("agent_key"), id),
    wake,
    keep_awake: read.flag("keep_awake", wake !== null),
    interval: read.duration("interval", "5m"),
    job_poll: read.duration("job_poll", "30s"),
    require_sudo: read.flag("require_sudo", true),
    max_concurrent_builds,
    gc: gc_settings(values.gc, read.owner),
    boot: read.flag("boot", true),
  };
}

// The reference and id of the flake an entry names: a declared flake by its id, or any other text as a reference of its own.
function resolve_flake(named: string, flakes: Map<string, FlakeSettings>): { flake: string; flake_id: string | null } {
  const flake = flakes.get(named);
  return flake === undefined ? { flake: named, flake_id: null } : { flake: flake.url, flake_id: flake.id };
}

export function flake_settings(entry: unknown, index = 0): FlakeSettings {
  if (typeof entry !== "object" || entry === null) throw new ConfigError(`Flake ${index + 1} must be an object`);
  const values = entry as Record<string, unknown>;
  const read = new Reader(values, `flake ${typeof values.id === "string" ? `'${values.id}'` : index + 1}`);
  const id = read.text("id");
  if (id === null || !/^[A-Za-z0-9_-]+$/.test(id)) throw new ConfigError(`Flake ${index + 1} needs an \`id\` of letters, digits, - and _`);
  const url = read.text("url");
  if (url === null) throw new ConfigError(`Flake '${id}' needs the \`url\` of its flake reference`);
  const check_update = read.text("check_update") ?? "evaluate";
  if (!check_update_values.includes(check_update as CheckUpdate)) throw new ConfigError(`\`check_update\` of ${read.owner} must be one of ${check_update_values.join(", ")}`);
  const land_update = read.text("land_update") ?? "push";
  if (!land_update_values.includes(land_update as LandUpdate)) throw new ConfigError(`\`land_update\` of ${read.owner} must be one of ${land_update_values.join(", ")}`);
  const github_app = github_app_settings(values, read);
  // The pull request is opened with the server's GitHub App where it is installed on the repository, so only the flake's
  // kind is checked here; without the App, its github_app_id or access_tokens_file opens it, and the update says so when neither is set.
  if (land_update === "pull_request" && !url.startsWith("github:")) {
    throw new ConfigError(`\`land_update\` pull_request of ${read.owner} needs a github: flake`);
  }
  const merge_pull_request = read.text("merge_pull_request");
  if (merge_pull_request !== null && !merge_methods.includes(merge_pull_request as MergeMethod)) {
    throw new ConfigError(`\`merge_pull_request\` of ${read.owner} must be one of ${merge_methods.join(", ")}`);
  }
  if (merge_pull_request !== null && land_update !== "pull_request") throw new ConfigError(`\`merge_pull_request\` of ${read.owner} needs \`land_update\` pull_request`);
  return {
    id,
    name: read.text("name") ?? id,
    url,
    host: read.text("host"),
    interval: read.duration("interval", "1h"),
    job_poll: read.duration("job_poll", "30s"),
    timeout: read.duration("timeout", "2m"),
    update_timeout: read.duration("update_timeout", "2h"),
    max_input_age: read.optional_duration("max_input_age"),
    update_at: read.time_of_day("update_at"),
    update_every: values.update_every === null ? null : read.duration("update_every", "1d"),
    input_check_interval: values.input_check_interval === null ? null : read.duration("input_check_interval", "1m"),
    watch_inputs: values.watch_inputs == null ? null : read.list("watch_inputs", []),
    wait_for_cache: wait_for_cache_settings(values.wait_for_cache, read.owner),
    access_tokens_file: read.text("access_tokens_file"),
    github_app,
    push_ssh_key: read.text("push_ssh_key"),
    commit_signing_key: read.text("commit_signing_key"),
    commit_author: read.text("commit_author") ?? "X-Nix <x-nix@localhost>",
    commit_message: read.text("commit_message") ?? "chore(flake): update inputs",
    check_update: check_update as CheckUpdate,
    land_update: land_update as LandUpdate,
    merge_pull_request: merge_pull_request as MergeMethod | null,
    require_sudo: read.flag("require_sudo", true),
    nix_bin: read.text("nix_bin") ?? "nix",
    nix_args: read.list("nix_args", ["--extra-experimental-features", "nix-command flakes"]),
  };
}

// What wait_for_cache names: an object of a non-empty list of workflows, and max_wait and grace as durations.
function wait_for_cache_settings(value: unknown, owner: string): WaitForCache | null {
  if (value === undefined || value === null) return null;
  const where = `\`wait_for_cache\` of ${owner}`;
  if (typeof value !== "object" || Array.isArray(value)) throw new ConfigError(`${where} must be an object of workflows, max_wait and grace`);
  const read = new Reader(value as Record<string, unknown>, where);
  const workflows = read.list("workflows", []).filter((workflow) => workflow.trim() !== "");
  if (workflows.length === 0) throw new ConfigError(`\`workflows\` of ${where} must name at least one workflow, such as "nix-cache.yml"`);
  return { workflows, max_wait: read.duration("max_wait", "6h"), grace: read.duration("grace", "10m") };
}

// The GitHub App a flake names by its id and private key file, both or neither; the id may be a number or its digits.
function github_app_settings(values: Record<string, unknown>, read: Reader): GithubApp | null {
  const id = values.github_app_id;
  const key = read.text("github_app_key_file");
  if ((id === undefined || id === null || id === "") && key === null) return null;
  const app_id = typeof id === "number" ? String(id) : id;
  if (typeof app_id !== "string" || !/^[0-9]+$/.test(app_id)) throw new ConfigError(`\`github_app_id\` of ${read.owner} must be the App's numeric id`);
  if (key === null) throw new ConfigError(`\`github_app_id\` of ${read.owner} needs \`github_app_key_file\`, the App's private key`);
  return { app_id, private_key_file: key };
}

// The settings that describe the flake rather than the host, which only a flake under flakes takes.
const flake_only_keys = ["update_at", "update_every", "push_ssh_key", "github_app_id", "github_app_key_file", "commit_signing_key", "commit_author", "commit_message", "check_update", "land_update", "merge_pull_request", "max_input_age", "wait_for_cache"];

// The settings of a deployment's own build, which its cache takes over when it names one.
const cache_only_keys = ["cache_url", "build_at", "build_agent", "build_root_dir"];

// The settings that describe the machine, which only a host under hosts takes.
const host_only_keys = ["gc", "boot", "require_sudo", "inhibit_sleep"];

export function provisioning_settings(entry: unknown): ProvisioningSettings {
  if (entry !== undefined && entry !== null && (typeof entry !== "object" || Array.isArray(entry))) throw new ConfigError("`provisioning` must be an object");
  const read = new Reader((entry ?? {}) as Record<string, unknown>, "provisioning");
  const agent_key_path = read.text("agent_key_path") ?? "/etc/x-nix-agent/key";
  // The key's folders are made on the new host's disk, so the path must be plain and absolute.
  if (!/^(\/[A-Za-z0-9._-]+){2,}$/.test(agent_key_path) || agent_key_path.split("/").includes("..")) {
    throw new ConfigError("`agent_key_path` of provisioning must be an absolute path below a folder, such as /etc/x-nix-agent/key");
  }
  return {
    ssh_key: read.text("ssh_key"),
    install_agent: read.text("install_agent"),
    nixos_anywhere_bin: read.text("nixos_anywhere_bin") ?? "nixos-anywhere",
    nixos_anywhere_args: read.list("nixos_anywhere_args", []),
    agent_key_path,
    agent_url: read.text("agent_url"),
    nix_bin: read.text("nix_bin") ?? "nix",
    nix_args: read.list("nix_args", ["--extra-experimental-features", "nix-command flakes"]),
    media_root_dir: read.text("media_root_dir"),
    allowed_flakes: read.list("allowed_flakes", []),
    job_poll: read.duration("job_poll", "30s"),
  };
}

export function fleet_settings(entry: unknown): FleetSettings {
  if (entry !== undefined && entry !== null && (typeof entry !== "object" || Array.isArray(entry))) throw new ConfigError("`fleet` must be an object");
  const read = new Reader((entry ?? {}) as Record<string, unknown>, "the fleet");
  const parallel = read.limit("parallel", 4) ?? 4;
  if (!Number.isInteger(parallel) || parallel < 1) throw new ConfigError("`parallel` of the fleet must be a whole number of at least 1");
  const stages = read.list("stages", []);
  const time_zone = read.text("time_zone");
  if (time_zone !== null && !known_time_zone(time_zone)) throw new ConfigError(`\`time_zone\` of the fleet must be a time zone such as "Europe/Berlin", not ${JSON.stringify(time_zone)}`);
  return {
    parallel, stages, sync_timeout: read.duration("sync_timeout", "30m"), soak: read.duration("soak", "0s"),
    approve_stages: read.flag("approve_stages", false), auto_switch_staged: read.flag("auto_switch_staged", stages.length > 0),
    auto_switch_windows: read.windows("auto_switch_windows") ?? [], time_zone,
  };
}

// The parts named by defer_switch_on, each one X-Nix can compare.
function defer_switch_on(parts: string[], owner: string): DeferPart[] {
  const unknown = parts.find((part) => !defer_parts.includes(part as DeferPart));
  if (unknown !== undefined) throw new ConfigError(`\`defer_switch_on\` of ${owner} names '${unknown}'; it may name ${defer_parts.join(", ")}`);
  return parts as DeferPart[];
}

// The host's agent key, checked as an OpenSSH public key line.
function agent_key(line: string | null, host: string): string | null {
  if (line === null) return null;
  try {
    parse_public_key(line);
  } catch (error) {
    if (error instanceof AgentKeyError) throw new ConfigError(`The agent key of '${host}' ${error.message}`);
    throw error;
  }
  return line;
}

// The host's MAC address, or an object of `mac`, `broadcast`, `port`, `timeout` and `via`; null when it is never woken.
function wake_settings(entry: unknown, host: string): WakeSettings | null {
  if (entry === undefined || entry === null) return null;
  const fields = typeof entry === "string" ? { mac: entry } : entry;
  if (typeof fields !== "object" || fields === null || Array.isArray(fields)) throw new ConfigError(`The wake-on-LAN settings of '${host}' must be its MAC address or an object`);
  const owner = `the wake-on-LAN settings of '${host}'`;
  const read = new Reader(fields as Record<string, unknown>, owner);
  const mac = read.text("mac");
  if (mac === null || !/^[0-9A-Fa-f]{2}([:-][0-9A-Fa-f]{2}){5}$/.test(mac)) throw new ConfigError(`\`mac\` of ${owner} must be a MAC address such as "aa:bb:cc:dd:ee:ff"`);
  const port = read.limit("port", 9) ?? 9;
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new ConfigError(`\`port\` of ${owner} must be a port number`);
  return {
    mac, broadcast: read.text("broadcast") ?? "255.255.255.255", port, timeout: read.duration("timeout", "3m"), via: read.text("via"),
    screen_off: read.text("screen_off"),
  };
}

export function cache_settings(entry: unknown, index = 0, flakes = new Map<string, FlakeSettings>()): CacheSettings {
  if (typeof entry !== "object" || entry === null) throw new ConfigError(`Cache ${index + 1} must be an object`);
  const values = entry as Record<string, unknown>;
  const read = new Reader(values, `cache ${typeof values.id === "string" ? `'${values.id}'` : index + 1}`);
  const id = read.text("id");
  if (id === null || !/^[A-Za-z0-9_-]+$/.test(id)) throw new ConfigError(`Cache ${index + 1} needs an \`id\` of letters, digits, - and _`);
  const cache_url = read.text("cache_url");
  if (cache_url === null) throw new ConfigError(`Cache '${id}' needs a \`cache_url\``);
  const configurations = read.list("configurations", []);
  const installables = read.names("installables");
  if (configurations.length + Object.keys(installables).length === 0) throw new ConfigError(`Cache '${id}' tracks nothing: name configurations or installables`);
  return {
    id,
    name: read.text("name") ?? id,
    hosts: read.ranked("host"),
    ...resolve_flake(read.text("flake") ?? "/etc/nixos", flakes),
    configurations,
    installables,
    cache_url,
    upstream_keys: read.list("upstream_keys", ["cache.nixos.org-1"]),
    missing_limit: read.limit("missing_limit", 50) ?? 50,
    pending_status: read.status("pending_status", "warning"),
    interval: read.duration("interval", "1h"),
    job_poll: read.duration("job_poll", "30s"),
    timeout: read.duration("timeout", "30m"),
    build_timeout: read.duration("build_timeout", "8h"),
    nix_bin: read.text("nix_bin") ?? "nix",
    nix_args: read.list("nix_args", ["--extra-experimental-features", "nix-command flakes"]),
    build_args: read.list("build_args", ["--keep-going", "--print-build-logs"]),
    build_progress: read.flag("build_progress", true),
    build_root_dir: read.text("build_root_dir"),
    build_links: read.names("build_links"),
    build_at: read.time_of_day("build_at"),
    push_command: read.text("push_command"),
    retry_push: read.flag("retry_push", true),
    build_pending: read.flag("build_pending", false),
    cancel_superseded: read.flag("cancel_superseded", true),
    max_supersede_delay: read.duration("max_supersede_delay", "30m"),
    drop_pushed: read.list("drop_pushed", []),
    eval_jobs_bin: read.text("eval_jobs_bin") ?? "nix-eval-jobs",
    eval_workers: Math.max(1, Math.trunc(read.limit("eval_workers", 4) ?? 4)),
    info_url: values.info_url === false ? null : read.text("info_url") ?? default_info_url(cache_url),
    health_url: read.text("health_url"),
    metrics_url: read.text("metrics_url"),
    size_metric: read.text("size_metric"),
    server_status: read.status("server_status", "warning"),
    gc_unit: unit_name(read.text("gc_unit"), `gc_unit of cache '${id}'`),
    retention: read.text("retention"),
    storage_path: absolute_path(read.text("storage_path"), `storage_path of cache '${id}'`),
    require_sudo: read.flag("require_sudo", true),
  };
}

// A systemd service's name, checked as the agent module checks hostUnits.
function unit_name(name: string | null, what: string): string | null {
  if (name !== null && !/^[A-Za-z0-9@_.-]+\.service$/.test(name)) throw new ConfigError(`\`${what}\` must name a systemd service, such as attic-gc.service`);
  return name;
}

function absolute_path(path: string | null, what: string): string | null {
  if (path !== null && !path.startsWith("/")) throw new ConfigError(`\`${what}\` must be an absolute path`);
  return path;
}

// An http cache answers its nix-cache-info beside its paths; any other store has no URL to read.
function default_info_url(cache_url: string): string | null {
  return /^https?:\/\//.test(cache_url) ? `${cache_url.replace(/\/+$/, "")}/nix-cache-info` : null;
}

// The settings of one deployment, with the flake and cache it names resolved and its host's sudo and sleep settings.
export function deployment_settings(
  entry: unknown, index = 0, flakes = new Map<string, FlakeSettings>(), host_of: (name: string | null) => HostSettings = (name) => host_settings({ id: name ?? "localhost" }),
  caches = new Map<string, CacheSettings>(), own_host: string | null = null, fleet: Pick<FleetSettings, "auto_switch_windows" | "time_zone"> | null = null,
): DeploymentSettings {
  if (typeof entry !== "object" || entry === null) throw new ConfigError(`Deployment ${index + 1} must be an object`);
  const values = entry as Record<string, unknown>;
  const read = new Reader(values, `deployment ${typeof values.id === "string" ? `'${values.id}'` : index + 1}`);
  const id = read.text("id");
  if (id === null || !/^[A-Za-z0-9_-]+$/.test(id)) throw new ConfigError(`Deployment ${index + 1} needs an \`id\` of letters, digits, - and _`);
  const moved = flake_only_keys.find((key) => values[key] !== undefined && values[key] !== null);
  if (moved !== undefined) throw new ConfigError(`\`${moved}\` of ${read.owner} belongs to its flake: declare the flake under flakes and name its id in \`flake\``);
  const of_host = host_only_keys.find((key) => values[key] !== undefined && values[key] !== null);
  if (of_host !== undefined) throw new ConfigError(`\`${of_host}\` of ${read.owner} belongs to its host: set it under hosts`);
  const host = host_of(read.text("host"));
  const switch_agent = read.text("switch_agent");
  const build_agents = read.ranked("build_agent");
  const eval_interval = read.duration("eval_interval", "1h");
  const cache_id = read.text("cache");
  const cache = cache_id === null ? null : caches.get(cache_id) ?? null;
  if (cache_id !== null && cache === null) throw new ConfigError(`\`cache\` of ${read.owner} names no cache under caches: '${cache_id}'`);
  const builds_alone = cache_only_keys.find((key) => values[key] !== undefined && values[key] !== null);
  if (cache !== null && builds_alone !== undefined) throw new ConfigError(`\`${builds_alone}\` of ${read.owner} belongs to its cache '${cache_id}', which builds its system`);
  const cache_url = cache?.cache_url ?? read.text("cache_url");
  const direct_on = read.text("direct_on") ?? "ranked";
  if (!direct_on_values.includes(direct_on as DirectOn)) throw new ConfigError(`\`direct_on\` of ${read.owner} must be one of ${direct_on_values.join(", ")}`);
  const { flake, flake_id } = resolve_flake(read.text("flake") ?? "/etc/nixos", flakes);
  const tags = read.list("tags", []);
  const bad_tag = tags.find((tag) => !/^[A-Za-z0-9_.-]+$/.test(tag));
  if (bad_tag !== undefined) throw new ConfigError(`Tag ${JSON.stringify(bad_tag)} of ${read.owner} must be letters, digits, ., - and _`);
  const pin = read.text("pin");
  const target_host = read.text("target_host");
  // A guarded switch cannot reach a target_host, so magic_rollback is on by default only without one.
  const magic_rollback = read.flag("magic_rollback", target_host === null);
  const activated_host = switch_agent ?? read.text("host");
  const activates_own_host = activated_host === null || activated_host === own_host;
  // A switch of the server's own host is confirmed only once the server and its agent are back, so the default rollback waits longer there.
  const default_confirm_timeout = activates_own_host && values.magic_rollback == null ? "2m" : "30s";
  if (pin !== null && !is_pin(pin)) throw new ConfigError(`\`pin\` of ${read.owner} must be a commit hash or a tag name`);
  const build_priority = values.build_priority ?? 0;
  if (typeof build_priority !== "number" || !Number.isInteger(build_priority)) throw new ConfigError(`\`build_priority\` of ${read.owner} must be a whole number`);
  if (pin !== null && pinned_flake(flake, pin) === null) throw new ConfigError(`\`pin\` of ${read.owner} needs a git or forge flake, not ${flake}`);
  const settings: DeploymentSettings = {
    id,
    name: read.text("name") ?? id,
    host: read.text("host"),
    flake,
    flake_id,
    configuration: read.text("configuration"),
    interval: read.duration("interval", "5m"),
    eval_agent: read.text("eval_agent"),
    eval_interval,
    retry_interval: Math.min(read.duration("retry_interval", "15m"), eval_interval),
    eval_timeout: read.duration("eval_timeout", "10m"),
    job_poll: read.duration("job_poll", "30s"),
    drift_status: read.status("drift_status", "warning"),
    reboot_status: read.status("reboot_status", "warning"),
    require_sudo: host.require_sudo,
    nix_bin: read.text("nix_bin") ?? "nix",
    rebuild_bin: read.text("rebuild_bin") ?? "nixos-rebuild",
    nix_args: read.list("nix_args", ["--extra-experimental-features", "nix-command flakes"]),
    rebuild_args: read.list("rebuild_args", []),
    build_host: read.text("build_host"),
    build_agents: build_agents.length > 0 || switch_agent === null ? build_agents : [switch_agent],
    build_args: read.list("build_args", ["--keep-going", "--print-build-logs"]),
    build_root_dir: read.text("build_root_dir"),
    build_priority,
    cache_url,
    cache_id,
    switch_agent,
    direct_on: direct_on as DirectOn,
    inhibit_sleep: host.keep_awake,
    target_host,
    auto_switch: read.flag("auto_switch", false),
    auto_switch_after: read.duration("auto_switch_after", "30m"),
    auto_switch_max_input_age: read.optional_duration("auto_switch_max_input_age"),
    auto_switch_windows: read.windows("auto_switch_windows") ?? fleet?.auto_switch_windows ?? [],
    time_zone: fleet?.time_zone ?? null,
    build_at: read.time_of_day("build_at"),
    switch_wrapper: read.list("switch_wrapper", []),
    post_switch: read.text("post_switch"),
    pre_switch_checks: read.list("pre_switch_checks", []),
    magic_rollback,
    close_nix_lock_holders: read.flag("close_nix_lock_holders", false),
    defer_switch_on: defer_switch_on(read.list("defer_switch_on", []), read.owner),
    activation_timeout: read.duration("activation_timeout", "4m"),
    confirm_timeout: read.duration("confirm_timeout", default_confirm_timeout),
    health_commands: read.list("health_commands", []),
    health_urls: read.urls("health_urls"),
    health_period: Math.max(1, read.duration("health_period", "5s")),
    health_timeout: read.duration("health_timeout", "2m"),
    host_pre_switch_checks: read.command_names("host_pre_switch_checks"),
    host_health_commands: read.command_names("host_health_commands"),
    host_post_switch: read.command_names("host_post_switch"),
    build_progress: read.flag("build_progress", true),
    tags,
    pin,
    cancel_superseded: read.flag("cancel_superseded", true),
    max_supersede_delay: read.duration("max_supersede_delay", "30m"),
  };
  // A guarded switch's checks and watchdog run inside the agent on the host it activates, so there is no remote host to name.
  const guarded = settings.pre_switch_checks.length > 0 || settings.health_commands.length > 0 || settings.health_urls.length > 0 || settings.magic_rollback
    || settings.host_pre_switch_checks.length > 0 || settings.host_health_commands.length > 0;
  if (guarded && settings.target_host !== null) {
    throw new ConfigError(`Deployment '${id}' guards its switches with pre_switch_checks, health checks or magic_rollback, which run in the agent on the activated host, so it cannot take a \`target_host\`; give that host its own agent and name it in switch_agent`);
  }
  return settings;
}

function gc_settings(entry: unknown, owner: string): GcSettings | null {
  if (entry === false) return null;
  if (entry !== undefined && entry !== null && (typeof entry !== "object" || Array.isArray(entry))) {
    throw new ConfigError(`\`gc\` of ${owner} must be an object, or false to leave the store alone`);
  }
  const read = new Reader((entry ?? {}) as Record<string, unknown>, `the gc of ${owner}`);
  return {
    unit: read.text("unit") ?? "nix-gc.service",
    timer: read.text("timer") ?? "nix-gc.timer",
    store: read.text("store") ?? "/nix/store",
    max_age: read.duration("max_age", "2w"),
    stale_status: read.status("stale_status", "failed"),
    timer_status: read.status("timer_status", "warning"),
    warning: read.limit("warning", 80),
    threshold: read.limit("threshold", 90),
    max_generations: read.limit("max_generations", null),
    max_generation_age: read.optional_duration("max_generation_age"),
    gc_bin: read.text("gc_bin") ?? "nix-collect-garbage",
    gc_args: read.list("gc_args", ["--delete-older-than", "7d"]),
    collect_at: read.time_of_day("collect_at"),
  };
}

// Reads one entry's values, naming the entry and key in every error.
class Reader {
  private readonly values: Record<string, unknown>;
  readonly owner: string;

  constructor(values: Record<string, unknown>, owner: string) {
    this.values = values;
    this.owner = owner;
  }

  text(key: string): string | null {
    const value = this.values[key];
    if (value === undefined || value === null || value === "") return null;
    if (typeof value !== "string") throw new ConfigError(`\`${key}\` of ${this.owner} must be text`);
    return value;
  }

  flag(key: string, fallback: boolean): boolean {
    const value = this.values[key];
    if (value === undefined || value === null) return fallback;
    if (typeof value !== "boolean") throw new ConfigError(`\`${key}\` of ${this.owner} must be true or false`);
    return value;
  }

  list(key: string, fallback: string[]): string[] {
    const value = this.values[key];
    if (value === undefined || value === null) return fallback;
    if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) throw new ConfigError(`\`${key}\` of ${this.owner} must be a list of text`);
    return value;
  }

  // A list of the names a host's agent module gives its own commands.
  command_names(key: string): string[] {
    const values = this.list(key, []);
    const wrong = values.find((value) => !host_command_name.test(value));
    if (wrong !== undefined) throw new ConfigError(`\`${key}\` of ${this.owner} must list names of letters, digits, - and _, not ${JSON.stringify(wrong)}`);
    return values;
  }

  // One host name, or a list of them in order of preference.
  ranked(key: string): string[] {
    const value = this.values[key];
    if (value === undefined || value === null || value === "") return [];
    if (typeof value === "string") return [value];
    if (Array.isArray(value) && value.every((item) => typeof item === "string" && item !== "")) return value;
    throw new ConfigError(`\`${key}\` of ${this.owner} must be a host name or a list of host names, most preferred first`);
  }

  // A list of http or https URLs.
  urls(key: string): string[] {
    const values = this.list(key, []);
    for (const value of values) {
      let protocol = "";
      try {
        protocol = new URL(value).protocol;
      } catch {
        // Left empty, so the check below names the value.
      }
      if (protocol !== "http:" && protocol !== "https:") throw new ConfigError(`\`${key}\` of ${this.owner} must list http or https URLs, not ${JSON.stringify(value)}`);
    }
    return values;
  }

  // An object of text values, such as names to flake attributes.
  names(key: string): Record<string, string> {
    const value = this.values[key];
    if (value === undefined || value === null) return {};
    if (typeof value !== "object" || Array.isArray(value) || !Object.values(value).every((item) => typeof item === "string")) {
      throw new ConfigError(`\`${key}\` of ${this.owner} must map names to text`);
    }
    return value as Record<string, string>;
  }

  duration(key: string, fallback: string): number {
    try {
      return parse_duration(this.values[key] ?? fallback, key);
    } catch (error) {
      throw new ConfigError(`${(error as Error).message} in ${this.owner}`);
    }
  }

  optional_duration(key: string): number | null {
    return this.values[key] == null ? null : this.duration(key, "0");
  }

  // A number, or null to turn off what it limits.
  limit(key: string, fallback: number | null): number | null {
    const value = this.values[key];
    if (value === undefined) return fallback;
    if (value === null) return null;
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) throw new ConfigError(`\`${key}\` of ${this.owner} must be a number, or null to turn it off`);
    return value;
  }

  // An unrecognised status falls back to the default rather than stopping the server.
  status(key: string, fallback: Status): Status {
    const value = this.values[key];
    return typeof value === "string" && Object.hasOwn(status_severity, value) ? (value as Status) : fallback;
  }

  // Maintenance windows, each `{ days, from, to }` with days such as "mon" (every day when left out) and times of day;
  // null when the key is not set.
  windows(key: string): MaintenanceWindow[] | null {
    const value = this.values[key];
    if (value === undefined || value === null) return null;
    if (!Array.isArray(value)) throw new ConfigError(`\`${key}\` of ${this.owner} must be a list of windows such as { "days": ["sat"], "from": "02:00", "to": "05:00" }`);
    return value.map((entry, index) => {
      const owner = `window ${index + 1} of \`${key}\` of ${this.owner}`;
      if (typeof entry !== "object" || entry === null || Array.isArray(entry)) throw new ConfigError(`${owner} must be an object of days, from and to`);
      const read = new Reader(entry as Record<string, unknown>, owner);
      const days = read.list("days", [...day_names]).map((day) => day.toLowerCase().slice(0, 3));
      const wrong = days.find((day) => !day_names.includes(day as DayName));
      if (wrong !== undefined || days.length === 0) throw new ConfigError(`\`days\` of ${owner} must list days such as "mon" and "sat"`);
      const from = read.time_of_day("from");
      const to = read.time_of_day("to");
      if (from === null || to === null) throw new ConfigError(`${owner} needs \`from\` and \`to\`, times of day such as "02:00"`);
      return { days: [...new Set(days.map((day) => day_names.indexOf(day as DayName)))].sort(), from: from.hour * 60 + from.minute, to: to.hour * 60 + to.minute };
    });
  }

  time_of_day(key: string): TimeOfDay | null {
    const value = this.values[key];
    if (value === undefined || value === null || value === "") return null;
    const match = /^(\d{1,2}):(\d{2})$/.exec(String(value));
    if (match === null || Number(match[1]) > 23 || Number(match[2]) > 59) {
      throw new ConfigError(`\`${key}\` of ${this.owner} must be a time of day such as "02:30", not ${JSON.stringify(value)}`);
    }
    return { hour: Number(match[1]), minute: Number(match[2]) };
  }
}
