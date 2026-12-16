---
title: Changelog
sidebar:
  order: 4
---

Every change to X-Nix, one line per commit, newest first. Work still to do is in the [roadmap](/roadmap/).
Each commit adds its own line under **Unreleased**, beneath the day it was made; a release renames that heading to its
version.

## Unreleased

### 2026-12-16

- feat(web): add unified Revision Rollout tracker on Overview and Flake revision rows

### 2026-12-15

- perf(deployments): pre-fetch cached closures onto waiting target hosts while held by soak, maintenance windows or auto_switch_after
- perf(builds): push built store paths inline at the end of a Build operation when push_command is configured
- perf(builds): add per-host max_concurrent_builds setting to allow parallel system builds on capable builders
- perf(builds): reuse evaluated .drvPath for path: flakes and cache checks, and skip --refresh on commit-pinned cache builds
- perf(server): handle merged pull_request webhooks and advance fleet runs on job-end events
- docs(roadmap): move planned work to GitHub Issues as the single source of truth
- fix(store): bind LIMIT parameter instead of interpolating into cached SQL statements
- test: update local-update and policy test fixtures and raise statement coverage threshold to 92%
- security: prevent Nix store secret leaks in watch-store.nix and module.nix, escape TOML config values, and drop journal/agent-tool exposure when localAgent is off
- security: tighten sudo rules and patterns, refuse silent systemd-run wildcard fallback, warn on unpinned agent uid/gid, and harden watchdog and environment_text
- security: close agent allowedFlakes and requireSignedCommits policy bypasses and build media/cache_build_all Nix expressions on the agent
- security: validate store paths and cap piece chunk length on the agent, and validate install agent_key_path
- security: reject duplicate query parameters in flake allowlist checks and honor last-wins host/ref parsing
- fix: a waiting job's page says what it waits for, linking the job building there

### 2026-12-14

- fix(flakes): keep a watched input's move pending until an update carrying it lands, its push succeeding or its pull request merging, carry every pending move with each update that starts, and try a failed, held or closed one again after interval, doubling to a day, instead of counting it handled once an update started with it
- refactor(github): the GitHub App client and its Settings section come from X-App 0.170's server/github_app and web/react/github_app_settings, X-Nix keeping its routes, environment names, job tokens and commit comparison
- test(agent): give each test file its own temporary folder and switches' folder, so a switch's gate no longer sweeps the shared /tmp, which took up to seconds per sweep under the full suite and ran the switch tests past their time, leave nothing in /tmp, and have Nix parse the media expressions side by side
- feat(flakes): land an update once it evaluates by default, and with check_update build leave its commit as a candidate built by one Build per deployment as children of the update, on each deployment's build host and in parallel across hosts, landing it through its pull request or a Land job only once every Build passed
- fix(agent): accept GitHub App installation tokens in the stateless format GitHub issues since 2026, ghs_ with an app id and a JWT of about 520 characters, which the agent refused as no token at all, failing every update that reached GitHub through the App
- refactor(revisions): call an automatic switch that stopped after three attempts locked rather than latched, on the page, in the API and in the docs
- feat(jobs): show evaluations and checks on every job list, and on the Jobs page nest each job under the job that started it, loading that job too when the list would leave it out and dimming it
- feat(revisions): count a host ahead of its target as in sync, retry a failed or undone automatic switch up to three times with back-off before locking it until a new target, a person's switch or Clear, and have a fleet run retry a host a newer revision superseded at that revision before its stage finishes
- feat(jobs): show each job's ID in its own column on the Jobs list, apart from its kind
- feat(agent): run a switch's pre-switch checks again once its fetch or build is done, right before it begins to change the host, refusing the switch when one fails after the build and keeping it stoppable through that second pass, and build a checked nixos-rebuild switch first so its checks have a build to follow
- feat(fleet): wake an automatic switch held by an earlier fleet stage exactly when it can go, at the moment the earlier stage's soak runs out and as soon as an earlier stage's switch reaches the revision or its failed switch is set or cleared, instead of at the deployment's next probe
- feat(revisions): drive every link from flake revision to host by events, keeping each owner's timer only as the slow resync of what nothing announces, waking an owner when a hold on it runs out, and superseding an automatic or fleet switch while it still builds on its host, through a gate its agent takes before it changes the host
- feat(revisions): supersede by revision with one rule set, stopping a stale evaluation at once, a build or push only once none of its systems is still a target after the new revision's evaluations, and a waiting automatic or fleet switch only when its system changed, keeping max_supersede_delay's chain in the store
- feat(revisions): deploy per revision, switching a host automatically once it is at an older revision than its target and that revision's system is available, never switching a host back, keeping every switch as a host deployment, and holding or replacing a host running a system no revision names as X_NIX_UNKNOWN_SYSTEM says
- feat(revisions): build and cache per store path, keeping every host's build of each system and every cache's entry for it, building each deployment's newly evaluated system at once where it is absent and pushing it to every cache serving it, and superseding a cache's build only once none of its systems is still a target
- feat(revisions): evaluate each deployment once per flake revision, keeping each evaluation in an evaluations table that names the deployment's target, evaluating a new revision as soon as it is recorded instead of every eval_interval, and keeping a build a newer revision would supersede until that revision is evaluated, stopping it only when its system changed
- feat(revisions): keep every flake revision a read, update, head watch, push, evaluation or check finds, ordered on its branch through the GitHub App's compare with force-pushed commits abandoned, name on each job the revision it works on, and list them on the flake's page
- test: raise the coverage floor to 86% of branches
- feat(github): hand every flake job that reaches GitHub a token of the server's GitHub App on its run's stdin, so nix fetches with it, the update pushes over HTTPS and opens its pull request with it, and the per-flake token file, App and deploy key are needed only where the App is not installed
- feat(flakes): watch every followed branch through the GitHub App with one GraphQL query every X_NIX_HEAD_POLL, reading a flake whose branch moved at once, updating only the watched inputs that moved, and updating the others together every update_every, with anonymous git ls-remote for repositories GitHub refuses
- docs: design revision-driven reconciliation, where every flake revision drives its evaluations, builds, cache entries and host deployments as absences resolved on events, and record the decisions behind it
- feat(github): hold one GitHub App for the server, named by githubApp in the environment or made on Settings → GitHub through GitHub's manifest flow, mint its installation tokens, and show where it is installed and whether its token reads public repositories such as nixpkgs
- feat(update): read the flake as soon as its update pull request merges, so deployments evaluate and caches check the merged lock at once, chained to the update job
- feat(jobs): remember the job whose end started each job, and show the Jobs page as trees of what started what, with Started after and Led to on a job's page
- feat(cache): show the cache server's disk usage, retention and last garbage collection, read with gc_unit and storage_path on the cache's host, and start its collection with Collect now
- test(update): cover the pull request upkeep's failures, keeping statement coverage over 90%
- feat(update): look after a self-merging update pull request each cycle, bringing it up to date with its base, or closing it once it fails and updating afresh after interval
- feat(update): set a pull_request update's pull request to merge itself, by merge_pull_request's method, once its required checks pass
- feat(cache): run Build all as a parent job of one Build per target, skipping a target the cache holds already and building the rest one at a time on each host, so a failing target fails only its own Build while the others build and push, each judged on its own by a newer revision, and stopping Build all stops its Builds
- feat(jobs): name what each job is for, its owner's kind and name and the one target it acts on, such as Cache main › web-1 for a cache's Build of web-1 linking to its deployment, on the Jobs list, a job's page and the jobs it led to

### 2026-12-13

- feat(update): open a pull_request update's pull request as a GitHub App, set by github_app_id and github_app_key_file
- feat(history): add a Clear history button under Settings → General → History, asking before it deletes
- ci: update the flake lock daily and merge it once CI passes, and merge Dependabot's as the org's automation app
- feat(cache): with build_pending, start Build all when a check finds targets not built, once per revision of the flake
- feat(history): let an admin clear the whole history at once, keeping running jobs, the jobs still named, settings and readings
- feat(jobs): attach to every running job's run, so new output or its end shows within a second instead of after job_poll
- feat(cache): evaluate and check up to eval_workers targets at once, keeping nix's evaluation cache
- feat(cache): check only what changed, skipping a target whose closure the cache held all of and asking only about the paths a changed closure adds, with a whole check daily
- feat(cache): push every store path to Attic as soon as it is built, with an attic watch-store service on building hosts
- docs(roadmap): add what the review left open: builds kept for an unchanged system, more evaluated-derivation builds, a fuller freeze, roles scoped by tag, a clean stop mid-cycle, redrawn diagrams and CI on flake updates
- docs: describe the deployment's job state machine and superseding in the flows, and put the agent-without-root stages 3 to 5 on the roadmap
- docs(api): list the fleet run's approve route, soak and approve, the host's wake action, /api/me and single sign-on, and describe MCP and OpenAPI from the route table
- docs: bring the developer guide's architecture, modules, data model and development pages up to the move onto X-App's base app
- docs: correct the server's environment table, and document the base app's config keys, single sign-on, the agent's own files, troubleshooting and upgrading
- docs(nix): point the module options at the guide's settings tables rather than a README.md that has none, and the agent's key at the host's agent_key
- test(nix): reload the server in the agent VM test, checking that it reads its config again without restarting
- test: raise the coverage floor to 90% of statements
- feat(web): tell every chart in words for a screen reader, as a table of its readings or a line's latest, lowest and highest, open the map as a list of its boxes and lines, give a colour-only status its word, and name the row in each repeated row button
- feat(fleet): let an admin freeze the whole fleet with a reason, holding every automatic switch and skipping scheduled Builds, Build alls, flake updates, input checks and push updates until thawed, with a banner over every page, a note in each deployment's history and a metric
- feat(deployment): let a deployment, or the fleet for every deployment, keep automatic switches to maintenance windows of days and times of day in the server's or a configured time zone, a due switch waiting for the next window with the page saying when it opens
- feat(server): read the config file again on SIGHUP, which systemctl reload sends, applying every setting of the hosts, flakes, deployments and caches already there and the fleet's at once, and logging each change that waits for a restart
- feat(auth): add an operator role, between viewer and admin, that may refresh, update flakes, build, switch, roll back, reboot, wake and stop jobs and fleet runs, but not pin, provision, download or manage users, tokens and backups
- feat(tokens): declare read-only tokens in the config's `tokens` list, so another app such as X-Monitor reads X-Nix with a token kept in a file
- test(nix): run NixOS VM tests in the flake's checks and in CI: the server's health and readiness, an agent on another host dialling in over TLS and outliving a server restart, and a guarded switch rolled back on a failing health check and kept once it passes
- test: raise the coverage floor to 92% of lines, 89% of statements, 87% of functions and 84% of branches
- fix(server): close a server stopped before its services started, rather than failing on the webhook it does not have yet
- test: draw the pages' views from their loaders' answers, covering the hosts, boot, store, system, caches, flakes, jobs, builds, fleet, provisioning and overview views
- test: cover the route table's schemas and open paths, live build progress, retention, the services' start-up and the agent's entry points
- test: let the tests make a switch and its watchdog look for their outcome every 20 ms rather than every 2 s and 1 s, so the switch tests take 4 s rather than 23 s
- test: raise the coverage floor to 67% of functions
- fix(agent): check every field of what an agent's reads answer, reading one that is missing or of another type as none, rather than trusting the JSON's shape
- fix(store): read every SQLite row through one decoder per table that checks each column, and read a corrupt JSON document as none, with a warning, rather than failing

### 2026-12-12

- feat(server): check each route's path, query and body against JSON Schemas built from the route table before it runs, answering 400 with what is wrong, and type its handler's request from them
- refactor: type-check every index and lookup as X-App's presets do (noUncheckedIndexedAccess), guarding each that can be missing
- test: raise the coverage floor to 80% of lines
- ci: have Dependabot update the documentation site's packages, and open a pull request each week that updates the flake's inputs in nix/flake.lock
- refactor: say in each catch that only falls back why falling back is right there
- fix(agent): say in the journal when the policy's records or the pull state cannot be read and start afresh, and in the server's log when a job whose run ended unreadable cannot be finished
- fix(cache): say in Build all's output why an evaluated job could not be taken, rather than dropping it as if nix-eval-jobs never evaluated it
- refactor: lint with oxlint's correctness and suspicious rules and its React, hooks, a11y, promise, import and vitest plugins, fixing what they found
- refactor(server): write the services' start-up notes, pruning and a refused server key through one replaceable log, as X-App's own lines go to the journal
- feat(server): serve the fleet's drift, cache coverage, agents, jobs, rollbacks, fleet runs and last polls in Prometheus' format at /api/metrics to a signed-in user or token, and readiness at /api/ready
- test: raise the coverage floor to 77% of statements and 71% of branches
- feat(nix): keep the sandboxed server to an ordinary service's system calls and to Unix, IP and netlink sockets, hide other processes in /proc and give it no shared IPC
- fix(nix): warn when localAgent, which makes the web-facing server effectively root, is combined with openFirewall or a host other than loopback, and document it as for development or a single host
- fix(nix): warn about an agent with no serverPublicKeys only when it dials a server on another machine, not the server's own agent over loopback
- feat(agent): let a host limit the flakes the server may have its agent evaluate, build and switch from with allowedFlakes, and switch only to commits signed by an allowed signer with requireSignedCommits, refusing with a reason the page shows
- test: raise the coverage floor to 71% of branches
- test: raise the coverage floor to 65% of functions
- perf(eval): evaluate the systems of every deployment due to evaluate the same flake on the same host in one pass, which the others wait for and then read from nix's evaluation cache
- perf(deployment): build the derivation the last evaluation named, in a Build and in a switch on the host that holds it, rather than evaluating the flake again with nix build or nixos-rebuild, and ask the cache for the evaluated system without evaluating it first
- perf(eval): fetch a remote flake once per evaluation and evaluate the locked commit that read names, reading the toplevel with nix path-info --derivation so a commit evaluated before comes from nix's evaluation cache (0.3 s instead of 126-190 s for a NixOS system here), and fetch nothing again for builds and switches of an evaluated commit
- test: move the deployment's switch wait and held build tests into deployment_switch_wait.test.ts, with the shared evaluation helpers in fake_agent.ts
- refactor(deployment): split the 1,600-line deployment.ts into modules under src/server/deployment/ for its reading, evaluation, automatic switch, refusals, jobs, switch wait, held builds, build host gate, switch run, superseding, daily jobs and host reads, leaving the Deployment class a 290-line orchestrator whose header describes the job state machine
- refactor: keep the daily schedule slots in schedule.ts, with one due_slot the host's collection, the flake's update and the cache's Build all share, rather than importing them from the deployment
- test: raise the coverage floor to 79% of lines and 76% of statements
- refactor(nix): give the server's and the agent's modules one runtime.nix for the path, system user, network wait and sudo rule file their services share
- refactor(web): post every action through one run_action, and draw the deployment's and the host's actions with one ActionButton
- refactor: declare the shapes the server keeps and answers its page with once, in src/shared/api_types.ts, rather than again by hand in the page
- refactor: build the agent tests' contexts and the orbit deployment's settings from shared test helpers, and import the agent package as x-app-agent rather than through X-App's forwarding modules
- refactor: launch, record and follow every owner's jobs through one launch_job, record_failed_job and follow_job in runs.ts, rather than five copies
- refactor: share the copied clip, colour, store path name, number and file reading helpers, drop dead code, and keep exports no other file uses private to their module
- feat(jobs): Force start a job waiting for its host, freezing the host's other evaluations and builds, with the Nix daemon's processes building for them, until it ends
- perf(switch): a switch on the host that builds its own system activates the evaluated system when its store or the cache already holds it, instead of evaluating and building the flake again
- test: raise the coverage floor to 70% of branches
- test: raise the coverage floor to 78% of lines and 64% of functions
- test: cover the page table's lazily loaded views and titles, and the host rows and closure titles moved out of the views
- test: give the stores of the tests that cut job output limits a thousandth of the real ones, rather than building megabytes of output
- perf(nix): build the server package from the sources, tests and config it reads, so a docs, CI or Nix change no longer rebuilds it
- ci: lint before the build and tests so a lint error fails fast, and keep the nix job's Nix store between runs
- perf(agent): read the store's systemd units and journal at once, count its paths without blocking the agent, and look for a collection's summary and error only around its last run
- perf(web): load each page's view the first time it opens and keep React in a chunk of its own, so no chunk passes 500 kB and the first page skips 70 kB of other views
- feat(api): GET /api/drift and GET /api/coverage answer each deployment's drift and each cache's coverage from the last cycle, so a monitor need not evaluate the flake itself
- test: raise the coverage floor to 75% of statements
- test: give the server start test 30 s, as loading a server process under the whole suite's load can pass the 5 s default
- docs: describe the counted store migrations, job output pieces, averaged samples and quiet unchanged saves
- perf(fleet): start the hosts a stage has room for together, rather than each once the last has started
- perf(deployment): skip a timed evaluation while the flake's own later read finds the revision it evaluated, evaluating at least daily
- perf(jobs): keep a job's output in the pieces it came in rather than rewriting it whole on each, and have the job page fetch only what follows what it has
- perf(samples): answer a period's samples averaged over spans that keep each series to about 500 points, from hourly totals for long periods, at most 100,000 of them
- perf(app): read a deployment's evaluation and reading once for its view, rather than in each of its checks
- perf(store): write no reading, evaluation or fleet run that is unchanged, and tell no page of one whose only change is when it was checked
- perf(store): prepare each statement once and keep it, rather than on every query
- perf(store): index jobs by run id, with the schema brought up to date by X-App's counted migrations
- fix(host): hold a deployment's switch off after a reboot was issued, until the host's agent dials in again or ten minutes pass
- fix(provisioning): keep install jobs and events under an install: owner, apart from a deployment, flake or cache of the host's name
- fix(cache): Build all fetches the flake and its inputs once and evaluates the revision it locked, so nix-eval-jobs workers stop waiting on each other's fetches
- test: raise the coverage floor to 63% of functions and 69% of branches
- fix(overdue): forget jobs that ended, and log a look for overdue jobs that fails rather than ending the server
- fix(provisioning): keep media built for no deployment under a media: owner, apart from a deployment, flake or cache of the configuration's name
- fix(config): fall back to the default status for a status named like an object property, such as constructor
- fix(fleet): never hold a pinned deployment's automatic switch behind the earlier stages, which follow the branch head
- fix(deployment): keep a switch that could not start as the deployment's failed switch, so a fleet's later stages stop waiting on it
- fix(poller): log a flake's, deployment's, cache's or host's cycle that throws, instead of dropping the error
- fix(pull): record the pull reports of the server's own host in the deployments without a host
- fix(host): hold a collection or reboot off while a deployment on the host starts a switch, and a switch off while a collection or reboot starts
- fix(nix): create a custom provisioning.media_root_dir for the agent and server, so the server starts with it in ReadWritePaths
- fix(agent): name the sudoAllow option when a host's sudo rules leave out the sleep inhibitor, rather than trying it
- fix(agent): stop a timed operation at once when its run was stopped before it began
- fix(agent): report the X-Nix version from the Nix package, given the root package.json's version, rather than "undefined"
- fix(cache): fail only the target whose build throws in Build all, instead of crashing the run with an unhandled rejection
- fix(agent): keep pull reports the server acknowledged while a pull tick waited for Git, and start no pull switch once the server is back
- fix(agent): never run a rollback when the previous system was not known as the guarded switch began
- fix(agent): roll back a guarded switch stopped before its activation ended, with its watchdog in a systemd unit of its own that outlives the run
- build(deps): X-App 0.145.1 and its agent package 0.136.1, which follow a run whose output was deleted or cut short to its end; MCP keeps listing every call as its own tool
- test: raise the coverage floor to 77% lines
- fix(jobs): finish a job whose run has ended once its output stays unreadable, instead of leaving it running
- fix(agent): clear stale Nix fetcher locks, collapse repeated output lines, cap a run's output, and time out updates and builds

### 2026-12-01

- test: raise the coverage floor to 76% lines and 68% branches
- feat(jobs): stop evaluations and builds a newer flake revision superseded, with cancel_superseded and max_supersede_delay
- feat(overview): make the Overview dashboards each person arranges, with chart cards over hosts, deployments, flakes, caches, jobs, builds and history
- feat(overview): declare the Overview's dashboard on its page for the base app to draw, on X-App 0.132.0
- test: raise the coverage floor to what the dashboard tests reach
- docs(overview): show the dashboard Overview, with each store's fullness as meters
- fix(overview): chart text stays one size in every card, and a card's resize corner shows only while arranging, on X-App 0.133.0 and Halon 0.35.2

### 2026-11-29

- feat(overview): show a wakeable host as offline once a wake of it has failed
- feat(overview): show an agent as offline only after a few missed redials, and a wakeable host as asleep
- fix(nix): write the fleet into the config file again, not onto its derivation
- build: use x-app 0.124.0
- feat!: run X-Nix on X-App's base app

### 2026-11-27

- fix(deployment): switch automatically from any system the flake built, not by comparing switch and commit times
- docs(developer): plan running the agent without root
- feat(agent): run switch commands the host declares by name, and collect garbage with a fixed unit
- test: raise the coverage floor to what the sudo group tests reach
- feat(agent)!: give each host only the sudo rules its own configuration needs

### 2026-11-26

- fix(provisioning): build media and install only from configured or allowed flakes
- docs(flows): show the automatic switch waiting for an absent agent
- fix(deployment): wait for an absent build or switch agent instead of failing the automatic switch
- docs(auth): describe the sign-in limits and how a proxy shares them
- feat(agents): sign what the server sends agents with a server key, and have agents check it
- fix(auth): decide who may call a route by its matched pattern
- build(deps): bump X-Libs to 0.89.0
- test: raise the coverage floor to what the safer automatic update's tests reach
- fix(jobs): keep showing a build's output in its switch after a cut, and trim an install's trailing newlines in linear time
- fix(switch): fail a switch whose checks failed with nothing to roll back, in its job and in fleet runs
- feat(deployment): warn about automatic switches nothing rolls back and unchecked updates they take
- feat(fleet)!: have automatic switches of a later stage wait for the earlier stages to switch and soak
- feat(deployment): hold automatic switches onto inputs older than auto_switch_max_input_age
- feat(deployment)!: roll back unconfirmed switches and build every checked system before an update lands, by default
- fix(auth): refuse request paths that are not spelled canonically
- fix(jobs): read only marker lines that carry the run's own token
- fix(deployment): switch only to the evaluated system, built at the evaluated commit
- fix(provisioning): pin the target's host key on every connection of an install, and refuse an install without one
- fix(pull): switch only to a revision that descends from the one deployed
- fix(jobs): have stopping a guarded switch after its activation roll it back through its watchdog
- fix(builds): read any structured log line nix did not write as plain text instead of failing the job
- fix(hosts): hold reboots and collections off while a deployment switches, and switches while a collection runs
- fix(store): cap a job's output, prune old history and bound pull reports
- fix(nixos): bound the agent output lines parsers run patterns on
- fix(fleet): match selectors with a glob matcher and cap their length and terms
- ci: merge only X-Tech packages on their own, checked by the base branch's exact provenance check, with least token permissions
- feat(nix): refuse real-time scheduling to the agent's unit
- feat(nix): refuse private keys in the server's settings and warn about other inline secrets
- feat(nix): narrow the sudo rules to the command lines X-Nix runs and let hosts drop the groups they do not use

### 2026-11-24

- docs(roadmap): note the flaky agent key test
- test(hosts): cover the agent runs routes' refusals and failures
- docs(changelog): note list, stop and remove the runs an agent holds
- feat(hosts): list, stop and remove the runs an agent holds
- docs(changelog): note wake a sleeping host on demand
- feat(hosts): wake a sleeping host on demand
- fix(fleet): end a Build still held for its host when stopping a run's jobs
- docs(changelog): note stop a fleet run's running jobs too
- feat(fleet): stop a fleet run's running jobs too
- docs(changelog): note stop a job still waking its host
- fix(jobs): stop a job still waking its host

### 2026-11-22

- test: raise the coverage floor to what the update push retry's tests reach
- fix(update): push a github: flake's update onto the branch's new tip when the branch moved during the check
- docs: drop the screenshot of the old Users page
- docs(changelog): note installing the screen-off command under a fixed name
- docs(wake): install the Phosh screen-off command under a fixed name the server can name
- feat(wake): turn a woken host's screen back off with screen_off, and hold off only sleep during a job
- docs: a roadmap and a changelog in place of todo.md
- build(deps): bump the x-tech group with 2 updates
- build(deps): bump the npm group with 9 updates
- build(deps): bump @x-tech-laboratories/halon

### 2026-11-21

- docs: add the sign-in limits to the changelog
- build(deps): use X-Libs 0.72.0
- feat(server)!: sign-in limits, required second factor for admins, security headers and webhook replay guard
- test: raise the coverage floor to what main's tests reach
- ci: keep @types/node on the Node 24 runtime's major
- docs(todo): the wake-on-LAN test on a real host passed
- feat(web): move Users and every user's tokens onto Settings through the X-Libs users_settings
- build(deps): use X-Libs 0.71.0
- build(deps): use X-Libs 0.71.0 for route_openapi_document
- feat(web): draw the closure tree on the X-Libs Tree, each path's references listed once opened
- feat(web): save a deployment's pin once its field is left, through the X-Libs CommitInput
- fix!: harden X-Nix after its security audit
- feat(overview): put the job charts above Needs attention
- ci: update all npm dependencies weekly and auto-merge patch and minor ones
- feat(overview): chart hosts, flakes, caches, jobs, sync, reboots and agents as donuts, with a 24-hour or 7-day job view above Running now
- fix(dev): proxy only /api/ paths so the page's own api.ts loads
- test(fleet): build each deployment of the parallel run on its own host
- feat(flakes): land a github: flake's update as a pull request
- fix(switch): keep a switch whose activation only failed some units
- feat(deployments): hold a Build while another system builds on its host
- build(deps): use X-Libs 0.70.0
- feat(api): serve /api/openapi.json from the routes table
- docs: note the parts taken from X-Libs and close their to-dos
- refactor(web): fold the sidebar's sections through the X-Libs Shell
- refactor(web): take EventsList, the badges and the jobs table and page from X-Libs
- fix(server): refuse a body that is not JSON before a route takes it for empty
- refactor(agent): take the stall notes from X-Libs' agent/stalls
- refactor(server): take the notification channels from X-Libs, adding mail
- refactor(agent): take whole_lines from X-Libs
- test(agents): wait on the long run and the refusal instead of fixed sleeps
- feat(web): show a flake's jobs and events above its locked inputs
- build(deps): bump the x-tech group across 1 directory with 2 updates
- ci: build the Nix package and auto-merge Dependabot's X-Libs and Halon bumps
- ci: exempt X-Libs and Halon from the Dependabot cooldown

### 2026-11-19

- build(deps): update X-Libs to 0.66 and Halon to 0.27
- ci: update X-Libs and Halon daily with Dependabot
- feat(jobs): stop a running job from the page and MCP

### 2026-11-18

- fix(cache): ask the cache for missing paths with nix-store
- docs(todo): hold manual and scheduled builds behind a running system build
- fix(switch): build one system at a time per build host

### 2026-11-15

- fix(deployments): take a cache check that ends while a job runs, so a fixed evaluation shows before the job ends
- fix(switch): say when the cache holds the system but the host cannot fetch all of it
- fix(nix): cache narinfo misses for 60 s on X-Nix hosts, so a switch sees a system pushed after an earlier miss
- feat(switch): set a switch for the next boot when it changes the kernel, systemd or dbus
- feat(fleet): soak each finished stage and wait for approval before the next
- feat: record who started each job and fleet run
- feat(flake): check a flake update before writing or pushing its lock
- docs: add fleet management gaps to the task list
- chore: ignore node_modules directories and symlinks
- fix(web): show the X-Nix icon beside the brand in the sidebar
- docs: drop the Overview sidebar labels and move to X-Libs 0.56.0 and Halon 0.24.0
- docs(todo): serve /api/openapi.json
- fix(map): find a cache's row for a host by its configuration
- build: use X-Libs 0.55 and Halon 0.23.1, and draw the docs' diagrams
- fix(system): show the NixOS release in its tile
- docs: add user and developer guides as a GitHub Pages site
- build(nix): refresh the npm deps hash

### 2026-11-14

- feat(switch): show the derivation tree for nixos-rebuild on build_host and target_host
- fix(build): read nix activity ids as written so large ones stay apart
- feat(build): show the derivation tree for cache builds and local switches
- build(nix): read npm packages from package-lock.json and drop the npm deps hash
- feat(overview): show needs attention beside the hosts donut
- test(web): test how flakes, caches and hosts become the map
- test: drop the map test, which the server's tsconfig cannot compile
- build: use X-Libs 0.50 and Halon 0.20 for the flow map
- feat(web): map which flakes build which caches and the hosts they deploy to on the Overview
- ci: refresh a stale Nix npm deps hash with X-Libs' workflow
- build(nix): refresh the npm deps hash for X-Libs 0.46.0
- docs(readme): add a Ko-fi button beside the Liberapay one
- docs(readme): add a Liberapay donate button
- build(deps): move to X-Libs 0.46.0

### 2026-11-13

- fix(jobs): count only builders that failed in a build's Failed tile
- feat(jobs): show a build's derivations as a live tree table with each one's status
- feat(switch): build every action where direct_on says, including the automatic switch, and push at the pin
- feat(cache): push again a target the cache still lacks paths of after a check
- feat(store): collect garbage each day at gc.collect_at in place of the timer
- fix(switch): build the system before a guarded nixos-rebuild's watchdog starts
- feat(switch): build direct actions where direct_on says, pushing through the cache to the host
- docs(todo): add deciding whether a switch that exits 4 rolls back
- feat(web): show close_nix_lock_holders among a deployment's switch safety
- feat(switch): run builds and switches from the API and fleet runs directly, never waiting on a cache
- feat(web): list every flake, cache and host under its section in the sidebar, as a tree that folds
- fix(switch): end a hung switch on its watchdog's outcome, and report and warn of stalled jobs

### 2026-11-12

- fix(mcp): keep installing onto a machine off MCP, since it wipes its disks
- feat(mcp): offer health, the caller, backups and installing as MCP tools
- feat(web): add a Settings page with the theme, the server, AI clients and backups
- feat(web): pin the theme, the account and Settings in the sidebar's foot

### 2026-11-11

- docs(agents): point agents at the X-Tech standards and X-Libs

### 2026-11-10

- feat(backups): back up the state database daily, with a Backups page for admins
- feat(mcp): offer the API to AI clients as MCP tools at /api/mcp (#7)
- chore: keep the icon's source at resources/icon.svg and generate the page's PNGs from it
- test(agents): wait for the long run to finish rather than a fixed second
- build(deps): take X-Libs 0.31.0 for the shared accounts
- feat(auth): sign in through the shared X-Libs accounts

### 2026-11-09

- docs(todo): note the open items from the X-Libs adoption
- build(deps): use x-libs 0.25.0
- refactor: take the forge webhook checks, Wake-on-LAN, the cycle poller and the run follower from X-Libs
- feat(flake): update as soon as a watched input moves upstream
- fix(poller): poll a cache soon after a deployment starts its build
- fix(nix): update the npm dependencies hash for X-Libs 0.22.0 and Halon 0.11.0

### 2026-11-08

- feat: chart the fleet, jobs, stores, builds, closures, caches, flakes and fleet runs
- feat: update open pages live and take sign-in, the API client and programs from X-Libs
- feat: run on X-Libs 0.20.0 and Halon 0.10.0
- ci: install Nix so the provisioning test can parse media expressions
- feat(web): order the sidebar overview, flakes, cache, hosts, jobs, provision
- fix(deps): take x-libs 0.11.1 to stop tables redrawing forever
- feat: run on X-Libs 0.11.0 and Halon 0.5.0 and release 0.3.0

### 2026-11-07

- feat: run on X-Libs 0.6.0 and release 0.2.0
- refactor(web): draw the page with React on X-Libs' React widgets

### 2026-11-06

- refactor(web): draw the page with Preact on the shared X-Libs widgets and Halon
- refactor: run the agents, keys, durations, passwords and logins on x-libs and Fastify's plugins

### 2026-11-03

- fix(switch): show the output of the build a switch waits on in the switch's job
- fix(web): fix three layout faults the screenshots showed
- fix(flake): refetch followed branches when updating a lock
- fix(web): space every panel's and stack's blocks, and put Details after Findings
- fix(web): space the Overview's tiles from Needs attention
- feat(switch): run the evaluation and build a switch depends on before it starts
- feat(web): show each fact in one place
- feat(web): merge the Deployments page into Hosts
- feat(config)!: allow one deployment per host
- feat(web): order the sidebar by fleet, sources, history and setup
- fix(cache): push a target from the host whose store its row was read from
- fix(flake): evaluate deployments when a read finds the flake changed
- feat(builds): rank a cache's hosts and a deployment's build agents by preference
- feat(web): fold the Store and Boot pages into each host's page
- feat(web): merge the Fleet page into Deployments
- fix(switch): fetch a switch from the cache before its watchdog starts
- refactor(agent)!: perform typed operations in TypeScript instead of shell scripts
- fix(caches): read a cache row saved without an evaluation error as having none
- feat(caches): evaluate each deployment a cache builds once, in the cache's check
- feat(caches)!: let a deployment name the cache that builds its system, and give caches a daily Build all
- feat(hosts)!: make hosts their own entity, holding the agent, waking, store and boot entries
- fix(cache): ask the cache afresh instead of trusting nix's remembered misses
- fix(switch): take the system the cache built when the flake moved past the evaluation
- feat(switch): build the missing system in the cache for an automatic switch too
- feat(auth): log in as separate users, each with their own password
- feat(web): show the X-Nix icon above the login form
- feat(switch): build the system in the cache first when a switch from the cache finds it missing
- feat(flakes)!: make flakes their own entity that deployments and caches name
- docs(todo): test wake-on-LAN on the real phone
- feat(agents): wake hosts through another agent and keep them awake during jobs
- fix(web): enlarge the icon's snowflake to match the other X-apps' glyphs
- fix(web): cut the official Nix snowflake out of the X-Tech hexagon for the icon
- fix(switch): fetch a switch from the cache through the host's substituters
- feat(web): add a hexagon icon with the Nix snowflake as the favicon
- feat(agents): start jobs on a sleeping host at once and run them once it wakes
- feat(agents): wake sleeping hosts with wake-on-LAN before operations

### 2026-11-01

- Validate recursive cache closures before switching
- feat(switch): wait for the cache to hold the new system before switching from it automatically
- feat(switch): guard switches from the cache, keep hosts awake and run post_switch as root
- feat(nix): ship the sudo rules X-Nix needs with both modules
- docs(install): rewrap the provisioning paragraph
- feat(install)!: show the generated hardware configuration without writing it to a path
- feat(secrets)!: remove secrets upload and the Secrets page
- feat(options)!: remove the Options page, its search and its options form
- feat(inventory)!: remove the Inventory page and the inventory setting
- fix(switch): remove the watchdog's folder once its outcome is read, and sweep stale ones

### 2026-10-31

- docs(todo): drop the tooling features now built
- feat(inventory): edit the fleet's machines, tags and roles in one file
- feat(options): search options and packages and commit simple options
- feat(secrets): upload keys to hosts outside the store
- fix(config): refuse switch_from_cache together with a guarded switch
- docs(switch): document switch modes, safety settings, the diff and rollbacks
- feat(web): confirm switches with their diff, browse closures and roll back
- test(switch): cover guarded switches, rollback, the diff and build progress
- feat(switch): guard switches with checks, health checks and a rollback watchdog
- docs(fleet): document fleet runs, pins, the push webhook and pull mode
- feat(web): fleet page, fleet status table and deployment pin form
- feat(fleet): fleet runs, staged rollouts, pins, push webhook and agent pull mode
- feat(builds): keep a browsable build history with downloadable products
- feat(cache): build every target in one parallel pass with Build all
- feat(cache): show the cache server's own health and size
- feat(deployment): switch from the cache without evaluating or building on the host
- docs(install): document provisioning and put nixos-anywhere on the PATH
- feat(install): add the Provision page
- feat(install): install new hosts with nixos-anywhere and build install media
- docs(todo): leave the general fleet-manager features to X-Monitor
- docs(todo): replace the tooling survey with the features it found
- docs(todo): drop the finished X-Monitor port and stack notes
- docs(todo): record X-Nix taking over the fleet's NixOS upkeep
- feat(agents): port X-Backups' agent so deployments and caches reach other hosts
- feat(boot): port X-Monitor's host_control boot entries as the Boot page, with Set next boot
- feat(cache): port X-Monitor's attic_push as caches with per-target Build and Push
- feat(store): port X-Monitor's nix_gc as each deployment's Store, with Collect Garbage
- feat: require a password login and add a NixOS module running X-Nix as services.x-nix
- feat(deployments): port X-Monitor's nixos_upgrade as deployments with drift, evaluation, jobs, auto-switch and daily slots
- feat: scaffold the web app with a Fastify server, a Vite page themed with Halon, and a Nix package
- docs: make the stack a TypeScript web app, not Electron
- docs: add todo with X-Monitor NixOS port and tooling survey
- chore: initial commit
