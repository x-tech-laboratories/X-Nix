---
title: Troubleshooting
sidebar:
  order: 15
---

Where to look first, and the problems people meet most. The server and every agent log to the journal:

```sh
journalctl -u x-nix -e            # the server
journalctl -u x-nix-agent -e      # an agent, on its host
```

A job's own output, with the commands it ran, is on its page under **Jobs**; see [Jobs and builds](/user/jobs-and-builds/).

## The server does not start

- **`no config given` or `no password-hash-file given`.** Without the module, `X_NIX_CONFIG` and
  `X_NIX_PASSWORD_HASH_FILE` are both required; see [Without the module](/user/installing/#without-the-module).
- **A config error naming a setting.** A wrong setting stops the server at start with the setting's name. Without the
  module, the config must also name `database` and `backups_folder`; see
  [The server's own keys](/user/configuration/#the-servers-own-keys).
- **`X_NIX_OIDC_ISSUER is set, so … must be too`.** Single sign-on needs all of its variables; see
  [Single sign-on](/user/users-and-access/#single-sign-on).
- **The server key file cannot be used.** `serverKeyFile` (`X_NIX_SERVER_KEY_FILE`) must be an unencrypted ed25519
  private key the `x-nix` user can read; see [step 6 of Installing](/user/installing/#6-sign-what-the-server-sends-agents).
- **The page answers "X-Nix is still starting".** The server answers before its deployments, agents and poller have
  started; this passes within seconds. If it does not, the journal says what the start is waiting on or why it failed.

## Signing in

- **The owner can only read.** The owner must set up a second factor on the Account page before they change anything;
  see [Signing in](/user/users-and-access/#signing-in).
- **"Too many tries; wait a few minutes."** The sign-in limits count by address. Behind a reverse proxy on
  another machine every visitor shares one address; run the proxy on the server's machine.
- **Single sign-on is refused.** The provider proved who you are, but the name it gives is not the owner's; name the
  owner in the password file with `npm run hash-password -- <name> <file>`.
- **A password file change does nothing.** The file is read at start; restart the server.

## A host's agent is not connected

The host's page and the Overview's **Needs attention** list say whether its agent is connected. On the host:

1. `journalctl -u x-nix-agent` shows `Connected to …` or `Disconnected from … (<code>: <reason>)`.
2. The host's id must match: the agent logs in as `host` (the hostname by default), which must be the id under the
   server's `hosts` or a deployment's `host`.
3. The key must match: the public line of the agent's `keyFile` must be that host's `agent_key`.
4. With `serverPublicKeys`, the server must sign with one of them, so the server's `serverKeyFile` must be the matching
   private key.
5. The `url` must reach the server's `/api/agent` through the proxy, which must pass WebSocket upgrades. Use `wss://`
   for any server on another machine.

## A switch or job is refused or fails

- **"This host's sudo rules leave out …; set sudoAllow.<group> = true".** The host's agent module left out the sudo
  rules that command needs; set the option it names. See [Least privilege](/user/installing/#least-privilege).
- **The policy refuses a flake or commit.** The host's `allowedFlakes` or `requireSignedCommits` stops it; see
  [What the server may switch to](/user/agents/#what-the-server-may-switch-to).
- **An automatic switch waits.** A later fleet stage waits for earlier stages to switch and soak, and a deployment
  waits while its build or switch agent is away; the deployment's page says what it waits on. See
  [Fleet runs](/user/fleet/) and [Deployments](/user/deployments/).
- **A switch was rolled back.** The host could not be confirmed after the switch, or a health command failed; the
  job's output shows which. See [Deployments: safer switches](/user/deployments/#safer-switches).
- **A command works by hand but not from X-Nix.** The agent runs as `x-nix-agent`, with only the PATH the module gives
  it; add programs with the module's `path`.

## The page is out of date

The page refreshes itself whenever the server's data changes. A host's readings are taken every `interval` of the
host, and a flake is read on its own schedule, on a push to the [webhook](/user/integrations/#push-webhook), or when
you press its action. If nothing changes, check the poller's last runs under `/api/metrics` or in the journal.

## Still stuck

`/api/health` answers the server's name and version without a sign-in, and `/api/ready` whether it is ready. Open an
issue on [GitHub](https://github.com/x-tech-laboratories/X-Nix/issues) with the journal lines and the X-Nix version of
the server and the agent.
