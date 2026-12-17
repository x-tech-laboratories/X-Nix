---
title: Upgrading
sidebar:
  order: 16
---

What to change when you move to a newer X-Nix, newest first. Each item is a change that needs something of you; the
[releases page](https://github.com/x-tech-laboratories/X-Nix/releases) lists every change. Update the server and every agent together: they share one protocol.

## Updates land once they evaluate (2026-12-14)

- A flake's `check_update` defaults to `evaluate`: an update lands once every system naming the flake evaluates
  against the new lock, and the landed revision is then built per deployment. Set `"check_update": "build"` to land a
  `github:` flake's update only once one Build per deployment of the new lock passes; those Builds now run as children
  of the update, on each deployment's build host, rather than one after another inside it. See
  [Building before it lands](/user/flakes/#building-before-it-lands).
- An agent older than the server ignores the candidate and still builds every checked system inside the update before
  it lands. Update the agent on each flake's host for the Builds per deployment.

## Running on X-App's base app (2026-11-29)

X-Nix's server now runs on X-App's base server.

- The NixOS module writes the base's keys into the config for you. Without the module, the config file must now name
  `database` and `backups_folder`, and the sign-in lifetimes and second factor are config keys (`session_seconds`,
  `remembered_seconds`, `token_days`, `second_factor_from`) rather than variables. The server listens on `X_NIX_HOST`
  and `X_NIX_PORT`, and `X_NIX_STATE_DIR` is gone: the state lives beside the database. See
  [Without the module](/user/installing/#without-the-module) and
  [The server's own keys](/user/configuration/#the-servers-own-keys).
- Users, sessions and tokens move once, after a backup, into `accounts.db` beside the database, so restoring a backup
  of the data no longer changes who can sign in. Existing tokens keep working.

## Sudo rules per host (2026-11-27)

Each host gets only the sudo rules its own configuration needs. A host whose deployments use `target_host` needs
`sudoAllow.targetHost = true`, and one that updates a local checkout under sudo needs `sudoAllow.flakeUpdates = true`.
A command whose rules are left out fails at once, naming the option. See [Least privilege](/user/installing/#least-privilege).

## Safer unattended updates (2026-11-26)

- `magic_rollback` defaults to `true` for every deployment without a `target_host`: a switch X-Nix cannot confirm
  afterwards is rolled back. Set `"magic_rollback": false` to keep the old behaviour.
- A flake's `check_update` defaults to `build`, so every checked system is built before an update lands. Set
  `"check_update": "evaluate"` to only evaluate.
- With `fleet.stages` set, automatic switches of a later stage wait for the earlier stages to switch and soak. Set
  `"auto_switch_staged": false` in `fleet` to keep them independent.

## One owner per install (2026-12-16)

X-Nix runs on X-App 0.207, where an install has one owner and nothing else signs in with a password:

- The `viewer`, `operator` and `admin` roles, the Users page and users added there are gone. The password file's first
  line is the owner; further lines are ignored. Sign in with the password alone.
- A token the config declares with the `read` scope signs in read-only, as before; it still downloads nothing. Give
  anyone who should only watch the fleet such a token, or a read-only token from the Account page.
- The config's `second_factor_from` becomes `second_factor_required`; the older key still turns it on, and the
  module's `signIn.adminSecondFactor` now writes the new one.
- Jobs and fleet runs record `the owner` or `the owner (token)` as who started them.
- The app's sync port moves from 7721 to 27721. X-Nix keeps sync off, so nothing listens there and `openFirewall`
  opens only the web port.

## Second factor for admins (2026-11-21)

Admins can only read until they set up a second factor on the Account page. `signIn.adminSecondFactor = false` turns
the requirement off.

## Security hardening (2026-11-21)

- `services.x-nix` needs `services.x-nix-agent` on the server's own machine, with its key under
  `services.x-nix.hosts`, or `localAgent = true`.
- Pull mode needs `allowedSignersFile`, or `allowUnsigned = true`, and refuses plain `http://` and `git://` remotes.
- Downloads of build products and install media need an admin.

## Hosts, flakes and caches as their own entities (2026-11-03)

- The top-level `agents` and `wake_on_lan` move to `hosts`, as do a deployment's `gc`, `boot`, `require_sudo` and
  `inhibit_sleep`. The module's `services.x-nix.agents` and `wakeOnLan` are removed; set each host's `agent_key` and
  `wake_on_lan` under `services.x-nix.hosts`.
- `update_at`, `push_ssh_key`, `commit_author`, `commit_message` and `max_input_age` move from deployments to
  `flakes`, which deployments and caches name by id in `flake`. The deployment's Update action is gone, and fleet runs
  no longer update.
- A deployment naming a `cache` refuses `cache_url`, `build_at`, `build_agent` and `build_root_dir`.
- A config naming two deployments on one host, counting a deployment with no host as the server's own, is refused.
- The agent protocol is version 2: update every agent with the server. A guarded switch (pre-switch checks, health
  commands or `magic_rollback`) runs on the switch agent's own host and no longer takes a `target_host`.
- Collect Garbage and Set next boot move from `/api/deployments` to `/api/hosts`.

## Pages removed (2026-11-01)

The Secrets, Options and Inventory pages, and the `inventory` setting, are gone; remove `inventory` from the config.
