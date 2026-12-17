---
title: Installing
sidebar:
  order: 2
---

X-Nix comes as a flake in `nix/` with two NixOS modules: `nixosModules.default` runs the server on one machine, and
`nixosModules.agent` runs the agent on every machine you want to manage, the server's own included.

## 1. Add the flake

```nix
{
  inputs.x-nix.url = "github:x-tech-laboratories/X-Nix?dir=nix";

  outputs = { nixpkgs, x-nix, ... }: {
    nixosConfigurations.server = nixpkgs.lib.nixosSystem {
      modules = [ x-nix.nixosModules.default x-nix.nixosModules.agent ./server.nix ];
    };
    nixosConfigurations.workstation = nixpkgs.lib.nixosSystem {
      modules = [ x-nix.nixosModules.agent ./workstation.nix ];
    };
  };
}
```

## 2. Set the owner's password

An install has one owner, whose password hash lives in a password file. Make it on any machine with the flake checked
out:

```sh
nix develop
npm install
npm run hash-password -- x-nix-passwords   # asks for the password, never takes it as an argument
```

Keep the file as a secret, such as with sops-nix, and point `passwordHashFile` at it. There are no other users; others
who only watch get a read-only token. See [Owner and access](/user/users-and-access/).

## 3. Run the server

```nix
services.x-nix = {
  enable = true;
  passwordHashFile = config.sops.secrets.x_nix_password_hash.path;
  hosts.server.agent_key = "ssh-ed25519 AAAA... x-nix-agent-server";
  deployments.server = {
    flake = "github:example/nixos-config";
    configuration = "server";
  };
};

# The server's own machine is switched by its agent, so the server answering the web needs no root.
services.x-nix-agent = {
  enable = true;
  url = "ws://127.0.0.1:7720/api/agent";
  keyFile = config.sops.secrets.x_nix_agent_key.path;
};
```

Make the agent's key as [Agents](/user/agents/) shows. Secrets the jobs read on this machine, such as a flake's push key
or a cache's push token, must be readable by the `x-nix-agent` user. With `localAgent = true` the server works on its own
machine itself instead, as root through sudo rules, and needs no agent there; see [What runs as root](#what-runs-as-root).

The server listens on `127.0.0.1:7720`. Put it behind a reverse proxy with HTTPS, such as nginx or Caddy, which agents
and the browser both reach. `openFirewall = true` opens the port when you serve it directly. The server limits sign-in
tries by the visitor's address, which it reads from the proxy's `X-Forwarded-For` only when the proxy runs on the same
machine, so a proxy on another machine makes every visitor share one limit.

The module's `hosts`, `flakes`, `deployments` and `caches` take the settings in this guide, keyed by id; `provisioning`,
`fleet` and `notifications` take theirs. Each setting has the same name as in the [configuration
reference](/user/configuration/). The module writes them into the config file the server reads.

### Module options

| Option              | Default         | Meaning                                                                 |
| ------------------- | --------------- | ----------------------------------------------------------------------- |
| `enable`            | `false`         | Run the X-Nix server.                                                   |
| `host`              | `127.0.0.1`     | The address the server listens on.                                      |
| `port`              | `7720`          | The port the server listens on.                                         |
| `openFirewall`      | `false`         | Open the port in the firewall. X-Nix keeps sync off, so `syncPort` stays unset and no sync port is opened. |
| `serverName`        | the hostname    | What the page calls the server's machine, and that host's name.         |
| `passwordHashFile`  | required        | The owner's password file.                                              |
| `hosts`, `flakes`, `deployments`, `caches` | none | The things X-Nix watches, by id.                              |
| `provisioning`, `fleet`, `notifications`   | none | Their settings.                                               |
| `webhookSecretFile` | none            | Turns on the [push webhook](/user/integrations/#push-webhook).          |
| `githubApp.id`, `githubApp.keyFile` | none | A [GitHub App](/user/integrations/#github-app) that exists, which X-Nix reaches GitHub as; without them it is made on the page. |
| `serverKeyFile`     | none            | The server's own key, which signs what it sends agents; see [step 6](#6-sign-what-the-server-sends-agents). |
| `webhookDebounce`   | `10s`           | How long after the last push an evaluation starts.                      |
| `headPoll`          | `10s`           | How often the server asks GitHub, through its GitHub App, where the branches its flakes follow point; `off` never asks. See [Branch heads on GitHub](/user/flakes/#branch-heads-on-github). |
| `unknownSystem`     | `hold`          | What an automatic switch does with a host running a system no revision of its flake names: `hold` leaves it until it is switched once by hand, `replace` switches it like a host behind. See [Automatic switches](/user/deployments/#automatic-switch). |
| `historyRetention`  | `180d`          | How long finished jobs, builds, events and fleet runs are kept; `never` keeps them all. See [Jobs and builds](/user/jobs-and-builds/#how-long-history-is-kept). |
| `path`              | none            | Extra programs on the PATH of the commands the server runs.             |
| `signIn.sessionLifetime`, `signIn.rememberedLifetime` | `12h`, `30d` | How long a sign-in lasts without and with Keep me signed in. |
| `signIn.tokenLifetime` | `90d`        | The longest a token lasts; `never` for no limit.                         |
| `signIn.adminSecondFactor` | `true`   | The owner must set up a second factor before they change anything. |
| `localAgent`        | `false`         | Work on the server's own machine from the server itself rather than through its agent; for development or a loopback-only single host (see [below](#what-runs-as-root)). |
| `sudoRules`         | `localAgent`    | Install the sudo rules the built-in agent needs; see [below](#what-runs-as-root). |
| `sudoAllow.*`       | see below       | Add or drop groups of those rules; see [Least privilege](#least-privilege). |

### Without the module

`nix build` builds the `x-nix` program, which reads its settings from the environment, or from the flag of the same
name (`--host`, `--port`, `--config`, `--password-hash-file`, `--web-folder`); `x-nix --help` lists them:

| Variable                     | Default       | Meaning                                                              |
| ---------------------------- | ------------- | -------------------------------------------------------------------- |
| `X_NIX_CONFIG`               | required      | The JSON config file. Besides the flakes, deployments and caches, it must name `database` and `backups_folder`; see [The server's own keys](/user/configuration/#the-servers-own-keys). |
| `X_NIX_PASSWORD_HASH_FILE`   | required      | The owner's password file.                                           |
| `X_NIX_HOST`                 | `127.0.0.1`   | The address the server listens on.                                   |
| `X_NIX_PORT`                 | `7720`        | The port the server listens on.                                      |
| `X_NIX_WEB_FOLDER`           | the built page | The folder of the built page it serves.                             |
| `X_NIX_SERVER_NAME`          | the hostname  | What the page calls the server's machine.                            |
| `X_NIX_WEBHOOK_SECRET_FILE`  | none          | The push webhook's shared secret; the webhook is off without it.     |
| `X_NIX_GITHUB_APP_ID`, `X_NIX_GITHUB_APP_KEY_FILE` | none | A [GitHub App](/user/integrations/#github-app) that exists and its private key, which go together. |
| `X_NIX_SERVER_KEY_FILE`      | none          | The server's ed25519 private key, which signs what it sends agents; without it agents tell the server only by its TLS certificate. |
| `X_NIX_WEBHOOK_DEBOUNCE`     | `10s`         | How long after the last push to a deployment or flake it is evaluated or read. |
| `X_NIX_HEAD_POLL`            | `10s`         | How often the server asks GitHub where the followed branches point, with the GitHub App's token; `off` never asks. |
| `X_NIX_UNKNOWN_SYSTEM`       | `hold`        | `hold` or `replace`: what an automatic switch does with a host running a system no revision of its flake names. |
| `X_NIX_HISTORY_RETENTION`    | `180d`        | How long finished jobs, builds, events and fleet runs are kept; `never` keeps them all. |
| `X_NIX_LOCAL_AGENT`          | `no`          | `yes` to work on this machine from the server itself rather than through its agent. |
| `X_NIX_OIDC_*`               | none          | [Single sign-on](/user/users-and-access/#single-sign-on).           |

The state lives beside the database the config names: the database itself, `accounts.db` with the users, sessions and
tokens, and the built-in agent's folder. How long sign-ins and tokens last and who needs a second factor are keys of the
config file too (`session_seconds`, `remembered_seconds`, `token_days`, `second_factor_from`), which the module writes
from its `signIn` options.

The config file is JSON; `config.example.json` in the repository is a complete example.

## 4. Sign in

Open the page, sign in with the name and password from step 2, and the Overview shows your first deployment. Its first
reading arrives within a minute; its first evaluation can take a few minutes.

## 5. Add more machines

Every other machine runs the agent. [Agents](/user/agents/) shows how to make its key and enable it. Then add a
deployment for it:

```nix
services.x-nix.hosts.workstation.agent_key = "ssh-ed25519 AAAA... x-nix-agent-workstation";
services.x-nix.deployments.workstation = {
  host = "workstation";
  flake = "fleet";
  configuration = "workstation";
};
```

## 6. Sign what the server sends agents

An agent runs what the server asks as root-equivalent, and without more it tells the server only by its TLS
certificate. Give the server a key of its own and list its public line on every agent, and each agent then answers only
a server that signs with that key, and refuses every message it did not sign.

1. Make the key on any machine, and keep the private file as a secret, such as a sops secret:

   ```sh
   ssh-keygen -t ed25519 -N "" -C x-nix-server -f server_key
   ```

2. Give the private file to the server. It starts signing at once; agents that do not list its key keep working as
   before.

   ```nix
   services.x-nix.serverKeyFile = config.sops.secrets.x_nix_server_key.path;
   ```

3. Put the line from `server_key.pub` in every agent's configuration, the server's own machine's agent included, and
   deploy them. The Provision page shows the same line and its fingerprint under **Server key**.

   ```nix
   services.x-nix-agent.serverPublicKeys = [ "ssh-ed25519 AAAA... x-nix-server" ];
   ```

4. Check each host's Machine tab: **Server check** says *verifies the server's key* for an agent that checks it and
   *TLS only* for one that does not. An agent with an empty list also gets a warning when its system is built, unless
   it dials a server on its own machine over loopback (`ws://127.0.0.1:<port>/api/agent`).

Give the server its key first: an agent that lists a key refuses a server that does not sign with it, so an agent
updated before the server cannot connect until the server has its key. A server that is given a key file it cannot
read, or one that is not ed25519, refuses to start rather than run unsigned. `localAgent = true` needs none of this for
the server's own machine, whose built-in agent is the server itself.

To change the key, make a new one, add its line beside the old one in every agent's `serverPublicKeys` and deploy them,
switch the server's `serverKeyFile` to the new key, then drop the old line from the agents.

The key signs but does not encrypt; TLS still does that. Someone who can end the agents' TLS connections, such as a
proxy or whoever holds a certificate the agents trust, can still read everything that passes, and can change or make up
what an agent answers the server. They cannot send an agent an operation, a long run or anything else the server did
not sign, replay an old message or move one to another connection, and cannot log in to an agent as the server without
the server's private key. Whoever holds that key, or controls the server, can still run anything on every agent;
[`allowedFlakes` and `requireSignedCommits`](/user/agents/#what-the-server-may-switch-to) at least keep the owner's
account or token to the flakes and signed commits each host allows.

## What runs as root

The server runs as the `x-nix` user and the agent as `x-nix-agent`. Both are in the `systemd-journal` group, so they can
read the last garbage collection from the journal.

By default the server runs no command as root: every machine, its own included, is worked on by its agent, and the
server's unit is sandboxed, with no new privileges and the file system read-only but for its state and the install media
folder, `/var/lib/x-nix-media`, which the agent writes and the server reads. A flaw in the part that answers the web
then stops at the `x-nix` user, though the owner's account can still switch every machine.

Switching, rolling back, rebooting, collecting garbage, setting the next boot and keeping a host awake need root. The
agent module ships sudo rules, and so does the server module when `localAgent` is on, that let the service user run
those commands with `sudo -n` and no password, each matched by its path under `/run/current-system/sw/bin`. Where the
command line is fixed, a rule is a regular expression over all its arguments (sudo 1.9.10 or later), so it allows that
command line and no other; with an older sudo the module falls back to wider shell-style patterns.

| Rule                                                                   | For                                          | Arguments allowed |
| ---------------------------------------------------------------------- | -------------------------------------------- | ----------------- |
| `nixos-rebuild <mode> --flake …`                                        | switch, boot, test, dry activation, pull mode | any flake and `rebuild_args` |
| `/nix/store/*-nixos-system-*/bin/switch-to-configuration <mode>`        | switch from the cache, the watchdog's rollback | any NixOS system in the store |
| `nix-env -p /nix/var/nix/profiles/system --switch-generation N`         | rollback, the watchdog                       | a generation number |
| `/nix/var/nix/profiles/system/bin/switch-to-configuration switch`       | rollback                                     | exact |
| `systemctl reboot`                                                      | reboot                                       | exact |
| `bootctl list --json=short`, or `cat /boot/grub/grub.cfg` and `grub-editenv list` | boot entries, for the host's own boot loader | exact |
| `systemd-inhibit … cat`                                                 | `sudoAllow.sleepInhibitors`                  | exact |
| `nix-collect-garbage`                                                   | Collect Garbage from an older server         | exactly `sudoAllow.collectGarbageArgs`, by default `collectGarbage.args`; any when null |
| `nix-env -p /nix/var/nix/profiles/system --set /nix/store/<hash>-nixos-system-…` | `sudoAllow.cacheSwitch`             | one NixOS system |
| `nix … flake update --flake …` and `cp -T <tmp>/x-nix-update-XXXXXX/flake.lock …/flake.lock` | `sudoAllow.flakeUpdates` | any `nix_args`; the copy is exact |
| `kill -TERM <pids>`, `kill -KILL <pids>`                                | `sudoAllow.lockHolders`                      | process ids other than 1 |
| `kill -STOP <pids>`, `kill -CONT <pids>`, and with run units `systemctl freeze` and `thaw x-nix-run-<run id>.service` | `sudoAllow.freezeRuns`, Force start | process ids other than 1; one run unit |
| `systemd-run --unit=x-nix-run-<run id>.service … -- <node> <runner.ts> <run folder>`, `systemctl stop x-nix-run-<run id>.service` | `sudoAllow.runUnits` (agent only) | the agent's runner as a non-root user, with the module's properties |
| `systemd-run --unit=x-nix-watchdog-<token>.service … -- <node> <watchdog.ts> <switch folder>` | `sudoAllow.runUnits` (agent only), a guarded switch's watchdog | the agent's watchdog as a non-root user, exact properties |
| `bootctl set-oneshot <entry>`, `grub-reboot <entry>` or `efibootmgr --bootnext XXXX`, whichever the host boots with | `sudoAllow.bootEntries` | one entry, no options |
| `/nix/store/<hash>-x-nix-post-switch-<name>`                            | the host's own `switchCommands.postSwitch`   | none |
| `systemctl start x-nix-gc.service`                                      | Collect Garbage, `collectGarbage.enable`     | exact |
| `systemctl start <unit>`                                                | a cache's Collect now, each unit in `hostUnits` | exact |
| `/bin/sh -c …`                                                          | `sudoAllow.postSwitch`, off on a host that declares `switchCommands` | any command |
| `ssh …`                                                                 | `sudoAllow.targetHost`                       | any |

The `x-nix-agent` user is root-equivalent, and so is the `x-nix` user when `localAgent` is on, whatever you turn off:
`nixos-rebuild` builds and activates whatever flake it is given, and `switch-to-configuration` runs from any store path
named like a NixOS system, which any user can add to the store. The `post_switch`, `ssh` and unrestricted
`nix-collect-garbage` and `nix flake update` rules are each a root shell on their own, too. The narrow rules keep a
mistake or a confused command to the one thing it was meant for; they are not a boundary against someone who controls
the agent or the server. The server module's unit is left unsandboxed with `localAgent`, so a switch can write the
system. Set `sudoRules = false` on either module to write your own, such as for a `rebuild_bin` outside the system
profile. To limit which flakes and commits the server may switch a host to, see
[What the server may switch to](/user/agents/#what-the-server-may-switch-to).

`localAgent` makes the process that answers the web effectively root, so it is meant for development or a single host
whose server listens only on loopback, behind a reverse proxy on the same machine. The module warns when it is combined
with `openFirewall` or a `host` other than loopback.

Without `localAgent`, the server's unit is also kept to the system calls of an ordinary service
(`SystemCallFilter=@system-service`) and to Unix, IP and netlink sockets, sees only its own processes in `/proc`
(`ProtectProc=invisible`), and has no shared IPC. The agent's unit is not sandboxed further: `sudo`, and every switch,
build and activation it starts as root without run units, inherit the unit's sandbox, and a system call filter or a
private mount namespace there would break them.

### Least privilege

A host gets only the rules its own configuration shows it needs. The boot loader rules are those of the loader it boots
with, systemd-boot, GRUB or another EFI loader. `targetHost` and `flakeUpdates`, each a root shell by itself, are off
until you turn them on. The rest stay on, since only the server's config shows whether a deployment uses them; turn off
on a host what no deployment switched on it uses (the server module takes the same options for `localAgent`):

```nix
services.x-nix-agent.sudoAllow = {
  targetHost = true;       # a deployment switched from here sets target_host
  flakeUpdates = true;     # a flake updated here is a local checkout with require_sudo
  postSwitch = false;      # no deployment on this host sets post_switch
  bootEntries = false;     # nobody uses Set next boot here
  lockHolders = false;     # none sets close_nix_lock_holders
  freezeRuns = false;      # nobody force starts a job here
  cacheSwitch = false;     # none switches from a cache (cache or cache_url)
  sleepInhibitors = false; # the host never sleeps
  collectGarbageArgs = [ "--delete-older-than" "7d" ]; # exactly this host's gc.gc_args
};
```

A step that needs a group you left out fails at once, naming the `sudoAllow` option that adds it. Setting
`users.users.x-nix-agent.uid` and `users.groups.x-nix-agent.gid` lets the run unit rule name the agent's own ids rather
than any id but root's; set them only to the ids the user already has. `runUnits` follows `runUnits.enable`.

### Secrets in the server's settings

The server module writes `hosts`, `flakes`, `deployments`, `caches`, `provisioning`, `fleet` and `notifications` into
the Nix store, which every user of the machine can read. Give each secret as a file instead: a flake's
`access_tokens_file`, `push_ssh_key` and `commit_signing_key`, provisioning's `ssh_key`, and a notification channel's
`token_file`, `password_file`, `topic_file`, `url_file`, `bearer_token_file` or `urls_file`. The module refuses private
key material anywhere in them, and a secret's file setting that holds the secret itself, and warns about a secret given
inline under its plain name, a URL carrying a password or token, apprise `urls`, and webhook `headers` that look like
credentials, which have no file form; send those as `bearer_token_file` or inside the `url_file`.

Both services carry `nix-diff`, `nixos-anywhere`, `ssh` and `nix-eval-jobs` on their PATH.
