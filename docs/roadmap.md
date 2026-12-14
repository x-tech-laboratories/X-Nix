---
title: Roadmap
sidebar:
  order: 3
---

What X-Nix does not do yet. What it does today is in the [user guide](/user/) and the
[architecture](/developer/architecture/), and what changed when is in the [changelog](/changelog/). When an item ships,
its commit takes it off this page and describes it in the guides.

## Platforms

### Desktop and Android portals

The [Application Standard](https://x-tech-laboratories.github.io/standards/application/) asks every app whose daemon
belongs on one host to ship desktop and Android apps as portals onto it. X-Nix is a web page only today. The desktop
app is Electron on the X-App window and bridge, and the Android app is Capacitor, both wrapping the same `src/web`
page and connecting to a remote X-Nix server signed in with the user's name and password. Neither offers
"This computer", since X-Nix's server manages other machines.

## Extending X-Nix

### Plugins

Every X-app runs the X-App plugin host, so others can add to it without changing it. X-Nix has none yet: its hooks
(a job started or ended, a switch verified or rolled back), its providers (where a notification goes) and a Plugins
section on Settings, through X-App's `plugins`, `plugin_folder` and `server/plugin_files`.

## Deployments

### Drive everything from flake revisions

Replace the owners' timers with a reconciler keyed on flake revisions: keep every revision, evaluate each deployment
once per revision, build and cache per store path, deploy hosts that are behind the newest revision, and supersede by
revision, all started by events rather than polling. The design and its steps are in
[Revision-driven reconciliation](/developer/revisions/); it also settles the next item.

### Keep a build when a new revision leaves the system unchanged

Superseding stops an evaluation or build as soon as the flake has a newer revision, even when that revision builds the
same system for the host. Evaluate the new revision first and let the running build go on when its toplevel is
unchanged. This needs deciding how long a build may wait on that evaluation.

### Build the evaluated derivation more often

A Build reuses the derivation its evaluation found only for a flake fixed at a commit, and only when a host evaluated
it: `path:` flakes fall back to `nixos-rebuild`, and a cache's check rows do not report the derivation, so deployments a
cache evaluates get no fast path. Keep the derivation in both cases.

### Hold more of the work a freeze or a maintenance window should hold

The fleet freeze and the maintenance windows stop new automatic work. They do not hold an automatic switch already
building, a job already running, or a switch an agent in pull mode takes from Git by itself. Hold the waiting switch
at its switch step, and tell pulling agents about the freeze and their windows.

## GitHub

### Every GitHub call through the App

X-Nix holds a [GitHub App](/user/integrations/#github-app) and shows what its tokens reach, but its jobs still use
the older credentials: a flake's `access_tokens_file` for Nix's fetches and pull requests, its own `github_app_id` and
`github_app_key_file`, and `push_ssh_key` for pushing the lock. Hand each job an installation token instead (Nix's
`access-tokens` for its fetches, the pull request's calls, and an HTTPS push in place of the deploy key), and retire
those keys.

### Watch branch heads through the App

Find new revisions within seconds without webhooks: one batched GraphQL query every 10 seconds, with the App's token,
for the head of each flake's branch and every input's branch; read a flake whose branch moved, update at once only the
`watch_inputs` that moved, and the other inputs every `update_every` (default one day). Repositories the token cannot
read fall back to anonymous `git ls-remote`.

## Access

### Roles scoped by tag

Roles are fleet-wide: viewer, operator and admin. Let an operator act only on the hosts and deployments with given tags,
through X-App's per-user `access`. This needs an access rule on every route that names a host or a deployment.

## Security

### An agent without root

[An agent without root](/developer/agent-without-root/) plans taking root away from the agent's user in stages; stages
1 and 2 (only the sudo rules a host uses, and the host's own commands) are built. Still to do:

- **Stage 3: typed operations.** Replace each privileged `programs` use (reboot, next boot, rollback, collection,
  stopping lock holders, inhibiting sleep, the switch's steps) with an operation that names what it wants, so the agent
  builds and checks every privileged command line itself, and refuses `sudo` in `programs`.
- **Stage 4: a root activation helper.** A small socket-activated root service that activates only closures signed by
  the host's trusted keys, or built from an allowed flake at a signed commit, and does the other privileged actions,
  so the agent's sudo rules can go. Today's `allowedFlakes` and `requireSignedCommits` bind X-Nix's own operations but
  not a compromised server process, which can still run programs as the agent's user.
- **Stage 5: pull-only mode.** `pull.only = true`: the agent never takes a switch from the server, only from Git
  through the helper, so a compromised server can do nothing to a host's system.

## Quality

### The page's calls through the route table

X-Nix's page runs on X-App's base page but still fetches its own REST routes with `create_api`, beside the route
table `nix` the base app serves. Move the views onto `host_table("nix")`'s calls, as the other X-apps' pages make
theirs, so the page and MCP reach the server one way.

### A flaky agent key test

The agent key test in `tests/provisioning.test.ts` has the system's OpenSSL tools read back a generated key and compares
the result with the line X-Nix made. In CI it failed once with `error:1E08010C:DECODER routines::unsupported` on a pull
request that did not touch it, and passed on rerun. Find what makes the key readable only sometimes, such as the key's
format or the OpenSSL on the runner, and make the test deterministic.

### Services stopped mid-cycle

Stopping the server while a poller cycle runs can end in an unhandled rejection: X-App's `CyclePoller.tick` goes on
with the cycle after `stop()`, and `nix_services` closes the store at once. Have the stop wait for running cycles
before it closes the store, beside the X-App fix in its `docs/TODO.md`.

### Diagrams from before X-App

The draw.io diagrams in the developer guide (`server-modules`, `inside-the-server`, `web-modules`, `module-layers`)
still show modules from before the move onto X-App, such as `mcp.ts`, and name X-Libs. Redraw them from the module
tables.
