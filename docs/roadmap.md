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

## Quality

### The page's calls through the route table

X-Nix's page runs on X-App's base page but still fetches its own REST routes with `create_api`, beside the route
table `nix` the base app serves. Move the views onto `host_table("nix")`'s calls, as the other X-apps' pages make
theirs, so the page and MCP reach the server one way.

### X-App's index checks

X-App's tsconfig presets check each index (`noUncheckedIndexedAccess`), which X-Nix's code was written without, so
`config/tsconfig.*.json` turns it off. Take on the checks and drop the override.

### A flaky agent key test

The agent key test in `tests/provisioning.test.ts` has the system's OpenSSL tools read back a generated key and compares
the result with the line X-Nix made. In CI it failed once with `error:1E08010C:DECODER routines::unsupported` on a pull
request that did not touch it, and passed on rerun. Find what makes the key readable only sometimes, such as the key's
format or the OpenSSL on the runner, and make the test deterministic.
