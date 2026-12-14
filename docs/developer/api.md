---
title: HTTP API
sidebar:
  order: 6
---

X-Nix runs on X-App's base app. Its own routes live in `src/server/app.ts`, registered by `src/server/routes.ts`; the
sign-in, account, user, settings and backup routes, the change feed at `/api/events`, MCP at `/api/mcp` and
`/api/openapi.json` are the base app's. X-Nix's routes are also its route table `nix` (`src/shared/nix_api.ts`): the
page, MCP and OpenAPI reach each as a call, such as `POST /api/nix/get_deployment` running `GET /api/deployments/:id`
as the caller. X-Nix's own routes answer JSON; errors answer `{ error }` with a 4xx or 5xx status.

## Checked at the edge

Each route in the table is served with `serve(app, "<call>", handler)` (`src/server/route_schema.ts`), which registers
it at the table's verb and path with JSON Schemas built from the same arguments MCP and OpenAPI offer: the path's
`:name` parts, and the rest in the query of a `GET` or the body of a `POST`, as X-App's `route_openapi_document`
places them. Fastify checks every request against them before the handler runs, turning a number in a path or query
into a number, and answers a request that does not fit with 400 and what is wrong, such as
`{ "error": "The body's generation must be integer" }`; a `POST` with no body is checked as an empty one, and a name the
table does not list is let through unread. The handler's request is typed from the schemas
(`src/shared/route_types.ts`), so a route reads `request.body.generation` as the number its schema promises, and a
change to an argument's schema changes what MCP offers, what OpenAPI says, what the server lets through and what the
handler sees at once. The routes outside the table (installing, downloads) check their own arguments.

## Who may call what

`auth.ts` decides, for every route under `/api`:

| Request                                              | Needs                                            |
| ---------------------------------------------------- | ------------------------------------------------ |
| `GET /api/health`, `GET /api/ready`, the agent socket `/api/agent`, `POST /api/webhook` | Nothing (the agent proves its key; the webhook its signature). |
| `GET` of a download, the routes `/api/builds/:id/products/:index` and `/api/provisioning/media/:id/download` | An `admin`. |
| Any other `GET`                                      | A session or a token: any signed-in user.         |
| `/api/mcp`                                           | Any signed-in user; each tool then runs its route as that user. |
| Any other method                                     | An `admin` session or a non-read-only admin token. |
| Account and user routes                              | A session; X-App refuses tokens there.            |

`auth.ts` decides by the pattern of the route that matched, as X-App hands it over, so no spelling of a path can reach a
download as an open read; a request no route matched needs an admin unless it is a `GET` of a path holding no escape and
shaped like no download.

Paths must be spelled canonically: a path with an escape of a character that needs none, lower-case hex, an encoded
slash or backslash, an empty or dot segment, a `;`, or a target that does not start with `/` is refused with 400 before
any of this. X-App's base server refuses these for every app (`server/canonical_paths`, which X-Nix wrote).

A token is sent as `Authorization: Bearer xn_…`. A read-only token can only make `GET` requests.

## Routes

### Server

| Method & path              | Does                                                       |
| -------------------------- | ---------------------------------------------------------- |
| `GET /api/health`          | `{ name, version, server_name, started_epoch }`.           |
| `GET /api/ready`           | `{ ready, problems, last_tick_epoch }`, 503 unless the services started, the store answers and the poller began a cycle within 3 × its shortest interval + 5 min (`metrics.ts`). |
| `GET /api/metrics`         | Prometheus text format (`metrics.ts`, rendered by X-App's `server/prometheus`): drift, cache coverage, agents, jobs, rollbacks, fleet runs, last polls. Any signed-in user or token, read-only included. |
| `GET /api/me`              | Who the caller is signed in as, and their role (the base app's route, also in the table as `get_me`). |
| `GET /api/agents`          | Each host with a key and its agent's status when connected, `signed_messages` included. |
| `GET /api/events`          | Server-sent events: one `change` whenever the store is written or an agent connects or drops, at most once a second. |

### Hosts

| Method & path                             | Does                                                     |
| ----------------------------------------- | -------------------------------------------------------- |
| `GET /api/hosts`                          | Every host's view: status, store, boot, agent, deployment. |
| `GET /api/hosts/:name`                    | One host.                                                |
| `POST /api/hosts/:name/refresh`           | Runs the host's cycle now.                               |
| `POST /api/hosts/:name/actions/:action`   | `collect`, `reboot` or `wake` (a magic packet to a host with `wake_on_lan`). |
| `POST /api/hosts/:name/next-boot`         | `{ entry, reboot? }`: sets the one-shot next boot.       |
| `GET /api/hosts/:name/events`             | The host's events.                                       |
| `GET /api/hosts/:name/runs`               | The agent's long runs, each with the job following it.  |
| `POST /api/hosts/:name/runs/:run_id/:action` | `stop` ends a run (as its job's stop when one follows it); `forget` removes an ended one. |

### Flakes

| Method & path                     | Does                                     |
| --------------------------------- | ---------------------------------------- |
| `GET /api/flakes`                 | Every flake with its reading, users and last update. |
| `GET /api/flakes/:id`             | One flake.                               |
| `POST /api/flakes/:id/refresh`    | Reads the flake now.                     |
| `POST /api/flakes/:id/update`     | Starts Update.                           |
| `GET /api/flakes/:id/events`      | The flake's events.                      |
| `GET /api/flakes/:id/revisions`   | `?limit=` (50, at most 500): the flake's revisions, newest on the branch first and then those not placed, each with `job_count` and its deployments' evaluations per state (`evaluations_succeeded`, `evaluations_failed`, `evaluations_running`). |

### Deployments

| Method & path                                  | Does                                                            |
| ---------------------------------------------- | --------------------------------------------------------------- |
| `GET /api/deployments`                         | Every deployment's view: settings, reading, evaluation, running job, actions with refusals. |
| `GET /api/deployments/:id`                     | One deployment.                                                 |
| `POST /api/deployments/:id/refresh`            | Runs the cycle now with a forced evaluation.                    |
| `POST /api/deployments/:id/actions/:action`    | `build`, `switch`, `boot`, `test`, `dry-activate` or `reboot`.  |
| `POST /api/deployments/:id/pin`                | `{ pin }` to pin, `{ pin: null }` to follow the head, `{ reset: true }` for the settings' pin. |
| `POST /api/deployments/:id/switch-attempts/clear` | Admin. Forgets the automatic switch's attempts at the target's system, lifting its lock. |
| `POST /api/deployments/:id/diff`               | `{ force? }`: compares the running and target closures.         |
| `GET /api/deployments/:id/generations`         | The system profile's generations.                               |
| `GET /api/deployments/:id/generations/sizes`   | Each generation's closure size.                                 |
| `POST /api/deployments/:id/rollback`           | `{ generation, reason }`.                                       |
| `GET /api/deployments/:id/closure`             | `?which=current|target` or `?generation=n`: the closure graph.  |
| `GET /api/deployments/:id/events`              | The deployment's events.                                        |
| `GET /api/deployments/:id/target`              | What its target revision has come to (`DeploymentTarget`): the revision, its evaluation, the hosts it builds on, every host's build of the system (`system_builds`), each serving cache's entry for it (`cache_entries`), and what is absent now (`build`, `push` or `none`) with why it waits; `host` says where the host stands against the target (`target`, `behind`, `ahead` or `unknown`, with the revision it is at) and its switch absence (`none`, `held` with why, `due`, or `switching` with its job). |
| `GET /api/deployments/:id/deployments`         | `?limit=` (20, at most 200): the switches of its host (`HostDeploymentView`), the latest first, each with its revision's commit and position, the system, kind, what started it, its state (`waiting`, `switching`, `activated`, `confirmed`, `rolled_back`, `failed`), its job and why. |
| `GET /api/deployments/:id/evaluations`         | `?limit=`: its evaluations per revision (`DeploymentEvaluations`), the latest started first, with its target revision, the operation hash it evaluates with and whether it is due by absence (`revision`) or every `eval_interval` (`interval`). |
| `GET /api/drift`                               | Each deployment's drift: `state`, running and target system, since when. |

### Fleet

| Method & path                     | Does                                                         |
| --------------------------------- | ------------------------------------------------------------ |
| `GET /api/fleet`                  | Settings, tags and recent runs.                              |
| `GET /api/fleet/select`           | `?selector=`: the deployment ids a selector picks.           |
| `POST /api/fleet/runs`            | `{ action, selector or ids, staged?, stages?, parallel?, soak?, approve? }`: starts a run; a staged run soaks each finished stage for `soak` (a duration or seconds) and, with `approve`, waits for approval before the next. |
| `POST /api/history/clear`         | An admin deletes the whole history, keeping running jobs and the jobs still named; answers how many jobs, builds, events, fleet runs and samples went. |
| `POST /api/fleet/freeze`          | `{ frozen, reason? }`: an admin freezes or thaws every automatic switch, scheduled build and flake update; `GET /api/fleet` answers it as `freeze`. |
| `GET /api/github/app`             | X-Nix's GitHub App: whether one is connected and from where (`environment` or `page`), its installations, and whether its token read nixpkgs (`public_read`). |
| `POST /api/github/app/manifest`   | `{ origin, organization? }`: an admin starts making the App; answers the GitHub `action` the page posts the `manifest` to. |
| `GET /api/github/app/created`     | Open: GitHub's way back with `code` and `state`; keeps the App and redirects to its installation page. |
| `POST /api/github/app/disconnect` | An admin forgets the App made on the page.                                  |
| `GET /api/fleet/runs/:id`         | One run.                                                     |
| `POST /api/fleet/runs/:id/stop`   | Stops a run after its running hosts; `{jobs: true}` stops their jobs too. |
| `POST /api/fleet/runs/:id/approve` | Lets a staged run waiting for approval start its next stage. |

### Caches

| Method & path                                  | Does                                       |
| ---------------------------------------------- | ------------------------------------------ |
| `GET /api/caches`                              | Every cache with its reading and server reading. |
| `GET /api/caches/:id`                          | One cache.                                 |
| `POST /api/caches/:id/refresh`                 | Checks now.                                |
| `POST /api/caches/:id/build-all`               | Starts Build all.                          |
| `POST /api/caches/:id/targets/:name/:action`   | `build` or `push` one target.              |
| `GET /api/caches/:id/entries`                  | `?limit=` (200, at most 1000): the cache's entries per store path (`CacheEntryView`), the latest checked first, each with its target's name and the revisions whose evaluations name it. |
| `GET /api/caches/:id/events`                   | The cache's events.                        |
| `GET /api/coverage`                            | Each cache's targets with `state` (pushed, partly_pushed, not_built, eval_failed, unchecked) and counts. |

### Provisioning

Registered only when the server has a provisioner.

| Method & path                                    | Does                                          |
| ------------------------------------------------ | --------------------------------------------- |
| `GET /api/provisioning`                          | Settings, installs, made keys, media, the server's public key. |
| `POST /api/provisioning/install`                 | Starts an install (page only; not an MCP tool). |
| `POST /api/provisioning/media`                   | `{ deployment or flake + configuration, format }`. |
| `GET /api/provisioning/media/:id/download`       | `?path=`: a file from inside the built medium. |
| `POST /api/provisioning/media/:id/remove`        | Removes a medium's root.                      |
| `POST /api/provisioning/agents/:host/forget`     | Forgets a key X-Nix made.                     |

### Jobs, samples and builds

| Method & path                            | Does                                                                     |
| ---------------------------------------- | ------------------------------------------------------------------------ |
| `GET /api/jobs`                          | `?deployment=&kind=&evaluations=1&revision=&parents=1&since=&limit=`: jobs without output; `revision`, an id from the flake's revisions, gives only its jobs, evaluations and checks among them; `parents=1` adds each listed job's chain of parents, marked `context`. |
| `GET /api/jobs/:id`                      | One job with its output; `?from=&cuts=` only what follows (see below).   |
| `POST /api/jobs/:id/stop`                | Ends a running job's run on its agent; the job fails as stopped. A Build all, or an update building its candidate, stops its running children and starts no more. |
| `POST /api/jobs/:id/force-start`         | Starts a held Build or a switch waiting to build now, freezing the host's other evaluations and builds until it ends. |
| `GET /api/samples`                       | `?owner=&metrics=a,b&since=`: chart readings, averaged (see below).      |
| `GET /api/builds`                        | `?owner=&target=&limit=`: build history and the targets that have one.   |
| `GET /api/builds/:id/products/:index`    | Downloads a product file in pieces through the agent that built it.      |

### From X-App's base app

| Prefix           | Routes                                                                                       |
| ---------------- | -------------------------------------------------------------------------------------------- |
| `/api/login`, `/api/logout`, `/api/me`, `/api/auth/info` | Signing in and out, who is signed in, and whether single sign-on is offered. |
| `/api/auth/oidc/start`, `/api/auth/oidc/callback` | Single sign-on through an OpenID Connect provider, when `X_NIX_OIDC_ISSUER` is set. |
| `/api/account/…` | Password, second factor, sessions and tokens of the signed-in user.                           |
| `/api/account/prefs/dashboards` | `GET` and `PUT { value }`: the signed-in user's dashboards of every page, kept by the base app. |
| `/api/users/…`   | Adding, changing and removing users (admins).                                                 |
| `/api/backups/…` | Listing, making, restoring and deleting backups, and the schedule.                            |
| `/api/agent`     | The agents' WebSocket.                                                                        |
| `/api/mcp`       | MCP over streamable HTTP.                                                                     |
| `/api/nix/…`     | Each call of the route table `nix`, such as `POST /api/nix/get_deployment`, run as the caller. |
| `/api/openapi.json` | An OpenAPI 3.1 document of the route table's calls.                                        |

### A job's output, read on

`GET /api/jobs/:id` answers the job with `output_length` (its whole output's length in JavaScript characters),
`output_cuts` (how many times its middle was cut), `output_from` (where the `output` given starts), `parent_job_id` and
`children` (the jobs it started: id, owner, kind, state, trigger, start, end, `target` and `for`), `target` and
`for` (what the job is for: its owner's kind and display name, and the deployment its target is the configuration of,
or for a flake's Build of an update's candidate the deployment it builds;
`GET /api/jobs` answers `for` on every job too), `revision_id` and `revision` (the
flake revision it works on, as the flake's revisions list it, or null), and `superseded_by` (the newer revision whose
arrival stopped it, or null). Without a query
it gives the whole output from 0. With `?from=<length>&cuts=<count>`, the length and count a client last had, it gives
only what follows; when the middle was cut since, or `from` is past the end, it gives the whole again from 0. The job
page (`job_loader` in `src/web/views/jobs.tsx`) appends what follows to what it has.

### Samples, averaged

`GET /api/samples` averages each owner's metric over spans of 5 minutes to a day, the shortest that keeps the period
to about 500 points (`sample_bucket_seconds`), each at its span's start; spans of an hour or more come from the hourly
totals in `sample_hours`. `collection_freed_bytes`, read once per collection, is always given as taken. One answer
holds at most `max_samples_answered` (100,000) samples, the newest kept.

## The change feed

The page opens `/api/events` once signed in. The server announces a change after any `Store` write that changed
something besides when a reading was taken (`checked_epoch`), and when an agent
connects or drops, at most once a second, since a running build writes many times a second. The page then reloads what
the current view shows. There is no payload to apply: views always read from the routes above.

## MCP and OpenAPI

The route table `nix` in `src/shared/nix_api.ts` names each route as a call with a description and parameter schemas.
X-App's base app turns it into MCP tools at `/api/mcp` (every call its own tool, `mcp_listing: "all"` in `src/app.ts`),
the calls at `/api/nix/<call>` and the OpenAPI document at `/api/openapi.json`. A call runs its route as the caller, with
their own sign-in, so authorisation is exactly the route's. Tools are named by what they do: `list_hosts`,
`get_deployment`, `run_deployment_action`, `start_fleet_run`, `approve_fleet_run`, `roll_back_deployment`,
`build_media`, and so on; `tests/mcp.test.ts` checks the list.

Left out on purpose: `POST /api/provisioning/install` (it wipes disks), file downloads, and the account and user
routes, which X-App keeps from tokens; the backups are the base app's own tools.

To add a route: add its call to `nix_api` with its route, description and parameters, unless it is one of the kinds
left out above, serve it with `serve(app, "<call>", handler)` in `app.ts`, decide in `auth.ts` who may call it if the
default does not fit, and cover it in `tests/mcp.test.ts` and `tests/routes.test.ts`.
