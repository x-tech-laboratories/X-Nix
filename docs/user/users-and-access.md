---
title: Users and access
sidebar:
  order: 12
---

## Users and roles

X-Nix has three roles:

| Role       | Can                                                                                  |
| ---------- | ------------------------------------------------------------------------------------ |
| `viewer`   | Read everything, change nothing, download nothing.                                   |
| `operator` | Also run the day-to-day actions: read again now, update flakes, evaluate, build, Build all, push, switch, roll back, compare, reboot, wake, collect garbage, pick the next boot, start, stop and approve fleet runs, and stop or force start jobs. |
| `admin`    | Also pin a deployment, freeze and thaw the fleet, provision hosts and build install media, forget an agent's key, download build products and install media, and manage users, tokens and backups. |

An operator or admin switches hosts as root through their agents, so such an account or token reaches every host's
root. An operator cannot change what X-Nix is told to do, such as a pin, or who may use it. Roles apply to the whole
fleet: a role kept to some hosts or tags is not offered. A host
can limit what any admin can switch it to with its agent's
[`allowedFlakes` and `requireSignedCommits`](/user/agents/#what-the-server-may-switch-to), such as to the fleet's own
repository and commits signed by its maintainers; pinning a deployment to an unsigned commit is then refused on the host.

**Admins from the password file.** Each line of the file `passwordHashFile` (`X_NIX_PASSWORD_HASH_FILE`) names is a user:
`name:scrypt$...`. `npm run hash-password -- <name> [file]` adds the user or changes their password, asking at a
terminal or reading stdin. Removing a user is deleting their line. A line holding only a hash signs in as `admin`. The
file is read at start, so a change takes a restart, and only the file changes these users' passwords.

**Users from Settings.** An admin adds more users under **Settings → Users**, as a viewer, an operator or an admin, and sees every
user's tokens under **Settings → Tokens**.

## Signing in

Unless **Keep me signed in** is ticked, a session ends when the browser closes or after `signIn.sessionLifetime` (12
hours); ticked, it lasts `signIn.rememberedLifetime` (30 days) unless signed out from the Account page first. Sessions
are kept in X-Nix's database, so a restart keeps everyone signed in.

The Account page also turns on a second factor (an authenticator app) and makes tokens for scripts. Operators and admins
can switch and reboot every machine, so they must set up a second factor: until they do, they can only read, and the
Account page says so. `signIn.adminSecondFactor = false` (`X_NIX_ADMIN_SECOND_FACTOR=no`) lets them act without one.

Wrong tries are limited, and past a limit the sign-in form says "Too many tries; wait a few minutes.": five tries of one
name from one address in five minutes, twenty failing tries from one address in five minutes whatever names they give,
and five wrong second-factor codes or current passwords for one user in five minutes. A right password does not count
against its address. Only a few passwords are checked at once, and a flood of sign-ins past that is told "The server is
busy checking passwords; try again in a moment." rather than slowing the server. Addresses are read as [Installing](/user/installing/#3-run-the-server) describes.

## Tokens

A token from the Account page lets a script or an AI client call X-Nix as you, sent as `Authorization: Bearer <token>`.
A token can be read-only. A token never reaches the account and user pages, and never does more than its owner may.
A token lasts at most `signIn.tokenLifetime` (90 days), or fewer days when made so, and stops working once it ends; an
admin without a second factor cannot make one.

A token another app uses, such as X-Monitor's, can instead be declared in the config's `tokens` list (the NixOS
module's `tokens` option): each entry has a `name`, the `read` scope, which reads like a viewer and acts on nothing, and
its secret as `token_file` or `token_hash` (`sha256:<hex>`). Removing it from the config ends it.

## MCP

`/api/mcp` offers X-Nix to AI clients as MCP tools: listing and reading hosts, flakes, deployments, caches, fleet runs,
jobs, samples, builds and backups, and the same actions the page has. Each tool runs as the caller, so a viewer's
token reads and only an admin's acts, and a read-only token runs only the tools that read.

Left to the page: installing onto a machine (it wipes disks), file downloads, and the account and user pages.

Settings shows the address to give a client:

```sh
claude mcp add --transport http x-nix https://x-nix.example/api/mcp --header "Authorization: Bearer <token>"
```

## What needs no sign-in

Only `/api/health`, which answers the server's name and version; the agents' address `/api/agent`, where each agent
proves its key instead; and the push webhook `/api/webhook`, which checks the forge's signature.
