---
title: Using the page
sidebar:
  order: 3
---

The sidebar holds every section, with each flake, cache and host listed under its own. Settings, your account and the
theme are at its foot. The page follows changes as they happen, so a job's output, a new reading or an agent connecting
shows up without a reload.

## Overview

![The Overview](/assets/screenshots/overview.png)

The Overview is made of dashboards you arrange yourself, kept with your account so they follow you to every device.
It starts with one, **Overview**: a donut each for the hosts, flakes and caches by status, how the latest job of each
went with the number running now, the deployments in sync, those that need a reboot, the agents connected and the
flakes whose inputs need an update; the last 7 days of jobs by how they ended and by day; each owner's jobs on a
timeline over the **Last 24 hours** or the **Last 7 days**; and how full each host's store is, now and over the last
30 days.

An agent that has just gone away reads as **Reconnecting** for three minutes while it redials, which takes it a few
tries at its longest wait of a minute. A host with `wake_on_lan` whose agent is away reads as **Asleep**, since it is
woken on demand, until a wake of it fails, because the packet could not be sent or no agent dialled in after it; then it
reads as **Offline** until its agent connects. An agent away longer on a host that cannot be woken reads as **Offline**
too, and only that counts as agent offline below.

**Needs attention** lists each host that is not well with why: drifting, agent offline, evaluation failed, reboot
needed, a job overdue. **What builds what** maps the fleet from left to right: each flake, the caches that build from
it, and the hosts they deploy to, each with its status. A line from a flake straight to a host means the host builds
for itself. **Running now** lists the jobs still running.

Under the map, **The map as a list** opens the same fleet as text: each flake, cache and host with its state, details
and a link to its page, and each line with what it joins, for a keyboard or a screen reader, which cannot reach the
drawing's boxes.

### Arranging a dashboard

**Arrange** lets you drag a card by its handle and resize it from its corner, or move it with the arrow keys and
resize it with Shift and the arrows; the others move out of the way. While arranging, **Add card** adds a chart of
your own or one of the ready-made cards above, and each card's menu edits, duplicates or removes it. On a phone the
cards sit in one column, and the menu moves a card up or down. The **⋮** menu beside Arrange adds a dashboard, renames,
duplicates or deletes the one shown, and **Reset…** puts the first one's cards back.

### A chart of your own

A chart card takes one kind of data and works it into a number, bars, stacked bars, a line, a donut, meters, a treemap
or a table:

| Data          | What each row is                                         |
| ------------- | -------------------------------------------------------- |
| Hosts         | A host as it is now: status, agent, store use, version.  |
| Deployments   | A deployment as it is now: in sync, reboot, pin.         |
| Flakes        | A flake as it is now: status, whether its inputs need an update, how old the oldest is. |
| Caches        | A cache as it is now: targets built, paths missing, size. |
| Jobs          | A job that ran: owner, kind, outcome, how long it took.  |
| Builds        | A build that ran: target, outcome, how long it took.     |
| Store history | A host's store use, paths and space freed, kept for 180 days. |
| Cache history | A cache's size, kept for 180 days.                       |

- **Period** keeps only the last so many hours, days, weeks or months, for data that has a time.
- **Only rows where** keeps the rows that match all or any of your conditions, such as *Inputs is Needs update*.
- **Group by** makes a bar, slice or row per value of a field, or per hour, day, week or month of a time.
- **Split by** divides each group by a second field, such as jobs per day by outcome.
- **Measure** counts the rows, or takes the sum, average, lowest, highest or latest of a number, or how many different
  values a field has.
- **Order**, **Show at most** and **Show as** sort the groups, keep the first few and pick the drawing.

The number of flakes needing an update, for one, is Data *Flakes*, the condition *Inputs is Needs update*, and Show as
*Number*.

## Flakes

Each flake's page shows its revision, when it last changed, its oldest input, the last update, its locked inputs with
their ages, and which deployments and caches use it, with **Read now** and **Update**. See [Flakes](/user/flakes/).

## Cache

Each cache's page shows how many targets are built and pushed, each target's state with the paths it still misses, the
cache server's health and size, with **Check now** and **Build all**, and each target's own **Build** and **Push**. See
[Caches](/user/caches/).

## Hosts

![The Hosts page](/assets/screenshots/hosts.png)

The Hosts page lists every machine with its status, tags, NixOS version, when it last switched, its pin, how full its
store is, and what it is waiting on. Search by name glob or `@tag`, or tick hosts, to run one action across them; see
[Fleet runs](/user/fleet/).

Each host's page has the actions at the top: **Check now**, **Build**, **Rebuild and switch**, **Rebuild for next boot**,
**Rebuild and test**, **Dry activate**, **Collect garbage** and **Reboot**. Below them are four tabs:

- **System**: its deployment's drift, findings, details, what a switch would change, its pin, its jobs and events,
  and its generations. See [Deployments](/user/deployments/).
- **Store**: the Nix store's use over time, profiles and garbage collection. See [Hosts](/user/hosts/#the-nix-store).
- **Boot**: the boot loader's entries, with **Boot next** and **Reboot into**. See [Hosts](/user/hosts/#boot-entries).
- **Machine**: its agent's connection, its key, and how it is woken and kept awake.

![A host's Machine tab](/assets/screenshots/machine.png)

Every action that changes a machine asks you to confirm first, and answers with a link to the job it started.

## Jobs

The Jobs page lists every job, evaluations and cache checks among them, newest first, with what started it and its
last line. Each job sits under the job whose end started it, even when that job is older than the newest the page
shows; such a job is dimmed, as it is listed only for the jobs under it. The **Builds** tab lists every finished build. See
[Jobs and builds](/user/jobs-and-builds/).

![The Jobs page](/assets/screenshots/jobs.png)

## Provision

Installs NixOS on a new machine and builds install media. See [Provisioning](/user/provisioning/).

## Accessibility

Every chart X-Nix draws also carries its readings in words that a screen reader reads and the page does not show: a
table of the bars or spans, such as each build's outcome and duration or each owner's jobs by outcome, or for a line its
latest, lowest and highest reading. A status shown only by colour, such as a cache target's name or an input older than
`max_input_age`, has its word beside it for a screen reader, and a button repeated on every row, such as **Build**,
**Roll back** or **Forget**, names its row, such as "Roll back to generation 40".

## Users, Account and Settings

**Users** (admins only) lists who can sign in and every token. **Account** changes your password, turns on a second
factor and makes tokens. **Settings** holds the theme, the server's version, the MCP address for AI clients, and
**Backups**. See [Users and access](/user/users-and-access/) and [Integrations](/user/integrations/#backups).
