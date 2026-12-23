// ── Imports ──────────────────────────────────────────────────────────────────

import { createReadStream, readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { FastifyInstance, FastifyReply } from "fastify";

import { register_agent_route } from "@x-tech-laboratories/x-app/server/agents/route";
import { register_webhook_route as register_forge_route } from "@x-tech-laboratories/x-app/server/forge_webhook";
import { metrics_content_type, render_metrics } from "@x-tech-laboratories/x-app/server/prometheus";

import { agent_gone_epoch, agent_statuses, server_key_view, type Hub } from "./agents/hub.ts";
import { read_only_download_text, refuses_download, started_by } from "./auth.ts";
import { with_job_for } from "./job_for.ts";
import { download_refusal, locate_product, product_stream } from "./builds.ts";
import type { Cache } from "./cache.ts";
import { type DeploymentSettings, type TimeOfDay } from "./config.ts";
import { action_ids, type ActionId, type Deployment } from "./deployment.ts";
import type { Flake } from "./flake.ts";
import { GithubAppError } from "./github_app.ts";
import { host_action_ids, type Host, type HostActionId } from "./host.ts";
import { serve } from "./route_schema.ts";
import type { Poller } from "./poller.ts";
import { build_link, targets } from "./nixos/attic.ts";
import { pushes_to_github } from "./nixos/commands.ts";
import { github_repository } from "./nixos/flake.ts";
import { collect_command } from "./nixos/garbage.ts";
import { agent_snippet, parse_install_request } from "./nixos/provision.ts";
import { metric_families, readiness, type Readiness } from "./metrics.ts";
import { clear_history } from "./retention.ts";
import { deployment_targets, flake_rollouts, revision_rollout } from "./rollouts.ts";
import { metric_names, sample_retention_in_seconds, type EventRow, type FlakeRevisionView, type JobKind, type Metric, type Sample, type Store } from "./store.ts";
import { agent_runs, forget_agent_run, stop_agent_run, stop_job, type AgentRunView } from "./runs.ts";
import type { NixWorld } from "./services.ts";
import { coverage_entry, drift_entry, type CoverageEntry, type DriftEntry } from "./summaries.ts";
import type { ListedJob, ProvisioningView, BuildsAnswer, HealthAnswer, FlakeView, FlakeRollout, HeadWatchView, HostView, DeploymentView, FleetView, CacheView, DeploymentEvaluations, DeploymentTarget, CacheEntryView, HostDeploymentView } from "../shared/api_types.ts";
export type { ProvisioningView, BuildsAnswer, HealthAnswer, ActionView, FlakeUser, FlakeView, GcView, HostView, DeploymentView, FleetView, CacheView } from "../shared/api_types.ts";

// ── Settings ─────────────────────────────────────────────────────────────────

const action_labels: Record<ActionId, string> = {
  build: "Build", switch: "Rebuild and switch", reboot: "Reboot",
  boot: "Rebuild for next boot", test: "Rebuild and test", "dry-activate": "Dry activate",
};

const confirmations: Partial<Record<ActionId, (name: string) => string>> = {
  reboot: (name) => `Reboot ${name}? Everything running on it stops until it is back up.`,
  switch: (name) => `Switch ${name} to the flake's system now, and boot it from now on?`,
  boot: (name) => `Make the flake's system the one ${name} boots next, without activating it now?`,
  test: (name) => `Activate the flake's system on ${name} now, without making it the one it boots?`,
};

const package_file = fileURLToPath(new URL("../../package.json", import.meta.url));

// ── Samples ──────────────────────────────────────────────────────────────────

// The spans samples are averaged over, each a whole share of a day so a chart's daily buckets take whole spans.
const sample_buckets_in_seconds = [300, 900, 1800, 3600, 7200, 10_800, 21_600, 43_200, 86_400];

// How many points each owner's metric gets at most, about one per pixel of a wide chart.
const points_per_series = 500;

// The most samples one answer holds, the newest kept, whatever the period and the number of hosts.
const max_samples_answered = 100_000;

// The shortest span that keeps a period to the points a chart shows, so a month of five-minute readings of every host
// is not sent whole.
export function sample_bucket_seconds(period_in_seconds: number): number {
  return sample_buckets_in_seconds.find((bucket) => period_in_seconds / bucket <= points_per_series) ?? sample_buckets_in_seconds.at(-1)!;
}

// ── Views ────────────────────────────────────────────────────────────────────

function clock(at: TimeOfDay | null): string | null {
  return at === null ? null : `${String(at.hour).padStart(2, "0")}:${String(at.minute).padStart(2, "0")}`;
}

// Reads the deployment's evaluation and reading once for the whole view, which checks them many times.
export function deployment_view(deployment: Deployment): DeploymentView {
  return deployment.viewed(() => view_of_deployment(deployment));
}

function view_of_deployment(deployment: Deployment): DeploymentView {
  const settings: DeploymentSettings = deployment.settings;
  return {
    id: settings.id,
    name: settings.name,
    host: settings.host,
    flake: settings.flake,
    flake_id: settings.flake_id,
    configuration: settings.configuration,
    tags: settings.tags,
    pin: deployment.pin(),
    configured_pin: settings.pin,
    pin_overridden: deployment.pin_overridden(),
    sync_pending: deployment.sync_pending(),
    agents: { eval: deployment.agent_for("eval"), build: deployment.agent_for("build"), switch: deployment.agent_for("switch") },
    build_agents: settings.build_agents,
    schedule: { build: clock(settings.build_at) },
    auto_switch: settings.auto_switch,
    direct_on: settings.direct_on,
    host_name: deployment.host?.name ?? null,
    cache_id: settings.cache_id,
    evaluated_by: deployment.evaluating_cache()?.cache.id ?? null,
    reading: deployment.reading(),
    evaluation: deployment.evaluation(),
    evaluating: deployment.running_evaluation() !== null,
    running_job: deployment.running_job(),
    actions: action_ids.map((id) => ({
      id,
      label: action_labels[id],
      refusal: deployment.action_refusal(id),
      confirm: confirmations[id]?.(settings.name) ?? null,
    })),
    safety: {
      pre_switch_checks: [...settings.pre_switch_checks, ...settings.host_pre_switch_checks.map((name) => `the host's ${name}`)], magic_rollback: settings.magic_rollback, activation_timeout: settings.activation_timeout,
      confirm_timeout: settings.confirm_timeout, health_commands: [...settings.health_commands, ...settings.host_health_commands.map((name) => `the host's ${name}`)], health_urls: settings.health_urls,
      health_period: settings.health_period, health_timeout: settings.health_timeout, inhibit_sleep: settings.inhibit_sleep,
      close_nix_lock_holders: settings.close_nix_lock_holders,
    },
  };
}

function cache_view(cache: Cache, store_state: Store, deployments: Iterable<Deployment>): CacheView {
  const settings = cache.settings;
  return {
    id: settings.id,
    name: settings.name,
    host: cache.host(),
    hosts: settings.hosts,
    flake: settings.flake,
    flake_id: settings.flake_id,
    cache_url: settings.cache_url,
    interval: settings.interval,
    build_at: clock(settings.build_at),
    scheduled_build: store_state.evaluation<{ scheduled_build?: number }>(cache.id)?.scheduled_build ?? null,
    deployments: [...deployments].filter((deployment) => deployment.settings.cache_id === settings.id).map(({ settings: { id, name } }) => ({ id, name })),
    can_push: settings.push_command !== null,
    build_all_refusal: cache.build_all_refusal(),
    gc_unit: settings.gc_unit,
    collect_refusal: cache.collect_refusal(),
    reading: cache.reading(),
    server_urls: { info: settings.info_url, health: settings.health_url, metrics: settings.metrics_url },
    server: cache.server_reading(),
    running_job: cache.running_job(),
    targets: targets(settings).map(([name, installable]) => ({
      name, installable, build_link: build_link(settings, name), kept_only_in_cache: settings.drop_pushed.includes(name),
      refusals: { build: cache.action_refusal("build", name), push: cache.action_refusal("push", name) },
    })),
  };
}

const host_action_labels: Record<HostActionId, string> = { collect: "Collect garbage", reboot: "Reboot", wake: "Wake" };

const host_confirmations: Record<HostActionId, (name: string) => string | null> = {
  collect: (name) => `Collect garbage on ${name}? The generations it deletes can no longer be booted or rolled back to.`,
  reboot: (name) => `Reboot ${name}? Everything running on it stops until it is back up.`,
  wake: () => null,
};

function host_view(host: Host, poller: Poller, hub: Hub | undefined, own_host: string | null, wake_failed: boolean): HostView {
  const settings = host.settings;
  const deployments = [...poller.deployments.values()].filter((deployment) => deployment.host === host);
  const reading = deployments.map((deployment) => deployment.reading()).find((candidate) => candidate !== null) ?? null;
  const connection = hub === undefined ? null : (agent_statuses(hub).find((entry) => entry.host === host.name)?.status ?? null);
  const gc = settings.gc;
  return {
    name: host.name,
    display_name: settings.name,
    own: host.name === own_host,
    agent_key: settings.agent_key !== null,
    agent: connection === null ? null : { agent_version: connection.agent_version, connected_epoch: connection.connected_epoch, signed_messages: connection.signed_messages },
    agent_gone_epoch: hub === undefined || connection !== null ? null : agent_gone_epoch(hub, host.name),
    wake_failed,
    wake: settings.wake === null ? null : { mac: settings.wake.mac, broadcast: settings.wake.broadcast, via: settings.wake.via, timeout: settings.wake.timeout },
    keep_awake: settings.keep_awake,
    interval: settings.interval,
    gc: gc === null ? null : {
      unit: gc.unit, timer: gc.timer, store: gc.store, max_age: gc.max_age, warning: gc.warning, threshold: gc.threshold,
      command: collect_command(gc, settings.require_sudo), collect_at: clock(gc.collect_at),
    },
    boot: settings.boot,
    reading: host.reading(),
    state: host.state(),
    running_job: host.running_job(),
    // Wake is offered only on a host that can be woken.
    actions: host_action_ids.filter((id) => id !== "wake" || settings.wake !== null).map((id) => ({ id: id as ActionId, label: host_action_labels[id], refusal: host.action_refusal(id), confirm: host_confirmations[id](settings.name) })),
    next_boot_refusal: host.next_boot_refusal(host.reading()?.boot?.entries[0]?.id ?? ""),
    system: reading === null ? null : { current: reading.current, booted: reading.booted, version: reading.version, reboot_required: reading.reboot_required },
    deployments: deployments.map(({ settings: { id, name } }) => ({ id, name })),
  };
}

function flake_view(flake: Flake, poller: Poller, head_watch: HeadWatchView): FlakeView {
  const settings = flake.settings;
  const state = flake.state();
  const users = (entries: Iterable<{ settings: { id: string; name: string; flake_id: string | null } }>) =>
    [...entries].filter((entry) => entry.settings.flake_id === settings.id).map(({ settings: { id, name } }) => ({ id, name }));
  return {
    id: settings.id,
    name: settings.name,
    host: settings.host,
    url: settings.url,
    interval: settings.interval,
    update_at: clock(settings.update_at),
    scheduled_update: state.scheduled_update ?? null,
    update_every: settings.update_every,
    input_heads: flake.input_heads(),
    head_watch,
    update_refusal: flake.update_refusal(),
    pushes_to: pushes_to_github(settings) ? github_repository(settings.url)!.ssh_url : null,
    commit_author: settings.commit_author,
    commit_message: settings.commit_message,
    max_input_age: settings.max_input_age,
    reading: flake.reading_view(),
    last_update: state.last_update ?? null,
    running_job: flake.running_job(),
    deployments: users(poller.deployments.values()),
    caches: users(poller.caches.values()),
  };
}

// ── App ──────────────────────────────────────────────────────────────────────

// Reaches the parts as they are when it is used, so routes registered before the services start find them then.
export function lazy<Target extends object>(get: () => Target): Target {
  return new Proxy({} as Target, {
    get: (_target, key) => {
      const target = get() as Target | undefined;
      // A part the server runs without, such as the hub in a test, has nothing to give.
      if (target === undefined || target === null) return undefined;
      const value: unknown = Reflect.get(target, key);
      return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
    has: (_target, key) => {
      const target = get() as Target | undefined;
      return target !== undefined && target !== null && Reflect.has(target, key);
    },
  });
}

// X-Nix's own routes on the base app's server, each reaching the parts the services started; the base signs callers
// in, serves the page, the change feed, MCP and the backups.
export async function register_nix_routes(app: FastifyInstance, world: () => NixWorld): Promise<void> {
  const version = (JSON.parse(readFileSync(package_file, "utf8")) as { version: string }).version;
  const started_epoch = Math.floor(Date.now() / 1000);
  const options = lazy(world);
  const store = lazy(() => world().store);
  const poller = lazy(() => world().poller);
  const fleet = lazy(() => world().fleet);
  const server_name = () => world().server_name;
  // How the server watches branch heads; a world without a head watcher, as in tests, watches none.
  const head_watch_view = (): HeadWatchView => world().head_watch?.view() ?? {
    state: "off", detail: "No head watcher runs", interval: null, polled_epoch: null, next_epoch: null, branches: 0, refused: [], rate_remaining: null,
  };
  // Before the services start, or on a server with no hub, no agent is let in.
  const no_hub = { close: () => undefined, admit: () => ({ error: "X-Nix is still starting", reason: "starting" }), hold_pending_login: () => null } as unknown as NixWorld["hub"];
  await register_agent_route(app, lazy(() => {
    try {
      return world().hub ?? no_hub;
    } catch {
      // Before the services start, no agent is let in.
      return no_hub;
    }
  }));
  // A push before the services started, or with no secret, is refused, and the forge sends it again.
  await register_forge_route(app, {
    receive: (address, headers, body) => world().webhook?.receive(address, headers, body) ?? { status: 404, body: { message: "The push webhook is off" } },
    close: () => {
      try {
        world().webhook?.close();
      } catch {
        // A server closed before its services started has no webhook to close.
      }
    },
  });

  const find = (id: string, reply: FastifyReply): Deployment | null => {
    const deployment = poller.deployments.get(id) ?? null;
    if (deployment === null) void reply.code(404).send({ error: `No deployment named '${id}'` });
    return deployment;
  };

  serve(app, "get_health", async (): Promise<HealthAnswer> => ({ name: "X-Nix", version, server_name: server_name(), started_epoch }));

  // Ready once the services started, the store answers and the poller keeps cycling; 503 with what is wrong otherwise.
  app.get("/api/ready", async (_request, reply): Promise<Readiness> => {
    let answer: Readiness;
    try {
      const own = world();
      answer = readiness({ store: own.store, poller: own.poller }, Math.floor(Date.now() / 1000));
    } catch (error) {
      answer = { ready: false, problems: [error instanceof Error ? error.message : String(error)], last_tick_epoch: null };
    }
    return reply.code(answer.ready ? 200 : 503).send(answer);
  });

  // The fleet's state for Prometheus, to any signed-in user or token, a read-only one included.
  app.get("/api/metrics", async (_request, reply) => {
    const own = world();
    return reply.type(metrics_content_type).send(render_metrics(metric_families({ store: own.store, poller: own.poller, ...(own.hub ? { hub: own.hub } : {}) })));
  });

  // Each host with a declared agent key, and whether its agent is connected.
  serve(app, "list_agents", async () => (options.hub === undefined ? [] : agent_statuses(options.hub)));

  // ── Hosts ────────────────────────────────────────────────────────────────

  const find_host = (name: string, reply: FastifyReply): Host | null => {
    const host = poller.hosts.get(name) ?? null;
    if (host === null) void reply.code(404).send({ error: `No host named '${name}'` });
    return host;
  };
  // The server's own host counts as its own only when the server works on it itself rather than through its agent.
  const view_of = (host: Host) => host_view(host, poller, options.hub, options.agents?.has_own_agent === false ? null : server_name(), options.agents?.wake_failed_epoch(host.name) != null);

  serve(app, "list_hosts", async (): Promise<HostView[]> => [...poller.hosts.values()].map(view_of));

  serve(app, "get_host", async (request, reply) => {
    const host = find_host(request.params.name, reply);
    return host === null ? reply : view_of(host);
  });

  // Reads the store and the boot entries now, unless a collection is running.
  serve(app, "refresh_host", async (request, reply) => {
    const host = find_host(request.params.name, reply);
    if (host === null) return reply;
    await poller.refresh(host);
    return view_of(host);
  });

  serve(app, "run_host_action", async (request, reply) => {
    const host = find_host(request.params.name, reply);
    if (host === null) return reply;
    const outcome = await host.act(request.params.action, started_by(request.viewer));
    if (outcome.ok) poller.soon(host);
    return reply.code(outcome.ok ? 200 : 409).send(outcome);
  });

  // The long runs the host's agent holds, each with the job following it, if any.
  serve(app, "list_host_runs", async (request, reply): Promise<AgentRunView[] | FastifyReply> => {
    const host = find_host(request.params.name, reply);
    if (host === null) return reply;
    if (options.agents === undefined) return reply.code(503).send({ error: "No agents to ask" });
    try {
      return await agent_runs(store, options.agents, host.name);
    } catch (error) {
      return reply.code(502).send({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  // Stops one of the agent's runs, or removes an ended one's folder.
  serve(app, "run_host_run_action", async (request, reply) => {
    const host = find_host(request.params.name, reply);
    if (host === null) return reply;
    const { run_id, action } = request.params;
    if (options.agents === undefined) return reply.code(503).send({ error: "No agents to ask" });
    const outcome = action === "stop"
      ? await stop_agent_run(store, options.agents, host.name, run_id, started_by(request.viewer), () => Math.floor(Date.now() / 1000))
      : await forget_agent_run(store, options.agents, host.name, run_id);
    const job = outcome.job_id === null ? null : store.job(outcome.job_id);
    if (job !== null) poller.soon_for(job.deployment_id);
    return reply.code(outcome.ok ? 200 : 409).send(outcome);
  });

  // Sets the entry the host boots into once, rebooting into it at once when asked.
  serve(app, "set_next_boot", async (request, reply) => {
    const host = find_host(request.params.name, reply);
    if (host === null) return reply;
    const outcome = await host.set_next_boot(request.body.entry, request.body.reboot === true, started_by(request.viewer));
    return reply.code(outcome.ok ? 200 : 409).send(outcome);
  });

  serve(app, "list_host_events", async (request, reply): Promise<EventRow[] | FastifyReply> => {
    const host = find_host(request.params.name, reply);
    return host === null ? reply : store.events(host.id);
  });

  // ── Flakes ───────────────────────────────────────────────────────────────

  const find_flake = (id: string, reply: FastifyReply): Flake | null => {
    const flake = poller.flakes.get(id) ?? null;
    if (flake === null) void reply.code(404).send({ error: `No flake named '${id}'` });
    return flake;
  };

  serve(app, "list_flakes", async (): Promise<FlakeView[]> => [...poller.flakes.values()].map((flake) => flake_view(flake, poller, head_watch_view())));

  serve(app, "get_flake", async (request, reply) => {
    const flake = find_flake(request.params.id, reply);
    return flake === null ? reply : flake_view(flake, poller, head_watch_view());
  });

  // Reads the flake's metadata now, unless an update is running.
  serve(app, "refresh_flake", async (request, reply) => {
    const flake = find_flake(request.params.id, reply);
    if (flake === null) return reply;
    await poller.refresh(flake);
    return flake_view(flake, poller, head_watch_view());
  });

  serve(app, "update_flake", async (request, reply) => {
    const flake = find_flake(request.params.id, reply);
    if (flake === null) return reply;
    const outcome = await flake.update(started_by(request.viewer));
    if (outcome.ok) poller.soon(flake);
    return reply.code(outcome.ok ? 200 : 409).send(outcome);
  });

  // The flake's revisions newest first, each with how many kept jobs work on it and its rollout progress.
  serve(app, "list_flake_revisions", async (request, reply): Promise<FlakeRevisionView[] | FastifyReply> => {
    const flake = find_flake(request.params.id, reply);
    if (flake === null) return reply;
    const rows = store.revisions(flake.id, Math.min(500, request.query.limit ?? 50));
    const deployments = [...poller.deployments.values()].filter((d) => d.settings.flake_id === flake.id);
    const target_map = deployment_targets(deployments);
    return rows.map((row) => ({ ...row, rollout: revision_rollout(row, deployments, store, target_map) }));
  });

  // The latest revision rollout of every flake that has at least one recorded revision.
  serve(app, "list_rollouts", async (): Promise<FlakeRollout[]> => flake_rollouts(poller, store));

  serve(app, "list_flake_events", async (request, reply): Promise<EventRow[] | FastifyReply> => {
    const flake = find_flake(request.params.id, reply);
    return flake === null ? reply : store.events(flake.id);
  });

  // ── Deployments ──────────────────────────────────────────────────────────

  // Whether each host runs what its flake builds, from what the deployments last read, for other apps to watch.
  serve(app, "get_drift", async (): Promise<DriftEntry[]> => [...poller.deployments.values()].map(drift_entry));

  serve(app, "list_deployments", async (): Promise<DeploymentView[]> => [...poller.deployments.values()].map(deployment_view));

  serve(app, "get_deployment", async (request, reply) => {
    const deployment = find(request.params.id, reply);
    return deployment === null ? reply : deployment_view(deployment);
  });

  // Reads the host and evaluates the flake now, unless an evaluation is already running.
  serve(app, "refresh_deployment", async (request, reply) => {
    const deployment = find(request.params.id, reply);
    if (deployment === null) return reply;
    await poller.refresh(deployment);
    return deployment_view(deployment);
  });

  serve(app, "run_deployment_action", async (request, reply) => {
    const deployment = find(request.params.id, reply);
    if (deployment === null) return reply;
    const outcome = await deployment.act(request.params.action, started_by(request.viewer));
    if (outcome.ok) poller.soon(deployment);
    return reply.code(outcome.ok ? 200 : 409).send(outcome);
  });

  // Fixes the deployment at a commit or tag, follows the branch head with null, or goes back to the settings' pin with reset.
  serve(app, "pin_deployment", async (request, reply) => {
    const deployment = find(request.params.id, reply);
    if (deployment === null) return reply;
    const { pin, reset = false } = request.body;
    if (!reset && pin === undefined) return reply.code(400).send({ error: "Give the pin as `pin`, null to follow the branch head, or `reset`" });
    const outcome = await deployment.set_pin(pin?.trim() || null, reset);
    if (outcome.ok) void poller.refresh(deployment);
    return reply.code(outcome.ok ? 200 : 409).send(outcome);
  });

  // Forgets the automatic switch's attempts at the target's system, lifting its lock.
  serve(app, "clear_switch_attempts", async (request, reply) => {
    const deployment = find(request.params.id, reply);
    if (deployment === null) return reply;
    const outcome = await deployment.clear_switch_attempts(started_by(request.viewer));
    if (outcome.ok) poller.soon(deployment);
    return reply.code(outcome.ok ? 200 : 409).send(outcome);
  });

  // The packages a switch would add, remove and change, compared on the host unless the last diff compared the same closures.
  serve(app, "diff_deployment", async (request, reply) => {
    const deployment = find(request.params.id, reply);
    if (deployment === null) return reply;
    return deployment.diff(request.body.force === true, started_by(request.viewer));
  });

  serve(app, "list_generations", async (request, reply) => {
    const deployment = find(request.params.id, reply);
    if (deployment === null) return reply;
    const answer = await deployment.generations();
    return answer.error === null ? answer : reply.code(502).send(answer);
  });

  // The closure size of each system generation, read apart from the list as it takes longer.
  serve(app, "list_generation_sizes", async (request, reply) => {
    const deployment = find(request.params.id, reply);
    if (deployment === null) return reply;
    const answer = await deployment.generation_sizes();
    return answer.error === null ? answer : reply.code(502).send(answer);
  });

  // Activates an earlier generation of the system profile, with an optional reason kept in the history.
  serve(app, "roll_back_deployment", async (request, reply) => {
    const deployment = find(request.params.id, reply);
    if (deployment === null) return reply;
    const { generation, reason = "" } = request.body;
    const outcome = await deployment.roll_back(generation, reason.trim() || "asked for from the page", started_by(request.viewer));
    if (outcome.ok) poller.soon(deployment);
    return reply.code(outcome.ok ? 200 : 409).send(outcome);
  });

  // A closure's dependency graph: the running system's, the flake's, or a generation's.
  serve(app, "get_closure", async (request, reply) => {
    const deployment = find(request.params.id, reply);
    if (deployment === null) return reply;
    const { which = "current", generation } = request.query;
    const answer = await deployment.closure(generation === undefined ? { which } : { generation });
    return answer.error === null ? answer : reply.code(502).send(answer);
  });

  serve(app, "list_deployment_events", async (request, reply): Promise<EventRow[] | FastifyReply> => {
    const deployment = find(request.params.id, reply);
    return deployment === null ? reply : store.events(deployment.id);
  });

  // The deployment's target revision and its evaluations per revision.
  serve(app, "list_deployment_evaluations", async (request, reply): Promise<DeploymentEvaluations | FastifyReply> => {
    const deployment = find(request.params.id, reply);
    return deployment === null ? reply : deployment.evaluations(Math.min(200, request.query.limit ?? 20));
  });

  // What the deployment's target revision has come to: its evaluation, the builds of its system and the caches holding it.
  serve(app, "get_deployment_target", async (request, reply): Promise<DeploymentTarget | FastifyReply> => {
    const deployment = find(request.params.id, reply);
    return deployment === null ? reply : deployment.target();
  });

  // The switches of the deployment's host, the latest first.
  serve(app, "list_host_deployments", async (request, reply): Promise<HostDeploymentView[] | FastifyReply> => {
    const deployment = find(request.params.id, reply);
    return deployment === null ? reply : deployment.host_deployments(Math.min(200, request.query.limit ?? 20));
  });

  // ── Fleet ────────────────────────────────────────────────────────────────

  serve(app, "get_fleet", async (): Promise<FleetView> => ({
    freeze: store.fleet_freeze(),
    parallel: fleet.settings.parallel, stages: fleet.settings.stages, sync_timeout: fleet.settings.sync_timeout, soak: fleet.settings.soak,
    approve_stages: fleet.settings.approve_stages, tags: fleet.tags(), runs: fleet.runs(),
  }));

  // The ids a selector such as "web-* @canary" picks.
  serve(app, "select_deployments", async (request, reply) => {
    const { selector } = request.query;
    const problem = fleet.selector_problem(selector);
    return problem === null ? fleet.select(selector).map((deployment) => deployment.id) : reply.code(400).send({ error: problem });
  });

  serve(app, "start_fleet_run", async (request, reply) => {
    const outcome = await fleet.start(request.body, started_by(request.viewer));
    return reply.code(outcome.ok ? 200 : 409).send(outcome);
  });

  // Deletes the whole history, keeping what is still in use, and notes who cleared it.
  serve(app, "clear_history", async (request) => {
    const now = Math.floor(Date.now() / 1000);
    const cleared = clear_history(store, now);
    const by = started_by(request.viewer);
    for (const deployment of poller.deployments.values()) store.add_event(deployment.id, now, "info", `History cleared by ${by}`);
    return { ok: true, cleared };
  });

  // Freezes every automatic switch, scheduled Build, Build all and flake update across the fleet, or thaws them.
  serve(app, "set_fleet_freeze", async (request) => {
    const { frozen, reason = "" } = request.body;
    const by = started_by(request.viewer);
    const was = store.fleet_freeze();
    store.set_fleet_freeze(frozen ? { reason: reason.trim(), by, since_epoch: was?.since_epoch ?? Math.floor(Date.now() / 1000) } : null);
    if (frozen !== (was !== null)) {
      const text = frozen ? `Fleet frozen by ${by}${reason.trim() ? `: ${reason.trim()}` : ""}` : `Fleet thawed by ${by}`;
      for (const deployment of poller.deployments.values()) store.add_event(deployment.id, Math.floor(Date.now() / 1000), frozen ? "warning" : "info", text);
    }
    // Every deployment judges its automatic switch again, so its page says why it holds or that it goes on.
    for (const deployment of poller.deployments.values()) poller.soon(deployment);
    return { ok: true, freeze: store.fleet_freeze() };
  });

  // ── GitHub App ───────────────────────────────────────────────────────────

  const github_app = lazy(() => world().github_app);
  const github_refusal = (error: unknown, reply: FastifyReply) => {
    if (error instanceof GithubAppError) return reply.code(409).send({ error: error.message });
    throw error;
  };

  serve(app, "get_github_app", async () => github_app.view());

  // The page posts the manifest to GitHub itself, in the person's own browser, so the server needs no address GitHub can reach.
  serve(app, "start_github_app", async (request, reply) => {
    const { origin, organization = "" } = request.body;
    try {
      return github_app.start_manifest(origin, organization.trim() === "" ? null : organization.trim());
    } catch (error) {
      return github_refusal(error, reply);
    }
  });

  serve(app, "disconnect_github_app", async (_request, reply) => {
    try {
      github_app.disconnect();
      return { ok: true };
    } catch (error) {
      return github_refusal(error, reply);
    }
  });

  // GitHub sends the browser back here with a one-time code once the person made the App, and the state the page was
  // handed, which is all that lets this open path in. The App is kept and the browser goes on to install it.
  app.get<{ Querystring: { code?: string; state?: string } }>("/api/github/app/created", async (request, reply) => {
    try {
      return reply.redirect(await github_app.finish_manifest(request.query.code ?? "", request.query.state ?? ""));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return reply.code(error instanceof GithubAppError ? 400 : 502).type("text/plain").send(`X-Nix could not keep the GitHub App: ${message}`);
    }
  });

  serve(app, "get_fleet_run", async (request, reply) => {
    const run = fleet.run(request.params.id);
    return run ?? reply.code(404).send({ error: "No such fleet run" });
  });

  // Skips the hosts not yet started, and with `jobs` true also stops the jobs of those running.
  serve(app, "stop_fleet_run", async (request, reply) => {
    const outcome = await fleet.stop(request.params.id, { jobs: request.body.jobs === true, by: started_by(request.viewer) });
    return reply.code(outcome.ok ? 200 : outcome.run === null ? 404 : 409).send(outcome);
  });

  // Lets a staged run held for approval start its next stage.
  serve(app, "approve_fleet_run", async (request, reply) => {
    const outcome = await fleet.approve(request.params.id, started_by(request.viewer));
    return reply.code(outcome.ok ? 200 : outcome.run === null ? 404 : 409).send(outcome);
  });

  // ── Caches ───────────────────────────────────────────────────────────────

  const find_cache = (id: string, reply: FastifyReply): Cache | null => {
    const cache = poller.caches.get(id) ?? null;
    if (cache === null) void reply.code(404).send({ error: `No cache named '${id}'` });
    return cache;
  };

  // Whether each cache holds every target built from the latest revision, from what its checks last found.
  serve(app, "get_coverage", async (): Promise<CoverageEntry[]> => [...poller.caches.values()].map(coverage_entry));

  serve(app, "list_caches", async (): Promise<CacheView[]> => [...poller.caches.values()].map((cache) => cache_view(cache, store, poller.deployments.values())));

  serve(app, "get_cache", async (request, reply) => {
    const cache = find_cache(request.params.id, reply);
    return cache === null ? reply : cache_view(cache, store, poller.deployments.values());
  });

  // The cache's entries per store path, with the target each is and the revisions that name it.
  serve(app, "list_cache_entries", async (request, reply): Promise<CacheEntryView[] | FastifyReply> => {
    const cache = find_cache(request.params.id, reply);
    return cache === null ? reply : cache.entries(Math.min(1000, request.query.limit ?? 200));
  });

  // Checks every target now, unless a job is already running.
  serve(app, "refresh_cache", async (request, reply) => {
    const cache = find_cache(request.params.id, reply);
    if (cache === null) return reply;
    await poller.refresh(cache);
    return cache_view(cache, store, poller.deployments.values());
  });

  // Builds every target in one job.
  serve(app, "build_all_targets", async (request, reply) => {
    const cache = find_cache(request.params.id, reply);
    if (cache === null) return reply;
    const outcome = await cache.build_all(started_by(request.viewer));
    if (outcome.ok) poller.soon(cache);
    return reply.code(outcome.ok ? 200 : 409).send(outcome);
  });

  // Starts the cache server's garbage collection unit in one job.
  serve(app, "collect_cache", async (request, reply) => {
    const cache = find_cache(request.params.id, reply);
    if (cache === null) return reply;
    const outcome = await cache.collect(started_by(request.viewer));
    if (outcome.ok) poller.soon(cache);
    return reply.code(outcome.ok ? 200 : 409).send(outcome);
  });

  serve(app, "run_cache_action", async (request, reply) => {
    const cache = find_cache(request.params.id, reply);
    if (cache === null) return reply;
    const outcome = await cache.act(request.params.action, request.params.name, started_by(request.viewer));
    if (outcome.ok) poller.soon(cache);
    return reply.code(outcome.ok ? 200 : 409).send(outcome);
  });

  serve(app, "list_cache_events", async (request, reply): Promise<EventRow[] | FastifyReply> => {
    const cache = find_cache(request.params.id, reply);
    return cache === null ? reply : store.events(cache.id);
  });

  // ── Provisioning ─────────────────────────────────────────────────────────

  const provisioner = lazy(() => world().provisioner);
  {
    const server_key = () => server_key_view(options.hub);
    serve(app, "get_provisioning", async (): Promise<ProvisioningView> => ({
      own_host: provisioner.own_host,
      install_refusal: provisioner.install_refusal(),
      install_agent: provisioner.settings.install_agent,
      ssh_key: provisioner.settings.ssh_key,
      agent_key_path: provisioner.settings.agent_key_path,
      media_root_dir: provisioner.media_root_dir,
      agent_snippet: agent_snippet("<host>", provisioner.settings.agent_key_path, provisioner.settings.agent_url ?? "wss://x-nix.example/api/agent", server_key()?.public_line ?? null),
      server_key: server_key(),
      installs: provisioner.installs(),
      media: provisioner.media(),
      provisioned_agents: provisioner.provisioned_agents(),
    }));

    // Starts an install once the person has typed the target's address to confirm its disks are wiped.
    app.post<{ Body: Record<string, unknown> }>("/api/provisioning/install", async (request, reply) => {
      const parsed = parse_install_request(request.body);
      if (typeof parsed === "string") return reply.code(400).send({ error: parsed });
      if (request.body?.confirm !== parsed.address) return reply.code(400).send({ error: `Type the target's address, ${parsed.address}, to confirm its disks are wiped` });
      const outcome = await provisioner.install(parsed, started_by(request.viewer));
      if (outcome.ok) poller.soon(provisioner);
      return reply.code(outcome.ok ? 200 : 409).send(outcome);
    });

    // Builds install media for a deployment's flake and configuration, or for an allowed flake and configuration named.
    serve(app, "build_media", async (request, reply) => {
      const { format, deployment: deployment_id } = request.body;
      let owner: string;
      let flake = request.body.flake ?? "";
      let configuration = request.body.configuration ?? "";
      if (deployment_id !== undefined && deployment_id !== "") {
        const deployment = poller.deployments.get(deployment_id);
        if (deployment === undefined) return reply.code(404).send({ error: `No deployment named '${deployment_id}'` });
        owner = deployment.id;
        flake = deployment.settings.flake ?? "";
        configuration = configuration || (deployment.settings.configuration ?? "");
      } else {
        // Kept apart from any deployment, flake or cache that shares the configuration's name, as a host's jobs are.
        owner = `media:${configuration.trim()}`;
      }
      for (const [name, value] of [["flake", flake], ["configuration", configuration]] as const) {
        if (value.trim() === "" || /[\n\r\0]/.test(value)) return reply.code(400).send({ error: `Name the ${name} to build from` });
      }
      const outcome = await provisioner.build_media({ owner, flake: flake.trim(), configuration: configuration.trim(), format }, started_by(request.viewer));
      if (outcome.ok) poller.soon(provisioner);
      return reply.code(outcome.ok ? 200 : 409).send(outcome);
    });

    // Sends one file of a built medium, only ever from inside its store path.
    app.get<{ Params: { id: string }; Querystring: { path?: string } }>("/api/provisioning/media/:id/download", async (request, reply) => {
      if (refuses_download(request.viewer)) return reply.code(403).send({ error: read_only_download_text });
      const found = provisioner.media_download(Number(request.params.id), request.query.path ?? "");
      if ("error" in found) return reply.code(404).send({ error: found.error });
      reply.header("content-type", "application/octet-stream");
      reply.header("content-length", statSync(found.file).size);
      reply.header("content-disposition", `attachment; filename="${found.name.replace(/[^A-Za-z0-9._+-]/g, "_")}"`);
      return reply.send(createReadStream(found.file));
    });

    serve(app, "remove_media", async (request, reply) => {
      const outcome = provisioner.remove_media(request.params.id);
      return reply.code(outcome.ok ? 200 : 409).send(outcome);
    });

    // Stops accepting the agent key X-Nix made for an installed host.
    serve(app, "forget_agent", async (request, reply) => {
      if (!provisioner.forget_agent(request.params.host)) return reply.code(404).send({ error: `No key was made for '${request.params.host}'` });
      return { ok: true, message: `Stopped accepting ${request.params.host}'s agent key`, job_id: null };
    });
  }

  // ── Jobs ─────────────────────────────────────────────────────────────────

  // A `since` time lets charts take every job after it, rather than the newest few hundred.
  serve(app, "list_jobs", async (request): Promise<ListedJob[]> => {
    const since = request.query.since || undefined;
    const jobs = store.jobs({
      deployment_id: request.query.deployment || undefined,
      kind: (request.query.kind as JobKind | undefined) || undefined,
      include_evaluations: request.query.evaluations === "1",
      since_epoch: since,
      revision_id: request.query.revision,
      limit: Math.min(since === undefined ? 500 : 5000, request.query.limit ?? 100),
    }).map((job) => with_job_for(poller, job));
    // With parents, each listed job's chain of parents comes too, so the Jobs page can always nest a job under the one
    // that started it, though the filter or the limit left that one out.
    if (request.query.parents !== "1") return jobs;
    return [...jobs, ...store.job_ancestors(jobs).map((job): ListedJob => ({ ...with_job_for(poller, job), context: true }))];
  });

  // A job with its whole output, or with ?from=<characters>&cuts=<count> only what follows the output a page already has,
  // or the whole again when the middle was cut since; output_from says where the output given starts.
  serve(app, "get_job", async (request, reply) => {
    const { from = 0, cuts = 0 } = request.query;
    const job = store.job_from(request.params.id, from, cuts);
    return job === null ? reply.code(404).send({ error: "No such job" }) : with_job_for(poller, job);
  });

  // Stops a running job's processes on its host; its owner finishes it as stopped on its next cycle.
  serve(app, "stop_job", async (request, reply) => {
    const { id } = request.params;
    const owner_id = store.job(id)?.deployment_id ?? "";
    const owner = poller.deployments.get(owner_id) ?? poller.caches.get(owner_id) ?? poller.flakes.get(owner_id);
    const held = await owner?.stop_before_start(id, started_by(request.viewer));
    if (held != null) return held;
    if (options.agents === undefined) return reply.code(503).send({ error: "No agents to stop the job through" });
    const outcome = await stop_job(store, options.agents, id, started_by(request.viewer), () => Math.floor(Date.now() / 1000));
    const job = outcome.job_id === null ? null : store.job(outcome.job_id);
    if (job !== null) poller.soon_for(job.deployment_id);
    return reply.code(outcome.ok ? 200 : outcome.job_id === null ? 404 : 409).send(outcome);
  });

  // Starts a job waiting for its host now, freezing the host's other evaluations and builds until it ends.
  serve(app, "force_start_job", async (request, reply) => {
    const { id } = request.params;
    const job = store.job(id);
    if (job === null) return reply.code(404).send({ error: `No job #${request.params.id}` });
    const owner = poller.deployments.get(job.deployment_id);
    const outcome = await owner?.force_start(id, started_by(request.viewer));
    if (outcome == null) return reply.code(409).send({ ok: false, message: `Job #${id} is not waiting to start; only a held Build or a switch waiting to build can be force started`, job_id: id });
    poller.soon_for(job.deployment_id);
    return reply.code(outcome.ok ? 200 : 409).send(outcome);
  });

  // ── Samples ──────────────────────────────────────────────────────────────

  // Readings over time for charts: one owner's or everyone's, of the named metrics, since a time within the retention.
  serve(app, "list_samples", async (request, reply): Promise<Sample[] | FastifyReply> => {
    const metrics = (request.query.metrics ?? "").split(",").filter((metric): metric is Metric => (metric_names as readonly string[]).includes(metric));
    if (metrics.length === 0) return reply.code(400).send({ error: `Name the metrics, any of ${metric_names.join(", ")}` });
    const now = Math.floor(Date.now() / 1000);
    const oldest = now - sample_retention_in_seconds;
    const since_epoch = Math.max(oldest, request.query.since || oldest);
    return store.samples({
      owner_id: request.query.owner || undefined, metrics, since_epoch, bucket_seconds: sample_bucket_seconds(now - since_epoch), limit: max_samples_answered,
    });
  });

  // ── Builds ───────────────────────────────────────────────────────────────

  serve(app, "list_builds", async (request): Promise<BuildsAnswer> => ({
    builds: store.builds({
      owner_id: request.query.owner || undefined,
      target: request.query.target || undefined,
      limit: Math.min(500, request.query.limit ?? 100),
    }),
    targets: store.build_targets(),
  }));

  // Sends a build product that is a regular file inside its build's store path, read through the agent that built it.
  app.get<{ Params: { id: string; index: string } }>("/api/builds/:id/products/:index", async (request, reply) => {
    if (refuses_download(request.viewer)) return reply.code(403).send({ error: read_only_download_text });
    const build = store.build(Number(request.params.id));
    if (build === null) return reply.code(404).send({ error: "No such build" });
    const product = build.products[Number(request.params.index)];
    const refusal = download_refusal(build, product);
    if (refusal !== null || product === undefined) return reply.code(404).send({ error: refusal ?? "No such product" });
    if (options.agents === undefined) return reply.code(503).send({ error: "No agents to read the product through" });
    let agent: Awaited<ReturnType<typeof options.agents.awake>>;
    let located: Awaited<ReturnType<typeof locate_product>>;
    try {
      agent = await options.agents.awake(build.agent);
      located = await locate_product(agent, build, product);
    } catch (error) {
      return reply.code(502).send({ error: `Cannot reach the host that built ${product.name}: ${error instanceof Error ? error.message : String(error)}` });
    }
    if ("error" in located) return reply.code(410).send({ error: `Cannot send ${product.name}: ${located.error}` });
    const file_name = product.name.replace(/[^\w.+-]/g, "_") || "product";
    return reply
      .header("content-type", "application/octet-stream")
      .header("content-length", String(located.size))
      .header("content-disposition", `attachment; filename="${file_name}"`)
      .send(product_stream(agent, located.path, located.size));
  });
}
