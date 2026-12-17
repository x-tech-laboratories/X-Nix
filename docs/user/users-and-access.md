---
title: Owner and access
sidebar:
  order: 12
---

## One owner

An install of X-Nix has one owner, who signs in with one password and may do everything: read, run the day-to-day
actions, pin deployments, freeze the fleet, provision hosts, download build products and install media, and change
tokens, settings and backups. There are no other users and no roles. The owner switches hosts as root through their
agents, so their password, and every token that is not read-only, reaches every host's root. A host can limit what
the server can switch it to with its agent's
[`allowedFlakes` and `requireSignedCommits`](/user/agents/#what-the-server-may-switch-to), such as to the fleet's own
repository and commits signed by its maintainers; pinning a deployment to an unsigned commit is then refused on the host.

**The password file.** `passwordHashFile` (`X_NIX_PASSWORD_HASH_FILE`) holds the owner's password hash.
`npm run hash-password -- [file]` writes it, asking at a terminal or reading stdin; `npm run hash-password -- <name>
<file>` also names the owner as single sign-on or a trusted proxy names them. A file of several lines, from before an
install had one owner, signs in with the first. The file is read at start, so a change takes a restart.

To let someone else watch the fleet without acting on it, give them a read-only [token](#tokens).

## Signing in

Unless **Keep me signed in** is ticked, a session ends when the browser closes or after `signIn.sessionLifetime` (12
hours); ticked, it lasts `signIn.rememberedLifetime` (30 days) unless signed out from the Account page first. Sessions
are kept in X-Nix's database, so a restart keeps everyone signed in.

The Account page also turns on a second factor (an authenticator app) and makes tokens for scripts. The owner can
switch and reboot every machine, so they must set up a second factor: until they do, they can only read, and the
Account page says so. `signIn.adminSecondFactor = false` (the config's `second_factor_required` left out) lets them act
without one.

Wrong tries are limited, and past a limit the sign-in form says "Too many tries; wait a few minutes.": five tries from
one address in five minutes, and five wrong second-factor codes or current passwords in five minutes. A right password does not count
against its address. Only a few passwords are checked at once, and a flood of sign-ins past that is told "The server is
busy checking passwords; try again in a moment." rather than slowing the server. Addresses are read as [Installing](/user/installing/#3-run-the-server) describes.

## Single sign-on

X-Nix can also sign people in through an OpenID Connect provider, such as Authelia, Authentik, Keycloak or Kanidm. The
sign-in form then shows a button for it. The provider only proves who someone is: they sign in as the owner when the
name it gives, lower-cased, is the owner's name in the password file (a line holding only a hash names them `admin`,
or the config's `admin_name`), and any other name is refused. A second factor set up in X-Nix is not asked for on this way
in; the provider's own applies.

Register X-Nix with the provider as a confidential client using the authorization code flow, with the redirect URL
`https://<x-nix>/api/auth/oidc/callback`, then set in the server's environment:

| Variable                         | Default              | Meaning                                                      |
| -------------------------------- | -------------------- | ------------------------------------------------------------ |
| `X_NIX_OIDC_ISSUER`              | none                 | The provider's issuer URL; single sign-on is off without it. |
| `X_NIX_OIDC_CLIENT_ID`           | required with issuer | The client id the provider gave.                             |
| `X_NIX_OIDC_CLIENT_SECRET_FILE`  | required with issuer | A file holding the client secret.                            |
| `X_NIX_OIDC_REDIRECT_URL`        | required with issuer | The redirect URL registered with the provider, as above.     |
| `X_NIX_OIDC_LABEL`               | `single sign-on`     | What the sign-in button calls the provider.                  |
| `X_NIX_OIDC_USERNAME_CLAIM`      | `preferred_username` | The ID token claim that names the X-Nix user.                |

The module has no options for these; set them on the service:

```nix
systemd.services.x-nix.environment = {
  X_NIX_OIDC_ISSUER = "https://auth.example.org";
  X_NIX_OIDC_CLIENT_ID = "x-nix";
  X_NIX_OIDC_CLIENT_SECRET_FILE = config.sops.secrets.x_nix_oidc_secret.path;
  X_NIX_OIDC_REDIRECT_URL = "https://nix.example.org/api/auth/oidc/callback";
};
```

The secret file must be readable by the `x-nix` user. A missing variable stops
the server at start, naming it.

## Tokens

A token from the Account page lets a script or an AI client call X-Nix as you, sent as `Authorization: Bearer <token>`.
A token can be read-only: it reads everything but downloads, and changes nothing. A token never reaches the account
page.
A token lasts at most `signIn.tokenLifetime` (90 days), or fewer days when made so, and stops working once it ends; the
owner cannot make one until they set up a second factor.

A token another app uses, such as X-Monitor's, can instead be declared in the config's `tokens` list (the NixOS
module's `tokens` option): each entry has a `name`, the `read` scope, which signs in read-only: it reads, downloads nothing and acts on nothing, and
its secret as `token_file` or `token_hash` (`sha256:<hex>`). Removing it from the config ends it.

## MCP

`/api/mcp` offers X-Nix to AI clients as MCP tools: listing and reading hosts, flakes, deployments, caches, fleet runs,
jobs, samples, builds and backups, and the same actions the page has. Each tool runs as the caller, so a read-only
token runs only the tools that read, and the owner's other tokens run them all.

Left to the page: installing onto a machine (it wipes disks), file downloads, and the account page.

Settings shows the address to give a client:

```sh
claude mcp add --transport http x-nix https://x-nix.example/api/mcp --header "Authorization: Bearer <token>"
```

## What needs no sign-in

Only `/api/health`, which answers the server's name and version; `/api/ready`, whether the server has started; the
sign-in routes, single sign-on's `/api/auth/oidc/start` and `/api/auth/oidc/callback` among them; the agents' address `/api/agent`, where each agent
proves its key instead; and the push webhook `/api/webhook`, which checks the forge's signature.
