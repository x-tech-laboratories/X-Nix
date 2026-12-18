---
title: Decisions
sidebar:
  order: 5
---

What has been decided about X-Nix, why, and what was ruled out. A decision changes only by a new entry that says what
replaced it and why.

## Drive everything from flake revisions

Decided 2026-12-14 (the user's choice). Replaces per-owner polling: each flake, deployment and cache running its own
cycle on its own timer, a deployment evaluating every `eval_interval`, a cache finding unbuilt targets with its own
check, and superseding as a step each owner takes with its own exceptions.

A flake revision is the root of all work. Every revision seen is kept, ordered by the branch's Git history. From the
newest one X-Nix derives the ideal state of the fleet (an evaluation per deployment, a build per system, an entry per
cache, a host at that revision or newer) and starts a job for each thing absent, as soon as an event changes either
side. A newer revision supersedes every job of an older one up to a switch's activation. Each job records its revision,
so the job tree reads revision → evaluation → build → cache entry → host deployment. A running build of an older
revision is not stopped at once: it runs until the new revision's evaluation for the same deployment ends, and is
stopped only if that evaluation names a different system (the user's choice, 2026-12-14). Every commit on the followed
branch is a revision, with no filtering by which files it touches; a commit that builds the same system as the one
before costs one evaluation and nothing more, because builds, cache entries and deployments are keyed by store path
(the user's choice, 2026-12-14). See
[Revision-driven reconciliation](/developer/revisions/).

**Why.** The flakes, caches and hosts each moved on their own clock, so a new revision reached the fleet only as fast
as the slowest timer, and what belonged to which revision had to be pieced together from separate readings. With the
revision as the one input, everything else can be checked for absence against it, and the system becomes event driven.

New revisions are found by polling GitHub rather than by webhooks: one batched GraphQL query every 10 seconds asks for
the head of each flake's branch and each watched input's branch; a moved flake branch is read at once, and a moved
input named in `watch_inputs` updates the flake at once, updating only the inputs that moved. Every other input is
still queried, so its move is shown, but is updated with the rest every `update_every` (default one day), so a
fast-moving upstream such as nixpkgs does not rebuild and switch the fleet all day (the user's choice, 2026-12-14).

**Ruled out.** Push webhooks, which need the server reachable from the internet or a third-party relay. REST
requests with `If-None-Match`, which cost nothing while idle but take one request per repository. Events with no timer at all, which leaves an unannounced fact stale until something else touches it. Counting only commits that touch Nix files or `flake.lock`, since a flake can read any file it holds and a wrong guess misses a deploy. Stopping every older build the moment a revision lands, which throws away builds of unchanged systems. Shortening the owners' intervals, which keeps the disconnect and adds load. Keying work by time
(the last read, the last cycle) rather than by revision.

## A pin is followed backwards too

Decided 2026-12-14 (the user's choice). Confirms how deploying per revision was built.

A pinned deployment switches its host to the pin whichever side of it the host is, even when the host runs a revision
later on the branch, which is a switch backwards. The rule against switching a host back is about following the
branch; a pin is an explicit instruction from a person, so it wins.

**Ruled out.** Holding a host ahead of its pin, which would leave a pin set to go back to a known good commit unable to
do so by itself.

## A host ahead of its target counts as in sync

Decided 2026-12-14 (the user's choice). Replaces reading such a host as drifted.

A host at a revision later on the branch than its unpinned target, as after a force push took the newest commits off
the branch or a switch by hand to a later commit, counts as in sync: the page says it is ahead rather than drifting, no
`drift_status` is raised, and later fleet stages, both staged automatic switches and a staged run's verification, read
it as in sync at the target revision. It is still never switched back.

**Why.** The host already runs what the target leads to; flagging it and holding every later stage until the branch
catches up punished a fleet for a force push it could do nothing about.

**Ruled out.** Holding later stages until the branch moves past the host, and switching the host back to the target.

## A host on an abandoned revision is switched forward

Decided 2026-12-14 (the user's choice). Confirms how deploying per revision was built.

A host running a revision a force push took off the branch, placed earlier than the new target, counts as behind and
is switched forward to the target like any host behind, as the target is later on the branch.

**Ruled out.** Holding it until a person switches it, which would leave every host on an amended commit stranded.

## Retry a failed or undone automatic switch three times, then lock

Decided 2026-12-14 (the user's choice). Replaces running an automatic switch once per system.

When an automatic switch to a system fails or rolls back, magic rollback included, or a person switches or rolls the
host back away from it by hand, X-Nix switches the host to that system again by itself, up to three attempts in all,
waiting `retry_interval` and twice as long after each attempt, as builds are retried. After the third it locks: no
automatic switch to that system until a newer revision names another system, a person or a fleet run switches the host,
or the owner clears the attempts on the host's page, which shows them, how the last ended and why. A switch a newer
revision superseded is no attempt. A locked switch holds later fleet stages as a failed switch does. The state is called *locked* (the user's choice, 2026-12-14; first built as *latched*).

**Why.** Once per system left a host behind for good after one passing failure, such as a flaky health check or a host
busy at the wrong moment, while retrying for ever would keep switching a host to a system that cannot run there, or
fight a person who rolled it back on purpose.

**Ruled out.** Never retrying (the old rule), retrying without limit, and a hand rollback holding the host at once.

## A fleet run retries a host a newer revision superseded

Decided 2026-12-14 (the user's choice). Replaces counting such a host as skipped.

In a fleet run, staged or not, a host whose Build or switch a newer revision superseded is tried again at the new
revision within the same run, as one more job naming the stopped one as what started it. In a staged run the next stage
does not start until that host is verified at the new revision, or fails, which stops the rollout as any failure does.
Each try takes the revision current when it starts; one superseded again is tried again, and `max_supersede_delay`
bounds it, as once a kind of job has been superseded for that long the next runs to its end.

**Why.** A skipped host let the next stage start without the earlier one ever having run the change, which is what the
stages are there to prove.

**Ruled out.** Skipping the host (the old rule), and halting the run, which would make every push during a rollout stop
it.

## Check before the build and again before activating

Decided 2026-12-14 (the user's choice). Replaces running the pre-switch checks only before the fetch or build.

An agent's switch runs its pre-switch checks, fetches or builds the system, runs the pre-switch checks again, and only
then activates. The supersede gate is taken after the second pass, so a switch stays stoppable until the moment it
begins to change the host. The first pass fails fast before a long build; the second catches what changed during it,
such as `/boot` filling up. The checks only read, so running them twice is safe.

**Ruled out.** Checking only before the build, which misses what a long build changes, and only after it, which spends
the build on a host that was never going to pass.

## One GitHub App, created and connected from the page, instead of tokens

Decided 2026-12-14 (the user's choice). Replaces asking for a personal access token (`access_tokens_file`) and a
GitHub App set by hand on each flake (`github_app_id`, `github_app_key_file`).

X-Nix talks to GitHub as one GitHub App of its own. The page creates it with GitHub's App manifest flow (a button that
sends the person to GitHub to confirm, then back to X-Nix, which keeps the App's id and private key) and then sends
them to install it on their repositories; an App that already exists can be connected instead. X-Nix mints a
short-lived installation token from the App whenever it needs one: for the branch-head query, for Nix's fetches of
GitHub inputs, and for opening and merging update pull requests.

Upstream repositories the App cannot be installed on, such as nixpkgs, are read with the installation token first.
If GitHub refuses, X-Nix falls back to anonymous reads with `git ls-remote`, which needs no sign-in and counts against
no API limit, every few minutes rather than every 10 seconds; that is enough, since such inputs are only taken every
`update_every` (the user's choice, 2026-12-14). GraphQL itself has no anonymous access, and the anonymous REST API
allows only 60 requests an hour.

An App that already exists is adopted rather than made again: the server's environment names its id and private key
file (`githubApp.id`, `githubApp.keyFile`), so the key stays in the deployment's own secrets, and the page shows it as
connected; the page's button makes one only where none is named (the user's choice, 2026-12-14).

The App also pushes an update's new lock, over HTTPS with its installation token, in place of the SSH deploy key
(`push_ssh_key`); the commit signing key stays, as pull mode trusts what it signs (the user's choice, 2026-12-14).

**Why.** A personal token is tied to a person, never expires or must be renewed by hand, and has to be written into a
secret file on the right host. An App is scoped to the repositories it is installed on, its tokens last an hour, and
its private key stays with X-Nix.

## The Jobs page shows every job, each under the job that started it

Decided 2026-12-14 (the user's choice). Replaces hiding evaluations and checks behind **Show evaluations and checks**,
and leaving a job whose parent the page did not hold at the top with a "from job N" link.

The Jobs page and the job lists on each deployment and flake page always include evaluations and checks. The Jobs
page also loads every job a listed job descends from, whatever its kind or age, and nests each job under its parent;
a parent listed only for the jobs under it is dimmed. A tree comes where its newest job would.

**Why.** A job's place in its chain is what says why it ran; a build shown at the top with "from job N" hides that it
came from a check. Since revisions drive the work, evaluations and checks run once per revision rather than every hour,
so they no longer crowd out the other jobs.

## Build all is a parent of one Build per target

Decided 2026-12-14 (the user's choice). Replaces Build all as one job that evaluated every target with nix-eval-jobs and
built them side by side, which failed as a whole when any target failed.

A cache's Build all, a person's or the daily one at `build_at`, is a job with no run of its own whose children are one
Build per target, each a job of its own linked by `parent_job_id` with its own output, build history, store-path
builds and push. A target the cache already holds is skipped. The rest are built one at a time on each of the cache's
hosts, under the same rule that lets one system build run on a host at a time. A failing target fails only its own
Build; Build all ends failed, naming the targets that failed, only once every other target has been built. A newer
revision judges each Build by its own store path, never the Build all, and stopping the Build all stops its Builds.

**Why.** One failing configuration hid every other target's result and left the cache without systems that built fine.
Per-target jobs show each target's log, outcome and duration on its own, reuse the Build a person starts by hand, and
fit the per-store-path model the cache's absences already follow. One build per host at a time keeps a host from
running out of memory, which building every system at once did.

**Ruled out.** Keeping nix-eval-jobs and reporting per target from the one run, which still stops every target when
the run is stopped or superseded and cannot spread targets over several hosts. Running every target at once, which
runs a host out of memory. A setting for how many Builds run at once per host, which can come later if one at a time
proves too slow.

## The update lands once it evaluates; a build check builds one Build per deployment

Decided 2026-12-14 (the user's choice). Replaces `check_update` defaulting to `build`, where the update job built every
checked system one after another on the flake's host before it pushed or opened its pull request, failing as a whole
when any one failed.

An update's check defaults to `evaluate`: it lands (pushes, or opens its pull request) once every checked attribute
evaluates against the new lock, and the landed revision is then built per deployment by the revision pipeline: an
evaluation per deployment, a Build where its system is absent, a push to the caches serving it, then the switch. With
`check_update` set to `build`, a `github:` flake's update evaluates, leaves its commit on the `x-nix/flake-update`
branch as a candidate, and goes on as the parent of one Build per deployment naming the flake, each built at the
candidate commit where and as that deployment builds, by its cache's build when one builds it, one system build per
host at a time as for any Build. It lands only once every Build passed: its pull request is then set to merge, or, for
`land_update` `push`, a Land job, a child of the update too, puts the candidate's lock on the branch. A failed Build
fails only itself; the update then fails naming the deployments that did not build, and does not land: the pull
request stays open but is not set to merge. A local checkout's update still builds inside the update, as it has no
commit another host could fetch. Nothing supersedes the Builds, since no other update starts while they run; stopping
the update stops them.

**Why.** Building every host inside one job took as long as all the builds together on one host, ran out of memory on
a large fleet, and one broken host kept every other host's update from landing without saying which built. Building
again after landing repeated work the revision pipeline does anyway. Evaluating catches what breaks most updates at a
fraction of the cost; a fleet that wants a built lock before it lands gets it in parallel across hosts, each Build on
its own page, and what the Builds built counts as built once the lock lands.

**Ruled out.** Building inside the update but in parallel, which still runs every build on the flake's host. Landing
after the builds by having the update job wait for them, which holds one agent run open for hours and is lost with it.
For a push, landing with a second full update after the Builds, which could take inputs that moved since and land a
lock nothing built. Having a newer revision of the branch supersede the Builds, which would throw away a check of a
lock that a moved branch does not change.

## A stopped or superseded job is no failure, and has a state of its own

Decided 2026-12-17 (the user's choice). Replaces ending such jobs `failed`, told apart only by their error starting
"Stopped by" or "Superseded by revision".

A job ends `succeeded`, `failed`, `stopped` or `superseded`. `stopped` is a job a person stopped, on its page, through a
fleet run's Stop, or before it started; `superseded` is one newer work made stale: a newer revision, or a person's
newer switch taking its place before it started. Only `failed` is a failure. The page shows Stopped and Superseded in
grey, as a state ended on purpose rather than one that needs a look, told apart by their words; charts draw them in two
greys. A fleet run skips a host whose job was stopped and ends `stopped` when it skipped any host and none failed; it
tries a superseded host again, as before. A Build all or an update a person stopped ends `stopped`. Jobs kept from
before are moved to the new states by their errors.

**Why.** Every reader of a job's state had to remember to read its error as well, and the ones that did not counted a
person's Stop or a newer revision as a failure. A state of its own says it once. Grey, not amber: the job did what the
person asked; a host left behind its target shows that on its own status.

**Ruled out.** Keeping `failed` with the error prefix and fixing each reader, which the next new reader gets wrong
again. Amber for Stopped, which reads as something to look at when nothing is wrong. Changing what an evaluation, a
system build or a cache entry keeps when its job was stopped: those rows keep their own states, so a stopped Build is
still not built, and its retry waits as a failed one's does.


## Waiting builds take a free build slot by build_priority

Decided 2026-12-18 (the user's choice). Replaces giving a freed slot to whichever waiting build polled first.

A deployment's `build_priority`, a whole number, 0 by default, orders the builds waiting for a slot on a host: when one
frees, a lower-priority build stays waiting while as many higher-priority ones wait there as slots are free. The gate
keeps each build it turned away as waiting until it starts, is stopped, or has not asked for twice its own poll
interval and a minute. A cache's own builds take the priority of the deployment whose configuration they build. A
running build is never stopped for a higher-priority one.

**Why.** An hours-long emulated build of a phone took the only slot on the shared builder as often as the desktops and
servers, whose builds matter sooner.

**Ruled out.** Preempting a running build, which throws hours of work away. A queue that hands slots out in order,
which needs every waiter to keep its place across restarts and reloads; waiters that ask again every cycle rebuild it
on their own.
