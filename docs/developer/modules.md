---
title: Module hierarchy
sidebar:
  order: 2
---

The source lives in four targets under `src/`, each with its own `tsconfig.<target>.json`:

```
src/
  server/   the Fastify server: routes, owners, polling, the store
    agents/   the agent pool, the hub, Wake-on-LAN
    nixos/    operations the server asks for, and parsers of what they print
  agent/    the agent and its runner, run on every managed machine and inside the server
    operations/  how each operation is carried out
  shared/   types and protocol used by more than one target
  web/      the React page
    views/    one file per page or tab
nix/        the package, the agent package, both NixOS modules, the sudo rules
tests/      one *.test.ts per behaviour, and fake_agent.ts, the scripted agent the tests drive
```

## Layers

Imports only point down this diagram. `shared` imports nothing of X-Nix's own; `web` never imports `server` or `agent`.
The one cross-target import is the server's `main.ts` taking `operation_runner` from `agent/tasks.ts`, so the built-in
agent performs operations exactly as a remote agent does.

![Module layers: server, web and agent over shared and X-Libs](/assets/diagrams/module-layers.png)

## shared

| Module               | Holds                                                                                     |
| -------------------- | ----------------------------------------------------------------------------------------- |
| `operations.ts`      | Every `Operation` type, `innermost()`, output marker lines (`@@x-nix-eval`, `@@x-nix-switch`, `@@x-nix-cache`, `@@x-nix-diff`, `@@x-nix-stall`) and their marker tokens, watch folders. |
| `agent_protocol.ts`  | The `x_nix_app` description for X-Libs' agent protocol, and the `PullReport` shape.        |
| `facts.ts`           | What the reads answer: `ProbeFields`, `GcFields`, `Boot`, `Generation`, `BuildProduct`.    |
| `build_plan.ts`      | What a build plans to build and fetch, and the tree the job page draws.                    |

## server

![Imports between the server's modules](/assets/diagrams/server-modules.png)

`store.ts` and `config.ts` are imported by nearly every module; their edges are left out above to keep it readable.

| Module             | Role                                                                                       |
| ------------------ | ------------------------------------------------------------------------------------------ |
| `main.ts`          | Reads settings and the config, builds every object, starts the app and the timers.          |
| `app.ts`           | Every HTTP route, the view shapes the page reads, and the change feed.                      |
| `auth.ts`          | X-Libs accounts: declared admins from the password file, the `viewer`, `operator` and `admin` roles, and which routes need which. |
| `canonical_paths.ts` | Refuses with 400 any request whose path is not spelled canonically, before sign-in or any route sees it. |
| `hash_password.ts` | The `npm run hash-password` command.                                                        |
| `mcp.ts`           | Exposes the routes as MCP tools through X-Libs' `api_spec` and MCP server.                  |
| `webhook.ts`       | The push webhook: checks the signature, debounces, evaluates, reads and updates.            |
| `config.ts`        | Parses and checks the config file into typed settings with defaults; `Status` and `worse()`. |
| `reload.ts`        | Applies a config read again on SIGHUP to the running parts, naming what waits for a restart. |
| `store.ts`         | The SQLite tables and every query; see [Data model](/developer/data-model/).                |
| `poller.ts`        | One timer per owner through X-App's `CyclePoller`; `refresh()` and `soon()`; when each owner's cycle last ended well and the poller last ticked. |
| `metrics.ts`       | `/api/metrics` in Prometheus' format (X-App's `server/prometheus`) and the `/api/ready` check. |
| `deployment.ts`    | The `Deployment` class: its cycle, actions and pin, and the job state machine its header describes. |
| `deployment/core.ts` | The state and shared reads `Deployment` extends: evaluation, reading, pin, which host runs a job. |
| `deployment/reading.ts` | The cycle's probe, turned with the evaluation into the reading, messages and status.     |
| `deployment/evaluation.ts` | When an evaluation is due; starting, following or taking it from the cache, and folding it in. |
| `deployment/auto_switch.ts` | Arming and starting the automatic switch on lasting drift.                           |
| `deployment/refusals.ts` | Why an action, a pin, a revision or a built system is refused.                         |
| `deployment/jobs.ts` | Launching, recording and following a deployment's jobs; what each runs.                     |
| `deployment/switch_wait.ts` | A switch that builds elsewhere first, then waits for the cache, before its own run.  |
| `deployment/force_start.ts` | Force starting a held Build or a waiting switch, freezing its host's other runs; thawing them after. |
| `deployment/held_build.ts` | A Build held as a job without a run while its host builds another system.             |
| `deployment/build_gate.ts` | One system build at a time per host, across every deployment.                         |
| `deployment/switch_run.ts` | Polling a running job; confirming or rolling back a guarded switch; judging how it ended. |
| `deployment/superseding.ts` | Stopping what a newer revision made stale, and starting a stopped Build again.      |
| `deployment/daily.ts` | The deployment's daily Build.                                                              |
| `deployment/reads.ts` | Package diff, generations and their sizes, rollback, the closure browser.                  |
| `schedule.ts`      | Daily time-of-day slots every owner's schedule shares.                                       |
| `host.ts`          | The store and boot reads, Collect Garbage, Reboot, Set next boot.                           |
| `flake.ts`         | Metadata reads, input checks, Update.                                                       |
| `cache.ts`         | Checks, Build, Push, Build all, retry push, the cache server's status.                      |
| `cache_server.ts`  | Fetches and reads `nix-cache-info`, the health URL and Prometheus metrics.                  |
| `builds.ts`        | Records finished builds with their Hydra products; serves product downloads in pieces.      |
| `live_builds.ts`   | Turns a running build's structured log into live counts and the build tree.                 |
| `runs.ts`          | Starts a long run (waking and keeping awake when needed) and follows its output into a job. |
| `fleet.ts`         | Fleet runs: selection, parallelism, stages, sync verification.                              |
| `fleet_freeze.ts`  | The fleet's freeze: why automatic switches, scheduled builds and flake updates hold while an admin has frozen the fleet. |
| `windows.ts`       | Maintenance windows: whether an automatic switch may start now, and when the next window opens. |
| `overdue.ts`       | Spots jobs running far past their usual time; warns and notifies once.                      |
| `provisioning.ts`  | nixos-anywhere installs, agent keys it made, install media.                                 |
| `pull_reports.ts`  | Takes an agent's pull-mode switches into the job history.                                   |
| `agents/agent.ts`  | The `Agent` interface and `AgentPool`: picking a host, waking it, waiting for it.          |
| `agents/hub.ts`    | X-Libs' `AgentHub` for X-Nix: admits agents by key, handles pull reports.                  |
| `agents/wake.ts`   | Magic packets and the keep-awake inhibitor wrapper.                                         |
| `nixos/commands.ts`| Builds the evaluate, build, update, input check, cache-holds and reboot operations.         |
| `nixos/switch.ts`  | Builds switch, confirm, rollback-signal, generations and rollback operations; reads a switch's verdict. |
| `nixos/closure.ts` | Diff and closure-graph operations and their parsers.                                        |
| `nixos/attic.ts`   | Cache check, build, push and Build all operations; parses the cache report into target rows. |
| `nixos/garbage.ts` | The store probe and collection operations; judges the store's status.                       |
| `nixos/boot.ts`    | Parses the boot probe; builds the one-shot next-boot operation.                             |
| `nixos/probe.ts`   | The cheap probe operation and its parser; works out whether a reboot is needed.             |
| `nixos/build_log.ts` | Parses nix's `--log-format internal-json` into log lines, counts and the plan.            |
| `nixos/flake.ts`   | Parses flake references (`github:`, `git+…`, paths), pins them, reads metadata JSON.        |
| `nixos/provision.ts` | The install and media operations.                                                         |

## agent

![Imports between the agent's modules](/assets/diagrams/agent-modules.png)

| Module                     | Role                                                                             |
| -------------------------- | -------------------------------------------------------------------------------- |
| `main.ts`                  | Reads `X_NIX_AGENT_*` and the pull file, starts the agent.                       |
| `agent.ts`                 | Dials the server, logs in with the host key, serves runs and long runs, sends pull reports. |
| `tasks.ts`                 | The `TaskRunner`: runs an operation now, or writes `operation.json` and launches a runner. |
| `run.ts`                   | Performs an operation in-process, collecting its output.                          |
| `runner.ts`                | The long-run process: reads the plan, writes `out`, notes stalls, writes `exit` atomically. |
| `programs.ts`              | Spawns one program with argv; optional `sudo -n`; echoes `$ argv` lines.         |
| `stalls.ts`                | X-Libs' `agent/stalls` with the Nix locks named and each note marked: after five quiet minutes, what still runs and which locks it waits on. |
| `watchdog.ts`              | Waits for activation and confirmation; rolls back and writes the outcome.        |
| `pull.ts`                  | Pull mode: watches Git remotes while the server is away, switches, keeps reports. |
| `policy.ts`                | The host's `allowedFlakes` / `requireSignedCommits` policy from `X_NIX_AGENT_POLICY_FILE`: checks each operation's flake and each program `spawn_program` runs, verifies commit signatures with Git, and records the systems the agent evaluated itself. `run.ts` and `runner.ts` put it on the context; pull mode runs without it. |
| `operations/index.ts`      | `perform()`: dispatches on `kind`, unwrapping `kept_awake`, `timed` and `nix_config`. |
| `operations/reads.ts`      | probe, store probe, generations, products, locate, piece, remote heads.          |
| `operations/deploy.ts`     | evaluate, build, cache holds, closure diff, GitHub update.                       |
| `operations/switch.ts`     | The switch and its markers; confirm and rollback signals.                        |
| `operations/cache.ts`      | cache check, build, push, Build all.                                             |
| `operations/boot.ts`       | Reads systemd-boot, GRUB or EFI entries.                                         |
| `operations/derivations.ts`| Reads `.drv` files to learn which planned paths each derivation needs.           |
| `operations/provision.ts`  | nixos-anywhere installs and media builds.                                        |

## web

![Imports between the web page's modules](/assets/diagrams/web-modules.png)

| View             | Route                               | Shows                                                    |
| ---------------- | ----------------------------------- | -------------------------------------------------------- |
| `overview.tsx`   | `#/`                                | Its heading; the page's dashboard, declared in `pages.tsx` from `dashboard_sources.ts`, `overview_cards.tsx` and `default_dashboard.ts`, is drawn by the base app. |
| `overview_cards.tsx` |                                 | The ready-made cards: needs attention, running now, latest job of each, the job timeline, the flow map. |
| `map.tsx`        | inside the Overview                 | Flakes → caches → hosts, through X-Libs' `flow_map`.     |
| `hosts.tsx`      | `#/hosts`, `#/hosts/<name>/<tab>`   | The hosts table, fleet selection, one host's header and tabs. |
| `system.tsx`     | `#/hosts/<name>/system`             | Drift, details, the diff, pin, jobs, events, generations. |
| `store.tsx`      | `#/hosts/<name>/store`              | Store use, profiles, collections, charts.                |
| `boot.tsx`       | `#/hosts/<name>/boot`               | Loader, entries, Set next boot.                          |
| `closure.tsx`    | `#/hosts/<name>/closure`            | The closure browser.                                     |
| `fleet.tsx`      | `#/fleet/<id>`                      | One fleet run.                                           |
| `freeze.tsx`     | every page                          | The frozen fleet's banner, and Freeze the fleet or Thaw the fleet on the Hosts page. |
| `flakes.tsx`     | `#/flakes`, `#/flakes/<id>`         | Flakes and one flake.                                    |
| `cache.tsx`      | `#/cache`, `#/cache/<id>`           | Caches and one cache.                                    |
| `jobs.tsx`       | `#/jobs`, `#/jobs/<id>`             | The job list, one job with live output and build tree.   |
| `builds.tsx`     | `#/builds`                          | The build history and products.                          |
| `provision.tsx`  | `#/provision`                       | Installs, agent keys, media.                             |
| `settings.tsx`   | `#/settings` (and the old `#/users`) | Theme, about, MCP address, backups, users and tokens.    |
| X-Libs views     | `#/account`                         | `AccountView`; Users and Tokens are `users_settings` on Settings. |

`pages.tsx` loads every view but the Overview with `React.lazy` the first time its page opens, under a `Suspense`
skeleton, so the first page waits only for its own code. What page titles and the Overview's cards need from other
pages lives outside the views, in `host_rows.ts` (hosts with their deployments, host tabs) and `closure_rows.ts`
(closure titles), so importing it does not pull a view into the first chunk. `config/vite.config.ts` also puts React
in a chunk of its own, which stays cached across releases.

## What comes from X-Libs

| X-Libs module                                   | Used for                                                            |
| ----------------------------------------------- | ------------------------------------------------------------------- |
| `server/config`                                 | Reading the server's settings from the environment.                 |
| `server/account_store`, `account_sign_in`, `passwords`, `hash_password` | Users, sessions, tokens, second factor, the password command. |
| `server/agents/hub`, `agents/local`, `agents/agent`, `agents/route` | The agent hub, the built-in agent, the WebSocket route.   |
| `agent/client`, `agent/session`, `agent/long_runs`, `agent/stalls`, `agent/tasks`, `agent/programs`, `agent/keys`, `agent/wake`, `agent/protocol` | The agent side of the protocol, long runs, key login, magic packets. |
| `server/runs`                                   | `follow_run`: copying a long run's output into a job.               |
| `server/poller`                                 | `CyclePoller`: one timer per watched thing.                         |
| `server/events`                                 | The `/api/events` change feed.                                      |
| `server/mcp`, `api_spec`                        | MCP tools from the routes.                                          |
| `server/forge_webhook`                          | Checking GitHub, Forgejo and GitLab signatures.                     |
| `server/notify/channels`                        | The `notifications` list: ntfy, webhook, mail and Apprise channels. |
| `backups`, `server/sqlite_backups`, `server/backup_routes` | Daily database backups and their routes.                 |
| `server/replies`, `server/web_folder`           | Error replies and serving the built page.                           |
| `durations`                                     | Parsing and formatting `30s`, `5m`, `2w`.                           |
| `web/*`, `web/react/*`                          | The shell, router, accounts client, tables, charts, dialogs, toasts, flow map, tree, badges, theme. |
