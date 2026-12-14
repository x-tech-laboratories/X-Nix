---
title: Architecture
sidebar:
  order: 1
---

## The processes

X-Nix is one server process, one agent process on every other managed machine, and a runner process per long run.

![The processes: clients, the server's machine, managed machines, the Attic cache and Git remotes](/assets/diagrams/processes.png)

| Process            | Runs as        | Lifetime                                   | Started by                       |
| ------------------ | -------------- | ------------------------------------------ | -------------------------------- |
| `x-nix` server     | `x-nix`        | The service.                               | systemd (`services.x-nix`).      |
| `x-nix-agent`      | `x-nix-agent`  | The service; redials whenever it drops.    | systemd (`services.x-nix-agent`). |
| Runner             | the agent's user | One long run; outlives the agent.        | The agent, as the transient unit `x-nix-run-<run id>.service` in `runUnits.slice` (a process group of its own with `runUnits.enable = false`). |
| Watchdog           | the agent's user, rolling back with `sudo -n` | One guarded switch; outlives the run. | The switch, in its own session. |

The server's own machine runs an agent like any other, dialling in over `ws://127.0.0.1`, so the process that answers
the web runs nothing as root and its unit is sandboxed. With `X_NIX_LOCAL_AGENT=yes` (`localAgent`) the server holds a
`LocalAgent` from X-App for its own machine instead, which performs operations in the same way, so the code never has
to tell the two apart; `AgentPool.has_own_agent` says which it is.

A runner's unit has `ExitType=cgroup`, so it lasts while the switch's watchdog does, and stopping the job with
`systemctl stop` ends every process in it, however detached. `KillMode = "process"` in the module means a restart of
either service stops only the main process, so a runner started by an older agent inside the agent's unit survives the
switch that upgrades it; the server follows each run's output again from where it stopped.

A runner writes its output to `out` a whole line at a time. A line printed again right after itself is written once,
followed by how many more times it came, and only a new line counts as output for the stall notes, so a run stuck
printing the same line still gets them. Past 256 MiB only marker lines are written. On start and each minute after, the
runner also removes any Nix fetcher lock Nix marked stale but left in place (a `.lock` file under
`~/.cache/nix/fetcher-locks` with content), which otherwise keeps every fetch of that input waiting forever.

## Design rules

These hold everywhere in the code; a change that breaks one needs a good reason.

1. **The config file is the source of truth for what exists.** Hosts, flakes, deployments and caches are never created
   or edited from the page. The database holds only what X-Nix *learned*: readings, evaluations, jobs, events, builds,
   samples, fleet runs, and agent keys it made. So there is no item history to keep (see the Application Standard's
   history rule).
2. **Agents run operations, not shell.** The server sends an `Operation`, plain data (see
   [Agent protocol](/developer/agent-protocol/)). The agent carries it out in TypeScript and runs only programs with
   argument vectors. The only `/bin/sh -c` runs commands a person wrote into the config.
3. **Anything slow is a long run.** Evaluations, builds, switches, updates, checks, installs: each runs in a runner
   process that writes to a folder, so it survives the server, the agent and the connection. The server reads its
   output by offset on each cycle.
4. **Events first, one timer per cycle as the slow resync.** Each host, flake, deployment and cache has a `cycle()`.
   What moves the fleet along is events (`events.ts`): a new revision, a job's end, an agent connecting, a pull report
   or an action has the owners it concerns cycle through `poller.soon()` or `refresh()`. Each owner still has its own
   timer, `job_poll` while it runs a job, and otherwise its idle interval, which reads only what nothing announces (a
   host switched by hand, a flake moved without the GitHub App, a cache collected behind X-Nix's back) or wakes it for a
   hold that ends at a known time. Nothing waits on a job inside a request.
5. **The store is dumb.** `Store` knows tables, not rules. Each owner class (`Deployment`, `Host`, `Flake`, `Cache`)
   decides what its reading means and saves it whole as JSON.
6. **Reuse X-App first.** The server itself, accounts, sessions, tokens, single sign-on, the agent hub and client (the
   client from `x-app-agent`), long runs, polling, backups, notifications, webhooks, MCP, OpenAPI and every widget come
   from X-App. A feature another app could use goes into X-App, or into its `docs/TODO.md` candidates.

## Inside the server

![Inside the server: the HTTP layer, orchestration, owners, nixos operations and agents](/assets/diagrams/inside-the-server.png)

### Start-up order

X-Nix runs on X-App's base server. `src/app.ts` describes the app to it (`define_app`: id, ports, roles, the token
prefix, declared tokens, and the route table `nix` from `src/shared/nix_api.ts`), and `src/server/main.ts` hands it to
`run_server` with X-Nix's routes and services:

1. `main.ts` reads X-Nix's own variables (`read_nix_settings` in `services.ts`) and the server key
   `X_NIX_SERVER_KEY_FILE` names, refusing to start when it cannot be used.
2. `run_server` reads `X_NIX_HOST`, `X_NIX_PORT`, `X_NIX_CONFIG` and `X_NIX_PASSWORD_HASH_FILE`, opens the database the
   config's `database` names (with its backups in `backups_folder`), opens
   the accounts in `accounts.db` beside it, and reads single sign-on from `X_NIX_OIDC_*`.
3. It builds the Fastify server: sign-in, the account and user routes, the change feed, MCP, OpenAPI, the backups and
   the built page, and `nix_routes` (`routes.ts`), which registers X-Nix's REST routes (`register_nix_routes` in
   `app.ts`) through `route_schema.ts`, the agents' socket and the webhook. These reach the services lazily, so until
   the services start they answer "X-Nix is still starting" with 503.
4. Once the server listens, it starts `nix_services` (`services.ts`), which loads X-Nix's config (`load_config`), opens
   the `Store` on the same database file, makes the `LocalAgent` (with `X_NIX_LOCAL_AGENT=yes`) and the `AgentPool`,
   the hub that admits agents (signing with the server key), the `Provisioner` and the accepted agent keys, a `Host`,
   `Cache`, `Deployment` and `Flake` per config entry, the `Poller`, the `Fleet`, `OverdueJobs` and the `Webhook`; ties
   store changes and agent connections to the change feed, at most once a second; starts pruning the history
   (`keep_pruning` in `retention.ts`); logs its start-up notes; and starts the poller, the fleet timer and the overdue
   watch. Its `stop` undoes each before the base closes the database.

### Owners

Each owner class wraps one config entry and is the only code that writes its state:

| Class         | Id in the store        | Cycle reads                             | Starts jobs of kind                         |
| ------------- | ---------------------- | --------------------------------------- | ------------------------------------------- |
| `Flake`       | the flake's id         | `nix flake metadata`, input remotes     | `update`                                    |
| `Deployment`  | the deployment's id    | the probe; the evaluation               | `eval`, `build`, `switch`, `boot`, `test`, `dry-activate`, `rollback`, `diff` |
| `Host`        | `host:<name>`          | the store probe, the boot probe         | `collect`, `reboot`, `next-boot`            |
| `Cache`       | the cache's id         | the cache check; the cache server's endpoints | `check`, `build-target`, `push`, `build-all` |
| `Provisioner` | `@provisioning` (its timer); jobs under the new host's name or the media's owner | its running jobs | `install`, `media` |

Flakes, deployments and caches share one id space, checked by `config.ts`, so their rows never collide; hosts are
prefixed with `host:` and the provisioner's timer with `@`.

## Statuses

Every reading carries a `Status` (`online`, `info`, `unavailable`, `warning`, `failed`), built as the worst of every
finding with `worse()` in `config.ts`. A change of status is written as an event by the owner, so the history shows
when something went wrong and when it recovered.

## The page

The page is a single-page React app in `src/web` on X-App's base page (`app/web/page`), built by Vite into `out/web`
and served by the server. `main.tsx` starts the base page, which signs in, draws the shell and its sidebar from the
page table in `pages.tsx`, and follows the server's change feed, reloading each open view's resources whenever the
server announces a change. Views use X-App's widgets and Halon's styles; `app.css` holds layout only. Routes are hash
routes (`#/hosts/<name>/system`).
