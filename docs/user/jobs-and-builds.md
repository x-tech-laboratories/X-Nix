---
title: Jobs and builds
sidebar:
  order: 11
---

## Jobs

Everything X-Nix runs on a machine that takes time is a job: an evaluation, Update, Build, a switch, a rollback, Collect
Garbage, a cache check, an install. The Jobs page lists them newest first; evaluations and cache checks, which run every
hour, are hidden unless you ask for them.

Each job's **For** names what it is for: its owner's kind and name, each linking to its page, such as **Flake infra**
for an update, **Deployment web-1** for a deployment's Build or switch, **Host tide** for a host's reboot or
collection, and **Provision** for an install or media build. A job that acts on one of its owner's targets names that
target after it: **Cache main › web-1** for a cache's Build or Push of `web-1`, each Build of a Build all among them,
with `web-1` linking to the deployment whose configuration it is when the cache serves one, and **Flake infra › web-1**
for the Build of `web-1` an update with `check_update` `build` starts, linking to that deployment. The column sorts and
filters by that text. On an owner's own page, its jobs list shows only the target each one acts on.

![A switch job, with the derivations it builds as a tree](/assets/screenshots/job.png)

A job's page shows:

- its **output** as it prints, followed live;
- what it is **for**, as the Jobs list names it;
- what **started** it: a person, a schedule, an automatic switch, a push, a fleet run, a cache check that found
  targets not built (`pending`), or `agent pull`;
- the job it was **started after**, when another job's end started it, and the jobs it **led to**;
- what it **asked the agent to do**, and on which host;
- for a Build or a switch with `build_progress`, **what is building and downloading**: counts of what is done and to
  go, and every derivation nix plans to build as a tree, each under a derivation that needs it, with the paths it
  fetches, each one's status and build phase, and how long it took.

Long jobs keep running if the X-Nix server or the agent restarts, and the page picks them up again.

### Chains of jobs

A job that another job's end started remembers that job, so one chain shows why something ran. An update that changed
the flake, or whose pull request merged, starts the evaluations and cache checks of everything naming it; a check that finds targets not built starts
a build of each target (with `build_pending`) and a push retry (with `retry_push`); a cache's Build all starts one
Build per target it lacks, each under it; an update with `check_update` `build` starts one Build per deployment of its
candidate, and the Land that lands it, each under it; an automatic switch was started after the evaluation, check or build that
first found the system it switches to; and a switch that builds on another host first starts that build. So "why did this host switch at 21:14?" reads back from the switch: the check that found its
new system, and the update before it.

The Jobs page shows each chain as a tree: a job sits under the job that started it, oldest first, and can be folded
away; a parent the list would leave out, such as an older check, is loaded too and dimmed. Jobs a person, a schedule, a push or a fleet run started have no
parent. When pruning deletes a parent, its children stop naming it.

A job keeps up to 16 MiB of output. Past that its middle is cut: the job keeps its first 2 MiB and its last 8 MiB, with
one line saying where the cut is, so the outcome a switch prints at its end is still read.

### How long history is kept

Every six hours, and a minute after the server starts, X-Nix deletes finished jobs, builds, events and finished fleet
runs older than `historyRetention` (`X_NIX_HISTORY_RETENTION`, 180 days by default; `never` keeps them all). Whatever
their age, it keeps each owner's newest 20 jobs of each kind and 100 events, the newest 20 builds of each target, the
newest 20 fleet runs, every running job, installs and install media, and every job something still points at: a
waiting switch, a held build, a cache's last Build all, a kept fleet run or build, or an installed host's agent key.
What a pass deletes is gone from the database; the daily [backups](/user/integrations/#backups) still hold it.

### Stopping a job

**Stop** on a running job's page ends its processes on its host: they are asked to stop, and killed if
they have not within a few seconds. The job then ends as Stopped, in grey, naming whoever pressed it, and the owner's
history notes it: it did not fail. A job still waking its host is called off before it starts. Stopping a switch while it activates can leave
the host part-way between systems.

A guarded switch (with `magic_rollback` or health checks) has a watchdog on the host that rolls a stopped switch back.
Stop on a guarded switch whose watchdog has started, and that has no outcome yet, therefore tells its watchdog to roll
back instead of ending the run, naming who stopped it: a switch that has not begun its activation skips it, one still
activating finishes first, since cutting an activation short could leave the host part-way between systems, and the
watchdog then rolls back to the previous system. The job ends by itself with the watchdog's outcome. The run is stopped
outright only when the watchdog cannot be told, which the answer and the history say, or when no outcome has come within the
watchdog's own window (`activation_timeout`, the confirmation window and two minutes). Stop again meanwhile is refused.

### Stalled jobs

A job on an agent that prints nothing for five minutes notes, in its output, what it is still running and any file lock
one of those programs waits for, with the processes holding it, and notes again each half hour it stays quiet. A switch
to a newer Nix waiting on the store database is the usual case; see [The Nix store
lock](/user/deployments/#the-nix-store-lock).

### Overdue jobs

A job that runs three times longer than the longest of its owner's last ten successful jobs of its kind, and at least half
an hour (an hour with none to go by), is **overdue**. It puts a warning on its deployment naming what it waits for, adds
an event to the history, and sends one notification to every channel under `notifications`; see
[Notifications](/user/integrations/#notifications).

## Builds

The Builds tab of the Jobs page lists every finished build, newest first, filtered by deployment or cache and target:
a deployment's Build and a cache target's Build, each of a Build all's among them. Each shows its result, how long it took,
its store path, a link to its job and so its whole log, and the products it made.

![The build history](/assets/screenshots/builds.png)

**Products** are the files a build lists in Hydra's `nix-support/hydra-build-products`, such as an installer ISO. A
product that is a regular file inside its build's store path downloads through the page; the machine that built it
checks again that the file still lies inside that store path before sending it. A product collected since reads as gone.

## Clearing the history

The owner can delete the whole history at once with **Clear history** under Settings → General → History, `POST /api/history/clear`, or the `clear_history` MCP tool: every
finished job and its output, every build, event, finished fleet run and chart sample. What is still in use is kept:
running jobs, the jobs a deployment's reading, a waiting switch or a provisioned agent key still names, and installs and
media. Settings, readings, accounts and a fleet freeze are not history and stay as they were. Each deployment's events
then start with one saying who cleared it.
