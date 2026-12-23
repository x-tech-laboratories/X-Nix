// What X-Nix runs beside the base app's server: its deployments, flakes, caches and hosts from the config, the agents
// that dial in, the poller, the fleet, provisioning, the push webhook and the pruning of old history. The base app
// starts them once the database is open and stops them before it closes; X-Nix's routes reach them through `own`.

// ── Imports ──────────────────────────────────────────────────────────────────

import { rm } from "node:fs/promises";
import { hostname } from "node:os";
import { join, resolve } from "node:path";

import type { HostContext, HostServices } from "@x-tech-laboratories/x-app/app/services";
import { parse_duration } from "@x-tech-laboratories/x-app/durations";
import { LocalAgent } from "@x-tech-laboratories/x-app/server/agents/local";
import { Notifier } from "@x-tech-laboratories/x-app/server/notify/channels";

import { operation_runner } from "../agent/tasks.ts";
import { nix_string, pushed_folder_variable, switch_folders_variable } from "../shared/operations.ts";
import { AgentPool } from "./agents/agent.ts";
import { create_hub, read_server_key, ServerKeyError, server_key_view, type Hub } from "./agents/hub.ts";

type ServerKey = ReturnType<typeof read_server_key>;
import { Cache } from "./cache.ts";
import { host_lookups, parse_config, read_config_file, type Config } from "./config.ts";
import { Deployment } from "./deployment.ts";
import { build_host_gate } from "./deployment/build_gate.ts";
import { Events } from "./events.ts";
import type { UnknownSystem } from "./deployment/core.ts";
import { candidate_builder } from "./deployment/jobs.ts";
import { Fleet } from "./fleet.ts";
import { Flake } from "./flake.ts";
import { GithubApp } from "./github_app.ts";
import { HeadWatcher } from "./head_watch.ts";
import { Host } from "./host.ts";
import { target_attributes } from "./nixos/attic.ts";
import { OverdueJobs } from "./overdue.ts";
import { cycle_log, Poller, type Watched } from "./poller.ts";
import { RunNudges } from "./run_nudges.ts";
import { github_repository } from "./nixos/flake.ts";
import { RevisionRecorder } from "./revisions.ts";
import { Provisioner } from "./provisioning.ts";
import { record_pulls } from "./pull_reports.ts";
import { apply_config, reload_notes, type ReloadOutcome } from "./reload.ts";
import { keep_pruning } from "./retention.ts";
import { stop_job } from "./runs.ts";
import { Store } from "./store.ts";
import { load_webhook_secret, Webhook } from "./webhook.ts";

// ── World ────────────────────────────────────────────────────────────────────

// Everything X-Nix's routes act on.
export interface NixWorld {
  store: Store;
  poller: Poller;
  hub: Hub;
  agents: AgentPool;
  fleet: Fleet;
  provisioner: Provisioner;
  webhook?: Webhook;
  github_app: GithubApp;
  // Watches the branches the flakes follow through the GitHub App.
  head_watch: HeadWatcher;
  // What the page calls this machine.
  server_name: string;
  // Reads the config file again and applies what may change without a restart, as SIGHUP does; null without a file or
  // when the file cannot be read, which leaves the running config as it was.
  reload_config: () => ReloadOutcome | null;
}

// ── Log ──────────────────────────────────────────────────────────────────────

// Where the services write what they start with and what they prune. X-App's base server has no logger of its own and
// writes its lines to standard output and error, which the journal keeps, so X-Nix's lines go the same way by default.
export interface ServerLog {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

export const console_log: ServerLog = {
  info: (message) => console.info(message),
  warn: (message) => console.warn(message),
  error: (message) => console.error(message),
};

// What the server says as its services start: what it watches, and what its environment leaves out.
export function startup_notes(facts: {
  webhook: boolean; config_path: string | null; server_key_fingerprint: string | null; hosts: number; flakes: number; deployments: number; caches: number;
}): { level: "info" | "warn"; message: string }[] {
  const notes: { level: "info" | "warn"; message: string }[] = [];
  if (facts.webhook) notes.push({ level: "info", message: "The push webhook takes deliveries at /api/webhook" });
  if (!facts.config_path) notes.push({ level: "warn", message: "X_NIX_CONFIG is not set, so there are no deployments to watch" });
  notes.push(facts.server_key_fingerprint === null
    ? { level: "warn", message: "X_NIX_SERVER_KEY_FILE is not set, so agents can tell this server only by its TLS certificate" }
    : { level: "info", message: `Agents that list this server's key check it by ${facts.server_key_fingerprint}` });
  notes.push({ level: "info", message: `Watching ${facts.hosts} hosts, ${facts.flakes} flakes, ${facts.deployments} deployments and ${facts.caches} caches` });
  return notes;
}

// ── Settings ─────────────────────────────────────────────────────────────────

// X-Nix's own settings, from the environment the NixOS module sets; signing in is the base app's, from the config file.
export interface NixSettings {
  server_name: string;
  webhook_secret_file: string | null;
  webhook_debounce_seconds: number;
  server_key_file: string | null;
  history_retention_seconds: number | null;
  local_agent: boolean;
  // The GitHub App the environment names, or null when the page makes one.
  github_app: { app_id: string; key_file: string } | null;
  // How often the head watcher asks GitHub where the followed branches point, in seconds; null never asks.
  head_poll_seconds: number | null;
  // What an automatic switch does with a host running a system no revision of its flake names: holds, or replaces it.
  unknown_system: UnknownSystem;
}

// The page announces changes at most once a second, as a running build writes its output many times a second.
const announce_interval_in_milliseconds = 1000;

function yes_or_no(value: string | undefined, fallback: string, variable: string): boolean {
  const answer = (value || fallback).toLowerCase();
  if (answer !== "yes" && answer !== "no") throw new Error(`${variable} must be yes or no`);
  return answer === "yes";
}

export function read_nix_settings(variables: NodeJS.ProcessEnv = process.env): NixSettings {
  const retention = variables.X_NIX_HISTORY_RETENTION || "180d";
  return {
    server_name: variables.X_NIX_SERVER_NAME || hostname(),
    webhook_secret_file: variables.X_NIX_WEBHOOK_SECRET_FILE || null,
    webhook_debounce_seconds: parse_duration(variables.X_NIX_WEBHOOK_DEBOUNCE || "10s", "X_NIX_WEBHOOK_DEBOUNCE"),
    server_key_file: variables.X_NIX_SERVER_KEY_FILE || null,
    history_retention_seconds: retention === "never" ? null : parse_duration(retention, "X_NIX_HISTORY_RETENTION"),
    local_agent: yes_or_no(variables.X_NIX_LOCAL_AGENT, "no", "X_NIX_LOCAL_AGENT"),
    github_app: github_app_setting(variables.X_NIX_GITHUB_APP_ID, variables.X_NIX_GITHUB_APP_KEY_FILE),
    head_poll_seconds: head_poll_setting(variables.X_NIX_HEAD_POLL || "10s"),
    unknown_system: unknown_system_setting(variables.X_NIX_UNKNOWN_SYSTEM || "hold"),
  };
}

// X_NIX_UNKNOWN_SYSTEM: hold or replace.
function unknown_system_setting(value: string): UnknownSystem {
  const answer = value.toLowerCase();
  if (answer !== "hold" && answer !== "replace") throw new Error("X_NIX_UNKNOWN_SYSTEM must be hold or replace");
  return answer;
}

// X_NIX_HEAD_POLL: a duration of at least a second, or off.
function head_poll_setting(value: string): number | null {
  if (value.toLowerCase() === "off") return null;
  const seconds = parse_duration(value, "X_NIX_HEAD_POLL");
  if (seconds < 1) throw new Error("X_NIX_HEAD_POLL must be at least 1s, or off");
  return seconds;
}

// The App named by X_NIX_GITHUB_APP_ID and X_NIX_GITHUB_APP_KEY_FILE, which go together.
function github_app_setting(app_id: string | undefined, key_file: string | undefined): NixSettings["github_app"] {
  if (!app_id && !key_file) return null;
  if (!app_id || !/^[0-9]+$/.test(app_id)) throw new Error("X_NIX_GITHUB_APP_ID must be the GitHub App's numeric id when X_NIX_GITHUB_APP_KEY_FILE is set");
  if (!key_file) throw new Error("X_NIX_GITHUB_APP_KEY_FILE must name the GitHub App's private key when X_NIX_GITHUB_APP_ID is set");
  return { app_id, key_file };
}

// A server key file that is named but cannot be used stops the server before it starts, so agents are never left
// checking nothing by mistake.
export function read_named_server_key(file: string | null, log: ServerLog = console_log): ServerKey | null {
  if (!file) return null;
  try {
    return read_server_key(file);
  } catch (error) {
    if (!(error instanceof ServerKeyError)) throw error;
    log.error(error.message);
    process.exit(2);
  }
}

// ── Services ─────────────────────────────────────────────────────────────────

export async function nix_services(
  context: HostContext, settings: NixSettings = read_nix_settings(), server_key: ServerKey | null = read_named_server_key(settings.server_key_file), log: ServerLog = console_log,
): Promise<HostServices> {
  const { server_name } = settings;
  const state_directory = context.profile;
  const config_path = context.config_file;
  // The file as the server started on it, against which a reload finds the base app's keys that changed.
  const raw_config = config_path ? read_config_file(config_path) : {};
  // Replaced when the config is read again, which every closure below reads through.
  let config: Config = parse_config(raw_config, server_name);
  // The base app opened the same file first, restoring a backup picked in Settings before either did.
  const store = new Store(String(context.config.database ?? join(state_directory, "x-nix.sqlite")));

  // No feature keeps option lists under the state folder, so any left there go.
  await rm(join(state_directory, "options"), { recursive: true, force: true });
  // The server's own host is served by the built-in agent, whose long runs keep their output under the state folder, or
  // by an agent of its own, so the server that answers the web needs no sudo.
  if (settings.local_agent) process.env[switch_folders_variable] ||= join(resolve(state_directory), "agent", "switches");
  if (settings.local_agent) process.env[pushed_folder_variable] ||= join(resolve(state_directory), "agent", "pushed");
  const local_agent = settings.local_agent ? new LocalAgent(join(state_directory, "agent"), { runner: operation_runner }) : null;
  const agents = new AgentPool(server_name, local_agent);
  agents.set_wake(config.wake_on_lan, config.keep_awake);
  build_host_gate.set_limits(config.hosts);
  // Every other host's agent dials in, and joins the pool once it proves its declared key.
  const hub = create_hub(agents, local_agent, {
    server_key,
    // Switches an agent ran on its own while the server was away join its deployments' job history once it reconnects.
    on_pulls: (host, pulls) => {
      const kept = record_pulls(store, poller.deployments.values(), host, server_name, pulls, Math.floor(Date.now() / 1000));
      events.pulls_reported(host);
      return kept;
    },
  });
  // Hosts X-Nix installed are accepted with the keys it made for them, unless the config declares the host's key itself.
  const accept_agent_keys = (provisioned: Map<string, string>) => hub.set_agent_keys(new Map([...provisioned, ...config.agents]));
  const provisioner = new Provisioner(config.provisioning, {
    store, agents, default_media_root_dir: resolve(state_directory, "media"),
    declared_hosts: () => new Set(config.agents.keys()),
    configured_flakes: () => [...config.flakes.map((flake) => flake.url), ...config.deployments.map((deployment) => deployment.flake), ...config.caches.map((cache) => cache.flake)],
    on_agent_keys: accept_agent_keys, server_public_line: () => server_key_view(hub)?.public_line ?? null,
  });
  accept_agent_keys(provisioner.agent_keys());
  // A host holds off its reboot and collection while a deployment on it switches, which the deployment refuses in turn while it collects.
  const deployments_on = (host_name: string) => () => config.deployments.filter((deployment) => (deployment.host ?? server_name) === host_name);
  const hosts = new Map(config.hosts.map((host_settings) => [host_settings.id, new Host(host_settings, { store, agents, deployments: deployments_on(host_settings.id) })]));
  // X-Nix's GitHub App: the one the environment names, or one made on the page and kept in the state folder. Each flake
  // job that reaches GitHub is handed a token of it.
  const github_app = new GithubApp({ environment: settings.github_app, state_directory: resolve(state_directory), server_name });
  // Every revision of a declared flake that a read, an update, the head watch, a push, an evaluation or a check finds,
  // ordered on its branch through the App's compare where it reaches the flake's GitHub repository.
  const revisions = new RevisionRecorder({
    store, github: github_app, warn: (message) => log.warn(message),
    repository: (flake_id) => github_repository(flakes.find((flake) => flake.id === flake_id)?.settings.url ?? "")?.name ?? null,
  });
  // Each cache pushes the target systems of the deployments it serves.
  const caches: Cache[] = config.caches.map((cache_settings) => new Cache(cache_settings, { store, agents, revisions, deployments: (): Deployment[] => deployments }));
  const deployments = config.deployments.map((deployment_settings) => new Deployment(deployment_settings, {
    store, agents, caches, host: hosts.get(deployment_settings.host ?? server_name), check_cache: (cache) => void poller.refresh(cache),
    read_flake: (flake_id) => {
      const flake = flakes.find((candidate) => candidate.id === flake_id);
      if (flake !== undefined) void poller.refresh(flake);
    },
    // The fleet's stages order automatic switches, so a later stage waits for the earlier ones to switch and soak.
    auto_switch_hold: (deployment, revision) => fleet.auto_switch_hold(deployment, revision),
    // Deployments evaluating the same flake on the same host share one evaluation pass.
    siblings: (): Deployment[] => deployments,
    revisions,
    unknown_system: settings.unknown_system,
  }));
  // An update or a read that found a new revision of a flake is the first event of its chain (see events.ts).
  const on_updated = (flake: Flake, job_id: number | null) => events.revision_recorded(flake, job_id);
  // An update checks the system of every deployment naming the flake whose attribute is known, and every target of its caches.
  const checked_attributes = (flake: Flake) => [...new Set([
    ...deployments.flatMap((deployment) => {
      const attribute = deployment.settings.flake_id === flake.id ? deployment.attribute() : null;
      return attribute === null ? [] : [`nixosConfigurations.${nix_string(attribute)}.config.system.build.toplevel`];
    }),
    ...caches.filter((cache) => cache.settings.flake_id === flake.id).flatMap((cache) => target_attributes(cache.settings)),
  ])];
  // A flake warns when the deployments switching to it by themselves would take an update nothing checked.
  const auto_switched_by = (flake: Flake) => deployments.filter((deployment) => deployment.settings.flake_id === flake.id && deployment.settings.auto_switch).map((deployment) => deployment.settings.name);
  // An update with check_update "build" builds the system of every deployment naming the flake whose attribute is known.
  const candidate_builders = (flake: Flake) => deployments.filter((deployment) => deployment.settings.flake_id === flake.id && deployment.attribute() !== null).map(candidate_builder);
  const flakes = config.flakes.map((flake_settings) => new Flake(flake_settings, {
    store, agents, on_updated, checked_attributes, auto_switched_by, candidate_builders, github: github_app, revisions,
  }));
  const poller = new Poller(deployments, cycle_log, caches, [provisioner], flakes, [...hosts.values()]);
  poller.follow_new_jobs(store);
  // What one owner's work changes for another is passed on as events: a revision, a job's end, an agent connecting.
  const events = new Events({
    store, poller, deployments: () => deployments, caches: () => caches, flakes: () => flakes, hosts: () => hosts.values(), server_name,
    // A later fleet stage's automatic switch is judged again as soon as an earlier stage it waits on moves.
    later_stages: (deployment) => fleet.later_stages(deployment),
    // A running fleet run advances as soon as any deployment's job finishes, rather than waiting for Fleet's timer.
    advance_fleet: () => void fleet.advance().catch(() => {}),
  });
  const stop_events = events.start();
  const on_connect = (status: { host: string }) => events.agent_connected(status.host);
  // New output or a run's end makes its owner poll at once rather than waiting out job_poll.
  const nudges = new RunNudges(store, agents, (owner_id) => poller.soon_for(owner_id));
  const fleet = new Fleet(poller.deployments, {
    store, settings: config.fleet, poke: (deployment) => poller.soon(deployment),
    stop_job: (job_id, by) => stop_job(store, agents, job_id, by, () => Math.floor(Date.now() / 1000)),
  });
  // A job running well past its time is noted in its owner's history and sent to the notification channels.
  const overdue_jobs = new OverdueJobs(store, new Notifier(config.notifications));
  const webhook = settings.webhook_secret_file ? new Webhook({
    secret: load_webhook_secret(settings.webhook_secret_file), debounce_in_seconds: settings.webhook_debounce_seconds, deployments: poller.deployments, store,
    evaluate: (deployment) => void poller.refresh(deployment), flakes: poller.flakes,
    read: (flake) => {
      flake.note_push();
      void poller.refresh(flake);
    },
    update: (flake, inputs) => void flake.update(`push to ${inputs}`, true).then((outcome) => outcome.ok && poller.soon(flake)),
  }) : undefined;

  // Every page hears of what changed, at most once a second.
  let waiting: NodeJS.Timeout | null = null;
  const announce = () => {
    waiting ??= setTimeout(() => {
      waiting = null;
      context.announce();
    }, announce_interval_in_milliseconds);
  };
  const stop_listening = store.on_change(announce);
  hub.on("connect", announce);
  hub.on("disconnect", announce);
  hub.on("connect", on_connect);

  // History older than the retention is pruned now and then, keeping what anything still names.
  const stop_pruning = keep_pruning(store, settings.history_retention_seconds, (message) => log.info(message));

  const notes = startup_notes({
    webhook: webhook !== undefined, config_path, server_key_fingerprint: server_key === null ? null : hub.server_key_fingerprint(),
    hosts: hosts.size, flakes: flakes.length, deployments: deployments.length, caches: caches.length,
  });
  for (const { level, message } of notes) log[level](message);

  const reload_config = (): ReloadOutcome | null => {
    if (!config_path) return null;
    let next_raw: Record<string, unknown>;
    let next: Config;
    try {
      next_raw = read_config_file(config_path);
      next = parse_config(next_raw, server_name);
    } catch (error) {
      log.error(`Kept the running config, as the config could not be read again: ${(error as Error).message}`);
      return null;
    }
    const { outcome, changed } = apply_config(config, next, { hosts: hosts.values(), flakes, deployments, caches, fleet }, raw_config, next_raw);
    // The config is what the running parts hold now, so what waits for a restart stays as it runs.
    const host_settings = [...hosts.values()].map((host) => host.settings);
    config = {
      ...config, hosts: host_settings, ...host_lookups(host_settings), fleet: fleet.settings,
      flakes: flakes.map((flake) => flake.settings), deployments: deployments.map((deployment) => deployment.settings), caches: caches.map((cache) => cache.settings),
    };
    agents.set_wake(config.wake_on_lan, config.keep_awake);
    build_host_gate.set_limits(config.hosts);
    accept_agent_keys(provisioner.agent_keys());
    for (const part of changed) poller.soon(part as unknown as Watched);
    for (const { level, message } of reload_notes(outcome)) log[level](message);
    return outcome;
  };
  const on_hangup = () => void reload_config();
  process.on("SIGHUP", on_hangup);

  poller.start();
  nudges.start();
  fleet.start_timer();
  overdue_jobs.start();

  // The branches the flakes follow are watched through the App, every X_NIX_HEAD_POLL.
  const head_watch = new HeadWatcher({ app: github_app, flakes: () => poller.flakes.values(), interval: settings.head_poll_seconds });
  head_watch.start();
  const world: NixWorld = { store, poller, hub, agents, fleet, provisioner, ...(webhook ? { webhook } : {}), github_app, head_watch, server_name, reload_config };
  return {
    own: world,
    stop: async () => {
      process.off("SIGHUP", on_hangup);
      stop_listening();
      hub.off("connect", announce);
      hub.off("disconnect", announce);
      hub.off("connect", on_connect);
      stop_events();
      if (waiting !== null) clearTimeout(waiting);
      stop_pruning();
      nudges.stop();
      head_watch.stop();
      const cycles = poller.stop();
      fleet.stop_timer();
      overdue_jobs.stop();
      // The store closes only once the poller's running cycles, which write to it, have ended.
      await cycles;
      store.close();
    },
  };
}
