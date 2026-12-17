---
title: Agents
sidebar:
  order: 7
---

Every machine X-Nix manages runs `x-nix-agent`, the server's own included. The agent dials out to the server, so nothing
listens on the machine and it needs no open port; a laptop that sleeps simply reconnects when it wakes. On the server's
own machine it dials `ws://127.0.0.1:<port>/api/agent`; it needs none there only when the server's `localAgent` is on.

## Setting up a host

1. Make the host's key on the host, and keep the private half only there:

   ```sh
   ssh-keygen -t ed25519 -N "" -C x-nix-agent-workstation -f /etc/x-nix-agent/key
   ```

2. Declare its public half in the server's config, as the host's `agent_key`:

   ```nix
   services.x-nix.hosts.workstation.agent_key = "ssh-ed25519 AAAA... x-nix-agent-workstation";
   ```

3. Enable the agent on the host:

   ```nix
   services.x-nix-agent = {
     enable = true;
     url = "wss://nix.example.org/api/agent";
     keyFile = "/etc/x-nix-agent/key";   # or a sops secret
     # The server's public key, so the agent answers only the server holding it.
     serverPublicKeys = [ "ssh-ed25519 AAAA... x-nix-server" ];
   };
   ```

The agent logs in by proving it holds the key the server's config declares for its host. With `serverPublicKeys` it
also checks that the server signs its challenge and every message with one of those keys, and refuses the server
otherwise; see [Installing](/user/installing/#6-sign-what-the-server-sends-agents). A host's Machine tab shows
whether its agent is connected, and the Overview lists hosts whose agent is not under **Needs attention**.

A host X-Nix installed from the [Provision](/user/provisioning/) page has its key made for it and is accepted
without step 2, until you declare it.

### Agent module options

| Option        | Default        | Meaning                                                              |
| ------------- | -------------- | -------------------------------------------------------------------- |
| `enable`      | `false`        | Run the agent.                                                       |
| `url`         | required       | The server's agent address, `wss://<server>/api/agent`.              |
| `keyFile`     | required       | The host's private key.                                              |
| `serverPublicKeys` | none      | The server's public key lines; the agent then answers only a server signing with one of them. |
| `allowedFlakes` | none (any)   | The flakes the server may have this agent evaluate, build and switch from; see [What the server may switch to](#what-the-server-may-switch-to). |
| `requireSignedCommits` | `false` | Activate a system only from a commit signed by a key in `pull.allowedSignersFile`. |
| `host`        | the hostname   | The name the agent logs in as, which must be the host's id in the server's config. |
| `path`        | none           | Extra programs on the PATH of the commands the agent runs.           |
| `sudoRules`   | `true`         | Install the sudo rules the agent needs; see [Installing](/user/installing/#what-runs-as-root). |
| `sudoAllow.postSwitch`, `.bootEntries`, `.lockHolders`, `.freezeRuns`, `.cacheSwitch`, `.sleepInhibitors` | `true` | Each keeps one group of sudo rules; see [Least privilege](/user/installing/#least-privilege). |
| `sudoAllow.targetHost`, `.flakeUpdates` | `false` | Each adds a group of sudo rules that is a root shell by itself. |
| `sudoAllow.runUnits` | `runUnits.enable` | Keep the rules that start and stop run units. |
| `sudoAllow.collectGarbageArgs` | any | The exact arguments Collect Garbage may pass to `nix-collect-garbage` as root. |
| `switchCommands.preSwitchChecks`, `.healthCommands`, `.postSwitch` | none | The host's own switch commands, by name, which the server's `host_*` settings name; see [The host's own commands](/user/deployments/#the-hosts-own-commands). |
| `switchCommands.enable` | any declared | Run only the host's own switch commands, never the server's text, and drop the `/bin/sh -c` sudo rule. |
| `collectGarbage.enable` | `true` | Add `x-nix-gc.service`, which Collect Garbage starts instead of running `nix-collect-garbage` with the server's arguments. |
| `collectGarbage.args` | `nix.gc.options`, else `--delete-older-than 7d` | The unit's `nix-collect-garbage` arguments. |
| `hostUnits` | none | Further `.service` units of the host the server may start with `systemctl start`, each with a sudo rule of its own, such as a cache's `gc_unit`; see [Caches](/user/caches/#storage-and-garbage-collection). |
| `runUnits.enable` | `true`    | Run each job as a transient systemd unit, `x-nix-run-<run id>.service`, so stopping it stops every process it started. |
| `runUnits.slice` | `nix-work.slice` | The slice those units share, and with it the slice's memory and CPU limits. |
| `runUnits.properties` | the agent's scheduling | Further unit properties; by default the agent unit's `Nice`, `CPUSchedulingPolicy`, `IOSchedulingClass`, `IOSchedulingPriority`, `OOMScoreAdjust` and `UMask`. |
| `pull.*`      |                | Pull mode, below.                                                    |

## What the server may switch to

By default an agent evaluates, builds and switches to whatever flake and system the server sends, as root through its
sudo rules, so the owner's account or token can point every host at any flake. Two options put limits on the host itself:

```nix
services.x-nix-agent = {
  # The flakes this host takes, as prefixes: a repository at any commit, folder or attribute, or, ending in `/`,
  # everything under it.
  allowedFlakes = [ "github:example/nixos-config" "git+https://git.example.org/infra/" ];
  # Activate only commits signed by these keys, as pull mode checks them.
  requireSignedCommits = true;
  pull.allowedSignersFile = pkgs.writeText "allowed_signers" "me@example.org ssh-ed25519 AAAA...";
};
```

With `allowedFlakes`, the agent refuses any evaluation, build, cache job, install, install medium or flake update of a
flake no prefix allows, and any program that names one, swaps a flake's inputs (`--override-input`,
`--override-flake`, `--inputs-from`) or evaluates an expression or file in place of a flake. `github:example/config`
allows that repository but not `github:example/config-fork`, nor a reference whose `host=` points elsewhere. A switch
activates a store path, as a switch from the cache or of the evaluated system does, only when the agent evaluated it
itself from an allowed flake, or when it is one of the host's own system generations; otherwise it evaluates the
flake and commit the server says the system came from, and refuses unless that names the same system. Pull mode keeps
its own checks.

With `requireSignedCommits`, the agent fetches the commit it is to evaluate or switch to with Git, into
`/var/lib/x-nix-agent/policy-git`, and checks its signature against `pull.allowedSignersFile`, as pull mode does; a
flake that names no commit, or is not a Git repository, is refused. The commit is fetched from the flake's own
repository (`https://github.com/owner/repo.git` for `github:owner/repo`), so a private repository needs Git access for
the `x-nix-agent` user, such as a `git+ssh://` flake with a deploy key.

A refused switch says why on its page, as a pre-switch check's refusal does, and a refused evaluation shows the reason
as its error. The agent keeps the systems and commits it checked in `/var/lib/x-nix-agent/policy-records.json`.

Both are off by default, as turning them on refuses every flake a host has not listed. They bind the operations X-Nix
sends, so the owner's session or token, or a server misconfigured to use another flake, cannot reach past them. They do
not change the sudo rules: the server can still run programs as the `x-nix-agent` user, which is root-equivalent (see
[What runs as root](/user/installing/#what-runs-as-root)), so they are not a boundary against someone who has taken
over the server process itself. Sign what the server sends with
[`serverPublicKeys`](/user/installing/#6-sign-what-the-server-sends-agents) as well; the module warns when it is empty
for a server that is not on the same machine.

## What the agent runs

The agent runs only the programs X-Nix needs, such as `nix`, `nixos-rebuild`, `git` and `bootctl`, each with its
arguments. A host that declares its `switchCommands` runs only those, by the names the server sends, and its
`postSwitch` commands as root through scripts the sudo rules name exactly. Otherwise the deprecated text in the server's
`pre_switch_checks`, `health_commands` and `post_switch` runs with `/bin/sh -c`, `post_switch` as root, so whoever
controls the server or its config can run commands on that host. `push_command` still runs as written on the cache's
build host. Collect Garbage starts the host's `x-nix-gc.service` when it has one. See
[Running the agent without root](/developer/agent-without-root/) for what is left.

A job's page shows what it asked the agent to do, and its output shows each program as it starts. Long jobs keep running
if the agent restarts or loses its connection, and the server follows them again once the agent is back.

### Runs on the agent

Each long job runs in a folder on its agent, which the server removes once it has read the job's end. The **Runs**
section of a host's Machine tab (and `list_host_runs` over MCP) lists every run the agent still holds, with the job that
follows it. A run with no job was left behind, such as by a job whose history was lost; **Stop** ends one still running
and **Remove** deletes an ended one's folder. Stopping a run a job follows stops that job, as Stop on its page does. Reading
the list does not wake a sleeping host.

## Pull mode

Pull mode lets a host keep deploying from Git while the X-Nix server is down. Once the server has been unreachable for
`after`, the agent asks its Git remotes, in order, every `interval` for the head of their branch with `git ls-remote`.
When the head moves, it fetches that commit with its history into its own repository under its state folder
(`pull.git`), checks that it descends from the revision deployed last with `git merge-base --is-ancestor`, checks the
commit's signature with `git verify-commit` against `allowedSignersFile`, then runs

```sh
nixos-rebuild switch --flake 'git+<url>?ref=refs/heads/<branch>&rev=<revision>#<configuration>' --no-update-lock-file
```

and logs what it does. The first fetch brings the branch's whole history; the repository is kept, so later fetches bring
only the new commits. `--no-update-lock-file` makes an input missing from the commit's `flake.lock` an error, so
nothing outside the signed tree is resolved anew.

The first revision it sees is only noted as deployed, so turning pull mode on never switches by itself. After that it
switches only forwards:

- A revision that does not descend from the one deployed last, such as an older commit the branch was pointed back at,
  is refused, even when an allowed signer once signed it.
- A branch whose history was rewritten, so the deployed revision is no longer in it, is refused the same way.
- A commit with no allowed signature is refused. Only the head commit's own signature is checked, not those of the
  commits before it.

Each refused revision is logged once and not fetched again, and the server shows it as an error event on the host's
deployments once it is back. A revision that cannot be fetched is tried again at the next interval. To deploy a
rewritten branch, set `allowRewind = true` until the host has switched to it, then turn it off again.

A host in pull mode switches to whatever its remotes say once the server is out of reach, and someone who can block the
server can choose when that is. So it needs the keys its commits are signed with, as Git's allowed signers file, such
as `me@example.org ssh-ed25519 AAAA...` per line; only SSH signatures are checked. `allowUnsigned = true` switches to
unsigned commits instead, which hands root on the host to anyone who can push to a remote or impersonate one; the
ancestry check still applies. Once the server is back, the agent reports each switch, which joins the job history of
every deployment on that host with the trigger `agent pull`.

The revision deployed last is the one pull mode noted or switched to itself. A switch the server made while it was
reachable does not move it, so pull mode can still switch to a signed descendant of the noted revision that is older
than what the server deployed.

```nix
services.x-nix-agent.pull = {
  enable = true;
  remotes = [
    { url = "https://github.com/example/nixos-config"; }
    { url = "https://git.example.org/example/nixos-config"; }
  ];
  allowedSignersFile = pkgs.writeText "allowed_signers" "me@example.org ssh-ed25519 AAAA...";
};
```

| Option          | Default          | Meaning                                                        |
| --------------- | ---------------- | -------------------------------------------------------------- |
| `remotes`       | required         | `{ url, branch }` entries (branch `main` by default), asked in order; https://, ssh:// or file://. |
| `allowedSignersFile` | required unless `allowUnsigned` | The keys a commit must be signed with, in Git's allowed signers format. |
| `allowUnsigned` | `false`          | Switch to unsigned commits when no `allowedSignersFile` is given. |
| `allowRewind`   | `false`          | Switch to a revision that does not descend from the one deployed last, such as an older commit or rewritten history. |
| `after`         | `15m`            | How long the server must be unreachable before the agent deploys. |
| `interval`      | `5m`             | How often the remotes are asked; at least 30 seconds.          |
| `configuration` | the agent's host | The `nixosConfigurations` attribute.                           |
| `rebuildArgs`   | none             | Arguments after the switch.                                    |
| `requireSudo`   | `true`           | Run the switch under `sudo -n`.                                |

Without the module, the agent reads `X_NIX_AGENT_URL`, `X_NIX_AGENT_KEY_FILE`, `X_NIX_AGENT_HOST` and
`X_NIX_AGENT_STATE_DIR` from its environment, the server's public key lines from the JSON list
`X_NIX_AGENT_SERVER_KEYS_FILE` names, refusing to start when one is not an ed25519 key, and its pull settings from the
JSON file `X_NIX_AGENT_PULL_FILE` names
(with `rebuild_bin`, `rebuild_args`, `require_sudo`, `git_bin`, `allowed_signers`, `allow_unsigned` and `allow_rewind` in
snake case).

The agent also reads these; the first four name JSON files the module writes from the options above. Without the module each
is optional:

| Variable                     | Written from                       | Without it                                                   |
| ---------------------------- | ---------------------------------- | ------------------------------------------------------------ |
| `X_NIX_AGENT_POLICY_FILE`    | `allowedFlakes`, `requireSignedCommits` | Any flake, any commit.                                  |
| `X_NIX_AGENT_RUN_UNIT_FILE`  | `runUnits.slice`, `runUnits.properties` (`slice`, `properties`) | Each run is a process group of the agent's, not a transient unit. |
| `X_NIX_AGENT_SUDO_FILE`      | the `sudoAllow` groups turned off (`{ "off": [...] }`) | A command whose rule is missing fails with sudo's own refusal rather than a message naming the option. |
| `X_NIX_AGENT_HOST_FILE`      | `switchCommands`, the declared units; the module puts it at `/etc/x-nix-agent/host.json` | `/etc/x-nix-agent/host.json` is read, and none there means the server's command text runs. |
| `X_NIX_SWITCH_FOLDERS`       | not set by the module              | The folder where switches keep their watchdog's files; the agent sets it to `switches` in its state folder, which only its user reaches, and its runs and watchdogs inherit it. |
