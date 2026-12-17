---
title: Fleet runs
sidebar:
  order: 9
---

The Hosts page runs Build, Switch or Reboot across many deployments at once.

## Upgrading

Defaults that changed, and the line that keeps the earlier behaviour:

- With `stages` set, `auto_switch_staged` is on, so an automatic switch in a later stage waits for the earlier stages.
  Keep every deployment switching on its own clock with `"auto_switch_staged": false` in `fleet`.

![The Hosts page with a fleet run](/assets/screenshots/hosts.png)

## Picking deployments

Tick them, or search with space-separated terms. Each term is a glob on the id or name, such as `web-*`, or a tag, such
as `@canary`; a deployment matching any term is picked. Tags come from each deployment's `tags`.

Matching is case-sensitive, `*` stands for any run of characters and `?` for one. A selector may be at most 1000
characters and 100 terms long, and a staged run may name at most 100 stages; a longer one is refused.

The Hosts table shows each host's NixOS version, when it last switched, its pin, and whether it waits on a rebuild
(drift) or a sync (an evaluation running or due).

## Running

No more than `parallel` deployments run at once; the page may lower it for one run. Each deployment's part is an
ordinary job, which names the fleet run as its trigger, and the run keeps who started it. The run keeps going if the X-Nix server restarts, and Stop
ends it after the jobs already running. **Stop running jobs** also stops those jobs, as [Stop on a job](/user/jobs-and-builds/#stopping-a-job)
does; their deployments read as skipped, and the run as stopped. So does a run where a person stopped one of its jobs
on the job's own page.

A host whose Build or switch a newer revision [superseded](/user/deployments/#superseded-jobs) is tried again at that
revision within the same run, as one more job that names the stopped one as what started it, once its deployment has
evaluated the new revision (or after `sync_timeout`, should it never). In a staged run its stage is not finished, so the
next does not start, until that try has switched and reads as in sync, or failed, which stops the rollout as any
failure does. Each try takes the revision current when it starts; one superseded again is tried again. A flake that
never stops moving cannot keep a run going for ever: once newer revisions have superseded a kind of job for
`max_supersede_delay` (30 minutes by default), the next one runs to its end.

## Staged rollouts

![A staged switch that stopped at its first failure](/assets/screenshots/fleet-run.png)

A staged rollout goes through its stages in order, each a selector such as `@canary`, with the hosts no stage names in a
last stage. With no stages it goes one host at a time.

A staged switch waits, before the next host starts, for each host to read as in sync against an evaluation made after
the switch. The first failure, drift or `sync_timeout` stops the rollout, and the hosts still queued are skipped.

Once a stage has finished, the run can hold before the next:

- **Soak.** With `soak` set, the finished stage must stay healthy that long. A host whose status turns failed, or a
  switched host that drifts from the flake again, fails the stage and stops the rollout.
- **Approval.** With `approve_stages` on, the next stage waits until the owner presses **Approve next stage** on the
  run's page; the approval is noted in the history of each host of the finished stage.

A run started from the API or MCP may set `soak` and `approve` for itself.

## Staged automatic switches

With `auto_switch_staged`, on by default once `stages` is set, the stages also order switches deployments make by
themselves with `auto_switch`. A deployment of a later stage switches by itself only once every deployment of each
earlier stage that also switches by itself, follows the same remote flake and has no pin runs the same flake revision in
sync, and has for `soak` without its status turning failed. An earlier deployment ahead of that revision, as after a
force push took the newest commits off the branch, counts as in sync at it. The revision is compared rather than the system, since each
host's system differs. The stages are one of the holds an automatic switch reads at its last step, after its system is
available and `auto_switch_after` has passed (see [automatic switch](/user/deployments/#automatic-switch)), so a held
switch shows on the host's Target system section as waiting, with the stage it waits for.

While it waits, its page says "Not switching automatically: …" naming the deployment it waits for, and its history notes
the hold once per system. When one of those earlier deployments failed to switch to that revision, rolled back, or its automatic switch
[locked](/user/deployments/#automatic-switch) after three attempts, the later stages hold until a newer revision
arrives or a switch there succeeds; a person can still switch any of them.
Deployments no stage names, those of the first stage, pinned ones, which switch to their pin rather than to the
revision the earlier stages follow, and local checkouts such as `/etc/nixos`, which each host holds
its own copy of, switch as they would without stages. A switch set for the next boot counts once the host runs it.

## Freezing the fleet

The owner freezes the whole fleet with **Freeze the fleet** in the Fleet runs section of the Hosts page, giving a
reason such as "release week", and lifts it with **Thaw the fleet**. While it is frozen, every page shows a banner
naming who froze it, when and why, and nothing that builds or changes a host starts by itself:

- an automatic switch holds, and its page says "Not switching automatically: the fleet is frozen by …";
- a deployment's scheduled Build, a cache's scheduled Build all and a flake's scheduled update are skipped, noting it in
  their history, and run again at their next slot after the thaw;
- a flake asks no input's remote whether it moved, and a push webhook updates no flake, though it is still read.

People, fleet runs and jobs already running carry on, and so do reads, evaluations and cache checks; stop a running
job on the Jobs page. The freeze outlasts a restart of the server, each deployment's history notes when the fleet was
frozen and thawed, and `x_nix_fleet_frozen` in the [metrics](/user/integrations/#prometheus) is 1 while it lasts. Over the
API it is `POST /api/fleet/freeze` with `{ "frozen": true, "reason": "…" }`, or `set_fleet_freeze` over MCP.

## Settings

The config's `fleet` object:

| Setting        | Default | Meaning                                                          |
| -------------- | ------- | ---------------------------------------------------------------- |
| `parallel`     | `4`     | How many deployments a run acts on at once.                      |
| `stages`       | none    | The stage selectors a staged rollout goes through, such as `["@canary", "@web"]`. |
| `sync_timeout` | `30m`   | How long a staged switch may take to read as in sync.            |
| `soak`           | `0s`    | How long each finished stage must stay healthy before the next starts. |
| `approve_stages` | `false` | Wait for the owner's approval before each next stage.             |
| `auto_switch_staged` | `true` with `stages`, else `false` | Have automatic switches of a later stage wait for the earlier stages to switch and soak. |
| `auto_switch_windows` | none | The [maintenance windows](/user/deployments/#maintenance-windows) of every deployment that names none of its own; none lets it switch at any time. |
| `time_zone` | the server's | The time zone maintenance windows are read in, such as `Europe/Berlin`. |
