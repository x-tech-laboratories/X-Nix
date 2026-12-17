// X-Nix's routes as the calls of its route table, which the page makes and MCP offers at /api/mcp, each run as the
// caller with their own sign-in, so a read-only token only reads and the owner's other tokens act too. Installing onto a machine
// wipes its disks, so that is left to the page; so are file downloads and the account routes, which X-App keeps from
// tokens, and the backups, which the base app offers itself.

// ── Imports ──────────────────────────────────────────────────────────────────

import type { JsonSchema, ParamSpec } from "@x-tech-laboratories/x-app/api_spec";
import type { RouteToolSpec } from "@x-tech-laboratories/x-app/server/mcp";

import { action_ids, cache_action_ids, fleet_action_ids, host_action_ids, media_formats, metric_names } from "./action_ids.ts";

// ── Arguments ────────────────────────────────────────────────────────────────

// Each schema keeps its literal type, so `route_types.ts` can give a route's arguments their types from it.
const text = { type: "string", minLength: 1 } as const satisfies JsonSchema;
// Text a route reads as missing when it is empty, such as a filter or a field the page leaves blank.
const any_text = { type: "string" } as const satisfies JsonSchema;
const whole = { type: "integer", minimum: 1 } as const satisfies JsonSchema;
const count = { type: "integer", minimum: 0 } as const satisfies JsonSchema;
const epoch = { type: "integer", minimum: 0, description: "Unix time in seconds" } as const satisfies JsonSchema;
const flag = { type: "boolean" } as const satisfies JsonSchema;
const texts = { type: "array", items: { type: "string" } } as const satisfies JsonSchema;

const one_of = <const Values extends readonly string[]>(values: Values) => ({ type: "string", enum: [...values] }) as const satisfies JsonSchema;
const host = { name: "name", schema: { ...text, description: "The host's name, as list_hosts gives it" } } as const satisfies ParamSpec;
const flake = { name: "id", schema: { ...text, description: "The flake's id, as list_flakes gives it" } } as const satisfies ParamSpec;
const deployment = { name: "id", schema: { ...text, description: "The deployment's id, as list_deployments gives it" } } as const satisfies ParamSpec;
const cache = { name: "id", schema: { ...text, description: "The cache's id, as list_caches gives it" } } as const satisfies ParamSpec;
const numbered = { name: "id", schema: whole } as const satisfies ParamSpec;

// The table with each route's literal types kept, checked against X-App's route spec.
function route_table<const Table extends Record<string, RouteToolSpec>>(table: Table): Table {
  return table;
}

// ── Tools ────────────────────────────────────────────────────────────────────

export const nix_api = route_table({
  get_health: { route: "GET /api/health", description: "Shows the X-Nix version, the server's name and when it started.", params: [] },
  get_me: { route: "GET /api/me", description: "Shows how the caller is signed in: with a session or a token, and whether it only reads.", params: [] },
  list_agents: { route: "GET /api/agents", description: "Lists each host with an agent key and whether its agent is connected now.", params: [] },

  list_hosts: { route: "GET /api/hosts", description: "Lists the watched hosts with their status, Nix store usage and boot entries.", params: [] },
  get_host: { route: "GET /api/hosts/:name", description: "Shows one host's status, Nix store usage and boot entries.", params: [host] },
  list_host_events: { route: "GET /api/hosts/:name/events", description: "Lists the history of what happened on one host, newest first.", params: [host] },
  refresh_host: { route: "POST /api/hosts/:name/refresh", description: "Reads a host's store and boot entries again now, and answers with the host.", params: [host] },
  run_host_action: {
    route: "POST /api/hosts/:name/actions/:action",
    description:
      "Runs an action on a host: collect frees space by collecting the Nix store's garbage, reboot restarts the machine, " +
      "and wake sends a sleeping host its wake-on-LAN packet without waiting for it to come up.",
    params: [host, { name: "action", schema: one_of(host_action_ids) }],
  },
  list_host_runs: {
    route: "GET /api/hosts/:name/runs",
    description: "Lists the long runs a host's agent holds, newest first, each with the job following it; job null marks one left behind that nothing follows.",
    params: [host],
  },
  run_host_run_action: {
    route: "POST /api/hosts/:name/runs/:run_id/:action",
    description: "Acts on one run from list_host_runs: stop ends it (as stop_job when a running job follows it), forget removes an ended run's folder.",
    params: [host, { name: "run_id", schema: text }, { name: "action", schema: one_of(["stop", "forget"]) }],
  },
  set_next_boot: {
    route: "POST /api/hosts/:name/next-boot",
    description: "Sets the boot entry a host starts into once, from the entries get_host lists, and reboots into it now if reboot is true.",
    params: [host, { name: "entry", schema: text }, { name: "reboot", schema: flag, optional: true }],
  },

  list_flakes: { route: "GET /api/flakes", description: "Lists the flakes the deployments build from, with their inputs, last update and why one cannot update.", params: [] },
  get_flake: { route: "GET /api/flakes/:id", description: "Shows one flake with its inputs, last update and why it cannot update.", params: [flake] },
  list_flake_events: { route: "GET /api/flakes/:id/events", description: "Lists the history of one flake, newest first.", params: [flake] },
  list_flake_revisions: {
    route: "GET /api/flakes/:id/revisions",
    description:
      "Lists the revisions of one flake X-Nix has seen, newest first by their position on the branch the flake follows, with who saw each first, " +
      "whether a force push or reset abandoned it, how many kept jobs work on it, how many deployments evaluated it successfully, failed or are evaluating it, " +
      "and its rollout progress across recorded, evaluated, built, cached and switched; list_jobs with revision lists those jobs.",
    params: [flake, { name: "limit", schema: whole, optional: true }],
  },
  list_rollouts: {
    route: "GET /api/rollouts",
    description:
      "Lists the latest revision rollout of every flake that has a recorded revision: progress across recorded, evaluated, built, cached and switched " +
      "with counts and direct click-through targets for anything running, failed or held.",
    params: [],
  },
  refresh_flake: { route: "POST /api/flakes/:id/refresh", description: "Reads a flake's metadata again now, and answers with the flake.", params: [flake] },
  update_flake: { route: "POST /api/flakes/:id/update", description: "Updates a flake's lock file and commits it, as its settings say.", params: [flake] },

  list_deployments: {
    route: "GET /api/deployments",
    description: "Lists every deployment, a NixOS configuration on one host, with what it runs, what the flake would build and whether they differ.",
    params: [],
  },
  get_deployment: { route: "GET /api/deployments/:id", description: "Shows one deployment: what it runs, what the flake would build and its pin.", params: [deployment] },
  list_deployment_events: { route: "GET /api/deployments/:id/events", description: "Lists the history of one deployment, newest first.", params: [deployment] },
  list_deployment_evaluations: {
    route: "GET /api/deployments/:id/evaluations",
    description:
      "Lists one deployment's evaluations per flake revision, the latest started first: each revision's commit, whether its evaluation is running, " +
      "succeeded or failed, the system it names and the job that ran it; with the revision it targets and whether it is due by that revision's " +
      "absence (revision) or every eval_interval (interval).",
    params: [deployment, { name: "limit", schema: whole, optional: true }],
  },
  get_deployment_target: {
    route: "GET /api/deployments/:id/target",
    description:
      "Shows what one deployment's target revision has come to: the revision, its evaluation and the system it names, the hosts the deployment builds on, " +
      "every host's build of that system (running, succeeded or failed, with its job), each cache serving the deployment with its entry for the system " +
      "(present, absent, pushing, failed or unknown), and what is absent now: a build, a push, or nothing, with why it waits; and in host where the host " +
      "stands against the target (target, behind, ahead or unknown, with the revision it is at) and its switch absence: none, held with why, due, or switching with its job.",
    params: [deployment],
  },
  list_host_deployments: {
    route: "GET /api/deployments/:id/deployments",
    description:
      "Lists the switches of one deployment's host, the latest first: each one's revision (commit and position on the branch), the system it switches to, " +
      "its kind and what started it (automatic, a person, a fleet run, agent pull), its state (waiting, switching, activated, confirmed, rolled_back or failed), " +
      "its job, and why it is held, failed or rolled back. A waiting row is the automatic switch X-Nix holds, with no job yet.",
    params: [deployment, { name: "limit", schema: whole, optional: true }],
  },
  refresh_deployment: { route: "POST /api/deployments/:id/refresh", description: "Reads the host and evaluates the flake again now, and answers with the deployment.", params: [deployment] },
  run_deployment_action: {
    route: "POST /api/deployments/:id/actions/:action",
    description:
      "Runs an action on a deployment: build builds the new system, switch activates it now, boot makes it the default from the next boot, " +
      "test activates it until the next boot, dry-activate shows what switch would change, and reboot restarts the host.",
    params: [deployment, { name: "action", schema: one_of(action_ids) }],
  },
  pin_deployment: {
    route: "POST /api/deployments/:id/pin",
    description: "Fixes a deployment at a commit or tag; a null pin follows the branch head, and reset true goes back to the pin its settings give.",
    params: [deployment, { name: "pin", schema: { type: ["string", "null"] }, optional: true }, { name: "reset", schema: flag, optional: true }],
  },
  clear_switch_attempts: {
    route: "POST /api/deployments/:id/switch-attempts/clear",
    description:
      "Forgets the automatic switch's failed or undone attempts at the target's system, so X-Nix switches the host to it automatically again, " +
      "as after a newer revision with another system; three such attempts lock the automatic switch until this, a switch a person starts, or a new target.",
    params: [deployment],
  },
  diff_deployment: {
    route: "POST /api/deployments/:id/diff",
    description: "Lists the packages a switch would add, remove and change; force true compares again even when nothing changed since the last diff.",
    params: [deployment, { name: "force", schema: flag, optional: true }],
  },
  list_generations: { route: "GET /api/deployments/:id/generations", description: "Lists the system generations on a deployment's host, marking the running one.", params: [deployment] },
  list_generation_sizes: { route: "GET /api/deployments/:id/generations/sizes", description: "Gives the closure size of each system generation on a deployment's host.", params: [deployment] },
  roll_back_deployment: {
    route: "POST /api/deployments/:id/rollback",
    description: "Activates an earlier system generation from list_generations, keeping the reason in the history.",
    params: [deployment, { name: "generation", schema: whole }, { name: "reason", schema: { type: "string", maxLength: 200 }, optional: true }],
  },
  get_closure: {
    route: "GET /api/deployments/:id/closure",
    description: "Gives a closure's dependency graph: which is current for the running system or target for what the flake builds, unless a generation number is given.",
    params: [deployment, { name: "which", schema: one_of(["current", "target"]), optional: true }, { name: "generation", schema: whole, optional: true }],
  },

  get_fleet: { route: "GET /api/fleet", description: "Shows the fleet settings, the tags deployments carry and the fleet runs so far.", params: [] },
  select_deployments: {
    route: "GET /api/fleet/select",
    description: "Lists the deployment ids a selector picks, such as \"web-* @canary\": names with * wildcards, and @tag for a tag.",
    params: [{ name: "selector", schema: text }],
  },
  start_fleet_run: {
    route: "POST /api/fleet/runs",
    description:
      "Runs an action on many deployments, picked by a selector or a list of ids, so many at a time; staged goes through the stage selectors in order, " +
      "stopping at the first failure, soaking each finished stage for soak (such as \"15m\") and waiting for approval before the next when approve is true.",
    params: [
      { name: "action", schema: one_of(fleet_action_ids) },
      { name: "selector", schema: text, optional: true },
      { name: "ids", schema: texts, optional: true },
      { name: "staged", schema: flag, optional: true },
      { name: "stages", schema: texts, optional: true },
      { name: "parallel", schema: { type: ["integer", "null"], minimum: 1 }, optional: true },
      { name: "soak", schema: { type: ["string", "integer"], minimum: 0 }, optional: true },
      { name: "approve", schema: flag, optional: true },
    ],
  },
  set_fleet_freeze: {
    route: "POST /api/fleet/freeze",
    description:
      "Freezes the fleet, with frozen true and a reason, so no automatic switch, scheduled Build, Build all or flake update starts until it is thawed with frozen false; " +
      "people, fleet runs and running jobs carry on.",
    params: [{ name: "frozen", schema: flag }, { name: "reason", schema: { type: "string", maxLength: 200 }, optional: true }],
  },
  get_github_app: {
    route: "GET /api/github/app",
    description:
      "Shows X-Nix's GitHub App: whether one is connected and from where, the accounts it is installed on, and whether its installation tokens read public repositories it is not installed on.",
    params: [],
  },
  start_github_app: {
    route: "POST /api/github/app/manifest",
    description:
      "Starts making X-Nix's GitHub App through GitHub's manifest flow, answering where the browser posts the manifest; origin is the page's own address, which GitHub sends the browser back to, " +
      "and organization makes the App under that organisation rather than the person's account.",
    params: [{ name: "origin", schema: text }, { name: "organization", schema: any_text, optional: true }],
  },
  disconnect_github_app: {
    route: "POST /api/github/app/disconnect",
    description: "Forgets the GitHub App made on the page; it stays on GitHub until deleted there. An App the server's environment names cannot be disconnected here.",
    params: [],
  },
  clear_history: {
    route: "POST /api/history/clear",
    description:
      "Deletes the whole history: every finished job and its output, build, event, finished fleet run and metric sample, answering how many of each went. " +
      "Running jobs, jobs a reading or waiting switch still names, installs, media, settings, readings and accounts are kept.",
    params: [],
  },
  get_fleet_run: { route: "GET /api/fleet/runs/:id", description: "Shows one fleet run and how far each deployment in it got.", params: [numbered] },
  stop_fleet_run: {
    route: "POST /api/fleet/runs/:id/stop",
    description: "Stops a fleet run from starting any more deployments; jobs true also stops the jobs of the deployments still running, as stop_job does.",
    params: [numbered, { name: "jobs", schema: flag, optional: true }],
  },
  approve_fleet_run: {
    route: "POST /api/fleet/runs/:id/approve", description: "Lets a staged fleet run waiting for approval start its next stage.", params: [numbered],
  },

  get_drift: {
    route: "GET /api/drift",
    description:
      "Lists whether each deployment's host runs the system its flake evaluates to: state is in_sync, drifted, evaluating, eval_failed, unavailable or unknown, " +
      "with the running and target store paths and since when it has drifted or been in sync.",
    params: [],
  },
  get_coverage: {
    route: "GET /api/coverage",
    description:
      "Lists whether each binary cache holds every target built from the flake's latest revision: each target's state is pushed, partly_pushed, not_built, " +
      "eval_failed or unchecked, with how many paths the cache lacks and counts per state.",
    params: [],
  },

  list_caches: { route: "GET /api/caches", description: "Lists the binary caches with each target and whether it is built and pushed.", params: [] },
  list_cache_entries: {
    route: "GET /api/caches/:id/entries",
    description:
      "Lists one cache's entries per store path, the latest checked first: whether the cache holds the path's whole closure (present), lacks it (absent), " +
      "is pushing it, failed to push it, or may have lost it to its garbage collection (unknown); the job that learnt it, the target it is, and the revisions whose evaluations name it.",
    params: [cache, { name: "limit", schema: whole, optional: true }],
  },
  get_cache: { route: "GET /api/caches/:id", description: "Shows one binary cache with each target and whether it is built and pushed.", params: [cache] },
  list_cache_events: { route: "GET /api/caches/:id/events", description: "Lists the history of one cache, newest first.", params: [cache] },
  refresh_cache: { route: "POST /api/caches/:id/refresh", description: "Checks every target of a cache again now, and answers with the cache.", params: [cache] },
  build_all_targets: { route: "POST /api/caches/:id/build-all", description: "Builds every target of a cache the cache lacks, each as a Build of its own under one Build all job, and pushes them.", params: [cache] },
  collect_cache: {
    route: "POST /api/caches/:id/collect",
    description: "Starts the garbage collection unit of a cache's server, its gc_unit, on the cache's first host in one job.",
    params: [cache],
  },
  run_cache_action: {
    route: "POST /api/caches/:id/targets/:name/:action",
    description: "Runs an action on one target of a cache: build builds and pushes it, push only pushes what is built.",
    params: [cache, { name: "name", schema: { ...text, description: "The target's name, as get_cache gives it" } }, { name: "action", schema: one_of(cache_action_ids) }],
  },

  get_provisioning: { route: "GET /api/provisioning", description: "Shows the installs, the install media built and the agent keys made for installed hosts.", params: [] },
  build_media: {
    route: "POST /api/provisioning/media",
    description: "Builds install media for a deployment's flake and configuration, or for a flake the config names or provisioning.allowed_flakes allows, and a configuration named.",
    params: [
      { name: "format", schema: one_of(media_formats) },
      { name: "deployment", schema: any_text, optional: true },
      { name: "flake", schema: any_text, optional: true },
      { name: "configuration", schema: any_text, optional: true },
    ],
  },
  remove_media: { route: "POST /api/provisioning/media/:id/remove", description: "Removes built install media, by the id get_provisioning gives.", params: [numbered] },
  forget_agent: {
    route: "POST /api/provisioning/agents/:host/forget",
    description: "Stops accepting the agent key X-Nix made for an installed host.",
    params: [{ name: "host", schema: text }],
  },

  list_jobs: {
    route: "GET /api/jobs",
    description:
      "Lists jobs, newest first: builds, switches, updates and every other command run, with how each ended, parent_job_id, the job whose end started it, " +
      "target, the one target of its owner it acts on (such as a cache Build's configuration), and for, its owner's kind and name. " +
      "evaluations 1 includes flake evaluations; revision, an id from list_flake_revisions, lists only that revision's jobs, evaluations and checks among them; " +
      "parents 1 adds every job a listed job descends from that the list leaves out, marked context, so each job can be shown under the one that started it.",
    params: [
      { name: "revision", schema: whole, optional: true },
      { name: "deployment", schema: any_text, optional: true },
      { name: "kind", schema: any_text, optional: true },
      { name: "evaluations", schema: one_of(["1"]), optional: true },
      { name: "parents", schema: one_of(["1"]), optional: true },
      { name: "since", schema: epoch, optional: true },
      { name: "limit", schema: whole, optional: true },
    ],
  },
  get_job: {
    route: "GET /api/jobs/:id",
    description:
      "Shows one job with its command and output; from, a count of characters, gives only the output after them, " +
      "or all of it again when the output was cut more times than cuts says, and output_from says where the output given starts. " +
      "parent_job_id is the job whose end started it, such as the update a check evaluates, and children the jobs it started; " +
      "revision is the flake revision it works on, as list_flake_revisions gives it, or null; target and for say what it is for, as list_jobs gives them.",
    params: [numbered, { name: "from", schema: count, optional: true }, { name: "cuts", schema: count, optional: true }],
  },
  stop_job: {
    route: "POST /api/jobs/:id/stop",
    description:
      "Stops a running job by ending its processes on its host, and answers once they have ended; the job then fails as stopped. " +
      "A guarded switch whose watchdog has started is not stopped but its watchdog is told to roll back once any activation under way ends, " +
      "and the job ends with its outcome; an unguarded switch stopped during activation can leave the host part-way between systems, so check the deployment afterwards.",
    params: [numbered],
  },
  force_start_job: {
    route: "POST /api/jobs/:id/force-start",
    description:
      "Starts a job that waits for its host now: a held Build, or a switch waiting to build. Every other evaluation, update, check, build or push " +
      "running on that host is frozen, with the Nix daemon processes working for it, and thawed once the forced job ends. Activations are never frozen.",
    params: [numbered],
  },
  list_samples: {
    route: "GET /api/samples",
    description: "Lists readings over time, comma-separated metrics from " + metric_names.join(", ") + ", for one owner or everyone.",
    params: [{ name: "metrics", schema: text }, { name: "owner", schema: any_text, optional: true }, { name: "since", schema: epoch, optional: true }],
  },
  list_builds: {
    route: "GET /api/builds",
    description: "Lists finished builds, newest first, with their products, and every target built so far.",
    params: [{ name: "owner", schema: any_text, optional: true }, { name: "target", schema: any_text, optional: true }, { name: "limit", schema: whole, optional: true }],
  },
});

export const instructions =
  "X-Nix watches NixOS machines. A host is a machine; a deployment is one NixOS configuration on a host, built from a flake; " +
  "a cache is a binary cache it builds targets for. Look things up with the list_ and get_ tools first, then act by id. " +
  "Actions start jobs and answer at once; follow one with get_job. Times are Unix seconds.";
