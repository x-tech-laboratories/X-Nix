---
title: Configuration reference
sidebar:
  order: 14
---

X-Nix reads one JSON config file, which the NixOS module writes from `services.x-nix`. Each topic's page holds the full
table of its settings; this page shows the file's shape and where each part is described.

## The file

```json
{
  "hosts":         [{ "id": "workstation", "agent_key": "ssh-ed25519 AAAA..." }],
  "flakes":        [{ "id": "fleet", "url": "github:example/nixos-config", "update_at": "02:00" }],
  "deployments":   [{ "id": "workstation", "host": "workstation", "flake": "fleet", "tags": ["desktop"] }],
  "caches":        [{ "id": "builder", "host": "builder", "flake": "fleet", "configurations": ["workstation"],
                      "cache_url": "https://cache.example.org/fleet" }],
  "fleet":         { "parallel": 4, "stages": ["@canary"] },
  "provisioning":  { "ssh_key": "/var/lib/x-nix/install_key" },
  "notifications": [{ "type": "ntfy", "topic": "x-nix" }]
}
```

`config.example.json` in the repository is a complete, working example. In the NixOS module, the lists become attribute
sets keyed by id:

```nix
services.x-nix.deployments.workstation = { host = "workstation"; flake = "fleet"; tags = [ "desktop" ]; };
```

| Key             | Holds                                  | Settings                                                         |
| --------------- | -------------------------------------- | ---------------------------------------------------------------- |
| `hosts`         | Machines, by their agent's name        | [Hosts](/user/hosts/#settings), with [`gc`](/user/hosts/#the-nix-store) and [`wake_on_lan`](/user/hosts/#wake-on-lan) |
| `flakes`        | Flakes X-Nix reads and updates         | [Flakes](/user/flakes/#settings)                                 |
| `deployments`   | NixOS configurations on hosts          | [Deployments](/user/deployments/#settings)                       |
| `caches`        | Build machines and their Attic caches  | [Caches](/user/caches/#settings)                                 |
| `fleet`         | Fleet run defaults                     | [Fleet runs](/user/fleet/#settings)                              |
| `provisioning`  | Installs and install media             | [Provisioning](/user/provisioning/#settings)                     |
| `notifications` | Where notifications go                 | [Notifications](/user/integrations/#notifications)               |

The server's own settings come from its environment or the module's options; see
[Installing](/user/installing/#module-options).

## The server's own keys

X-Nix runs on X-App's base server, which reads a few keys of the same file itself. The NixOS module writes them; without
the module, `database` and `backups_folder` are required.

| Key                  | Default            | Meaning                                                                       |
| -------------------- | ------------------ | ----------------------------------------------------------------------------- |
| `database`           | required           | The SQLite database. Its folder also holds `accounts.db` (the owner's sessions and tokens) and the built-in agent's state. |
| `backups_folder`     | required           | Where backups of the database go.                                             |
| `session_seconds`    | until the browser closes | How long a sign-in without Keep me signed in lasts at most. The module's `signIn.sessionLifetime`. |
| `remembered_seconds` | 400 days           | How long a sign-in with Keep me signed in lasts. The module's `signIn.rememberedLifetime`. |
| `token_days`         | no limit           | The longest a token lasts, in days. The module's `signIn.tokenLifetime`.      |
| `second_factor_required` | `false`        | The owner must set up a second factor before they change anything. The module's `signIn.adminSecondFactor`. An older config's `second_factor_from` still turns it on. |
| `admin_name`         | `admin`            | The owner's name, for single sign-on and the proxy, when the password file holds only a hash. |
| `proxy_user_header`  | none               | Sign the owner in when a reverse proxy names them in this header, such as `Remote-User`; only from `trusted_proxies`. |
| `trusted_proxies`    | `127.0.0.1`, `::1` | The proxies whose `proxy_user_header` is believed.                            |
| `tokens`             | none               | Read-only tokens declared for other apps; see [Tokens](/user/users-and-access/#tokens). |

```json
{
  "database": "/var/lib/x-nix/x-nix.sqlite",
  "backups_folder": "/var/lib/x-nix/backups",
  "session_seconds": 43200,
  "remembered_seconds": 2592000,
  "token_days": 90,
  "second_factor_required": true
}
```

## Values

- **Ids** are letters, digits, `-` and `_`. Deployments, flakes and caches share one set of ids; hosts have their own.
- **Durations** are a number and a unit, such as `30s`, `5m`, `1h`, `2d` or `2w`.
- **Times of day** are local 24-hour times, such as `02:00`.
- **Statuses**, for settings such as `drift_status`, are `online`, `info`, `unavailable`, `warning` or `failed`.
- **Commands** written into the config, such as `health_commands`, run with `/bin/sh -c` on the host exactly as written.
- **Secrets** are always paths to files, such as `push_ssh_key`, `token_file` and `access_tokens_file`, so they never
  sit in the config itself.

## When the config changes

The config is read when the server starts. The NixOS module restarts the server when the config changes, and a restart
leaves running jobs running.

A wrong setting stops the server at start with a message naming the setting.

The server also reads its config file again on `SIGHUP`, which `systemctl reload x-nix` sends, so a config file edited
in place takes effect without a restart. A reload changes at once every setting of the hosts, flakes, deployments and
caches already in the config, and the `fleet` settings; each part uses its new settings from its next cycle, which the
reload starts soon. The log names what it applied, such as `deployment 'web': auto_switch`. These wait for a restart,
and the log names each one, every time the config is read again, until the server restarts:

- a host, flake, deployment or cache added or removed,
- a deployment's `host`,
- `provisioning` and `notifications`,
- the base app's own keys, such as `database`, `backups_folder` and the sign-in lifetimes.

A config that cannot be read, or holds a wrong setting, leaves the running config as it was, and the log says why. The
NixOS module writes the config into the Nix store, so a rebuild that changes it still restarts the server.
