---
title: Development
sidebar:
  order: 7
---

## Setting up

```sh
nix develop                              # or nix-shell: Node 24 and the tools
npm install
npm run hash-password -- admin           # writes password.hash, which dev:server reads
npm run dev:server                       # the API on http://127.0.0.1:7720, against config.example.json
npm run dev:web                          # the page, reaching the API through Vite's proxy
```

`dev:server` runs `node --watch src/server/main.ts` with `X_NIX_CONFIG` defaulting to `config.example.json`,
`X_NIX_PASSWORD_HASH_FILE` to `password.hash` and `X_NIX_LOCAL_AGENT` to `yes`. With the local agent on, the server works
on your own machine through `sudo -n` as the built-in agent: a Switch, Reboot or Collect Garbage from the page acts on the
machine you develop on, wherever sudo lets it. Run `X_NIX_LOCAL_AGENT=no npm run dev:server` to keep it off. State goes to `./state`. The example config names hosts with no agents,
so only the server's own machine reads as connected; the server's own host is read for real, so run it on a NixOS
machine to see readings.

| Script                  | Does                                                    |
| ----------------------- | ------------------------------------------------------- |
| `npm run dev:server`    | The server, restarting on change.                       |
| `npm run dev:web`       | Vite's dev server for the page.                         |
| `npm run build`         | `tsc -b` over every target, then `vite build` into `out/web`. |
| `npm start`             | The server in production mode, serving `out/web`.       |
| `npm test`              | `vitest run`.                                           |
| `npm run coverage`      | The tests with coverage; raises the floor in `config/vitest.config.ts`, which only rises. |
| `npm run lint`          | `oxlint` with `.oxlintrc.json`: the correctness rules as errors and the suspicious ones as warnings, with the TypeScript, unicorn, React (hooks included), jsx-a11y, promise, import and vitest plugins. A few rules that only misfire here are off, each named in the file. |
| `npm run hash-password` | Adds a user to the password file.                       |

The agent runs from source with `node src/agent/main.ts` and `X_NIX_AGENT_URL`, `X_NIX_AGENT_KEY_FILE`,
`X_NIX_AGENT_HOST` and `X_NIX_AGENT_STATE_DIR` set.

## Tests

Tests are in `tests/`, one file per behaviour, run by Vitest. They never touch a real machine:

- `tests/fake_agent.ts` holds `FakeAgent`, a scripted `Agent` that answers each operation with what a test sets and
  keeps every long run until the test ends it, plus builders for probe, store, metadata and generation answers, a fixed
  `clock`, and `make_deployment()` / `make_host()` harnesses over an in-memory `Store`.
- Server tests drive an owner's `cycle()` and actions against `FakeAgent`, then check the store.
- Route tests build the app with `build_app()` from `tests/helpers/nix_app.ts` and call it with `app.inject()`, signing in through `/api/login`.
- Agent tests run operations against fake programs (`tests/reads.test.ts`, `tests/switch_operation.test.ts`,
  `tests/pull.test.ts`). A guarded switch and its watchdog take a `SwitchPace`, so the tests have them look for their
  outcome every 20 ms rather than every 2 s and 1 s. The agent's entry points (`tests/agent_main.test.ts`) and the
  server's start-up (`tests/services.test.ts`) run in-process with `process.exit` stubbed.
- View tests (`tests/web_*.test.tsx`) draw a page's view with `renderToStaticMarkup` in Node, with no DOM:
  `tests/helpers/web_render.ts` answers the loaders' fetches, stands in for X-App's `use_resource` and draws again
  until every loader has answered; `tests/helpers/web_fixtures.ts` builds the typed answers. Clicks are not simulated.

Run one file with `npm test -- tests/deployment.test.ts`, or one test with `-t "<name>"`. Always go through `npm test`
or pass `--config config/vitest.config.ts`: the config keeps the tests from reading the machine's own
`/etc/x-nix-agent/host.json`.

### NixOS VM tests

`nix/tests/` holds the NixOS VM tests the flake's `checks` run on x86_64-linux, each through `pkgs.testers.runNixOSTest`
with the two modules and no network beyond the test's machines. `common.nix` declares the machines: `server` runs
X-Nix sandboxed, with its own agent over loopback and nginx serving TLS for other hosts, and `agent` is another host
whose agent dials `wss://server/api/agent` and checks the server's signature. `keys.nix` makes their throwaway agent,
server and TLS keys at build time, so none is kept in the repository.

| Check       | What it shows                                                                                       |
| ----------- | --------------------------------------------------------------------------------------------------- |
| `vm-agent`  | The server answers `/api/health` and `/api/ready`, the fleet's routes need a sign-in, both agents dial in and show as connected, and the other host's agent outlives a restart of the server and dials in again. |
| `vm-switch` | The server evaluates a deployment's flake on its host and switches it under the watchdog, building the derivation the evaluation named: with the host's health check failing the switch is rolled back to the system it ran, and once it passes the switch is confirmed and kept. The flake, served by `git daemon` on `server` since a switch takes the evaluated system only from a remote flake fixed at a commit, names a specialisation already in the VM's store through a derivation that only links to it, so nothing is evaluated from nixpkgs. |

Run one with `nix build -L ./nix#checks.x86_64-linux.vm-agent`, or all with `nix flake check ./nix`; each needs KVM and
takes a minute or two once its machines are built. On a machine short of memory add `--cores 3 --max-jobs 1`. For a
test to poke at by hand, build its driver and run it interactively:
`nix run ./nix#checks.x86_64-linux.vm-agent.driverInteractive`.

## CI

`.github/workflows/ci.yml` runs on every push to `main` and every pull request. Its `ci` job runs `npm ci`,
`npm run lint` (first, so a lint error fails fast), `npm audit signatures`, `npm run build`, `npm run coverage` and a
check that any raised coverage floor is committed; it installs Nix because the tests parse the install media's
expressions with `nix-instantiate`. Its `nix` job runs `nix build ./nix#default ./nix#agent` with the Nix store kept
between runs by `cache-nix-action`, keyed on `nix/` and the npm locks, then the NixOS VM tests above, under the KVM
that GitHub's Linux runners have and `install-nix-action` opens to Nix's build users. `main` changes only through pull requests with passing CI. Each workflow's token can only read the repository, unless a job
needs more: Pages publishing, Dependabot auto-merge and the flake update.

## Dependabot

Dependabot opens weekly pull requests: one for the `x-tech` group (X-App, its agent package and Halon together), one grouping third-party
patch and minor updates, one for each third-party major, and one for each GitHub Actions bump. Only the `x-tech` pull
request merges on its own, and only once `.github/workflows/dependabot-auto-merge.yml` has passed `npm audit signatures`
and `.github/scripts/check-provenance.ts`. That script is taken from the base branch, not from the pull request. It
refuses the merge unless every `@x-tech-laboratories/*` package in the lock is listed in its `expected_builds` table and
its npm provenance names that package's repository (by URL and GitHub id), publish workflow, `refs/heads/main`, a push
event, a commit of main as its source and a GitHub-hosted runner, for exactly the tarball the lock holds. It also
refuses when the update moves any package outside the scope. Auto-merge then waits for the required checks, the nix
build among them. A new package of ours needs a row in `expected_builds` before it can merge on its own. Everything
else waits for a person to merge it, the agent's `src/agent` and the documentation site's `docs/` packages included
(the site's X-Libs and Halon come as their own `docs-x-tech` group, which never merges on its own).

`.github/workflows/nix-lock-update.yml` runs X-App's shared `nix-lock-update` workflow daily at 22:55 in Jamaica (03:55
UTC, or when started by hand): it updates `nix/flake.lock` through `DeterminateSystems/update-flake-lock`, opens or
updates a `nix-lock-update` pull request as the org's automation GitHub App (whose id is the `X_APPS_BOT_ID` variable
and key the `X_APPS_BOT_KEY` secret), and merges it once CI and the nix build pass, which starts `nix-cache` on `main`.
Like Dependabot's, these commits add no changelog line. Dependabot's auto-merge runs as the same app, so its merges start
`main`'s push workflows too.

`.github/workflows/pages.yml` builds this documentation site from `docs/` with the X-Libs site framework and publishes
it to GitHub Pages on every push to `main` that touches `docs/`.

## Packaging

`flake.nix` gives:

| Output                  | From                       |
| ----------------------- | -------------------------- |
| `packages.default`      | X-App's `lib.package` over `nix/app.nix`: the server and the built page. |
| `packages.agent`        | `nix/agent-package.nix`: the agent alone.          |
| `nixosModules.default`  | `nix/module.nix`: `services.x-nix`.                |
| `nixosModules.agent`    | `nix/agent-module.nix`: `services.x-nix-agent`.    |
| `devShells.default`     | X-App's `lib.shell` over `nix/app.nix`; `nix/shell.nix` gives the same for `nix-shell`. |
| `checks`                | `nix/tests`: the NixOS VM tests.                   |

`nix/app.nix` describes X-Nix to X-App's Nix lib (its name, prefix and the sources it builds from). Both packages read
`package-lock.json` directly, so there is no npm dependency hash to keep up to date, and wrap Node 24 around the
TypeScript sources, which Node runs directly. Both modules share `nix/runtime.nix` (the PATH, the users, waiting for
the network, the sudo groups file).

Both modules import `nix/sudo-rules.nix`, which lists every command X-Nix runs under `sudo -n`, and `nix/sudo-allow.nix`,
the `sudoAllow` options that drop groups of those rules. A new privileged command needs a rule there, as narrow as
works: an exact argument list where it is fixed, else a `^…$` regular expression in `nix/sudo-patterns.json`, which
`tests/sudo_rules.test.ts` checks against the command lines the code builds, so a change to one that the rule no longer
allows fails the tests.

## Code conventions

Follow the X-Tech [readable code guideline](https://x-tech-laboratories.github.io/guidelines/readable-code/) and the
style already in the code:

- `snake_case` names, written out in full: `timeout_in_seconds`, never `t` or `tmo`.
- Each file opens with one overview comment saying what it is, then sections under `// ── Name ──…` banners:
  Imports, Shapes, Settings, then the code.
- Comments are short, plain, one line, and say what the code does now.
- Anything that runs on a machine is an `Operation` performed by the agent; never build a shell string.
- Owners decide meaning; `Store` only stores.
- Every target type-checks with X-App's presets as they are, `noUncheckedIndexedAccess` included, so an index or a
  lookup may be missing. Guard it where it can be: `split_once()` and `before()` in `src/shared/text.ts` cut text at a
  separator, `group()` takes a capture group that is not optional, and `[first] = list` with a check replaces
  `list[0]`. Write `!` only where the value provably exists, with a comment saying why. Tests take a lookup they have
  just arranged with `defined()` from `tests/helpers/defined.ts`, which fails the test when it is missing, rather
  than an assertion such as `toBeNull()` that a missing value would pass.
- Reach for X-App and Halon before writing a widget, helper or server piece; a piece another app could use goes into
  X-App, or into the candidates in its `docs/TODO.md`.

## How to add…

### A deployment action

1. Add its id to `ActionId` and `action_ids` in `src/shared/action_ids.ts`, with its refusal in `action_refusal()`
   (`deployment/refusals.ts`) and its job in `operation_for()` (`deployment/jobs.ts`).
2. If it is a new job kind, add it to `JobKind` in `store.ts`.
3. The route `POST /api/deployments/:id/actions/:action` and its MCP tool take any id in `action_ids`, as the route
   table's schema for its `action` lists them; the page shows every action the view lists.
4. Test it in `tests/deployment.test.ts` against `FakeAgent`.

### A config setting

1. Add it to the settings interface in `config.ts`, with its default and its check in the matching `*_settings()`
   function.
2. Add it to `nix/module.nix` if the module needs to know about it; most settings pass through as JSON.
3. Document it in the user guide's table for that topic.

### A route

1. Add its call to the route table in `src/shared/nix_api.ts`: its verb and path, what it does, and a JSON Schema for
   each argument, written with the table's `as const` schemas so their types are kept.
2. Serve it in `src/server/app.ts` with `serve(app, "<call>", handler)`; its request comes checked and typed from those
   schemas, so the handler checks only what a schema cannot say, such as whether a deployment exists.
3. Test a request that fits and one that does not in `tests/app.test.ts`.

### A page or tab

1. Add a view under `src/web/views/`, built from X-App's layout, table, chart and dialog widgets.
2. Add it to the page table `nix_pages` in `src/web/pages.tsx`: a section is a page with an `id`, a `label` and a
   lazily loaded `view`, and shows in the sidebar; a tab of a host is one of `host_tabs` in `src/web/host_rows.ts`.
3. Read through `api.ts`; the view reloads on the change feed by itself.

### A metric

Add its name to `metric_names` in `store.ts`, record it with `store.add_sample()` from the owner's cycle, and chart it
in the view with X-App's charts. To offer it to dashboard cards, add its field to `store_history_set` or
`cache_history_set` in `src/web/dashboard_data.ts` and its name to the metrics `dashboard_sources.ts` asks for.

### Data for dashboards

A data set is a `DataSet` in `src/web/dashboard_data.ts` with a function that turns the server's answer into plain
rows, and an entry in `data_sources` in `dashboard_sources.ts` that loads it. Give a text field its values' `order`
and `colors`, and a number field its `format`. A card X-Nix draws itself goes in `ready_cards` in
`views/overview_cards.tsx`. The dashboard a new account starts with is `default_dashboard.ts`; a test checks every
card in it can be worked out.

## The documentation

This site lives in `docs/` and builds with the X-Libs site framework (`x-libs-site`), styled by Halon:

```sh
cd docs
npm install
npm run dev        # preview at the address it prints
npm run build      # into docs/dist
```

`docs/user/` is the user guide and `docs/developer/` this guide; each page's `sidebar.order` sets its place. Internal
and architectural detail belongs here, in the developer guide, never in the user guide. Screenshots live in
`docs/public/assets/screenshots/` and are referenced as `/assets/screenshots/<name>.png`.
