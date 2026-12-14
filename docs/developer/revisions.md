---
title: Revision-driven reconciliation
sidebar:
  order: 10
---

**Status: all steps built.** This page is the design X-Nix was moved to; [Flows](/developer/flows/) describes what it
does in detail. [Moving there](#moving-there) lists the steps and how each, as built, differs from this design. The choice behind it is in [decisions](/decisions/#drive-everything-from-flake-revisions).

## The idea

Everything X-Nix should have done follows from one fact: the newest revision of a flake. Once that revision is known,
the ideal state of the whole fleet is known with it:

- every deployment that follows the flake has an evaluation of that revision,
- the system each evaluation names is built,
- every cache that serves the deployment holds that system,
- every host that switches automatically runs that system, or one from a newer revision.

X-Nix keeps that ideal state in the database and compares it with what it has. Each thing missing is an **absence**,
and each absence has exactly one job that resolves it. X-Nix does not poll each owner on its own timer to find out
whether something should happen; it reacts to the events that change either side of the comparison and starts the
jobs for whatever is absent.

```text
flake revision ─▶ evaluation ─▶ system build ─▶ cache entry ─▶ host deployment
 (flake, commit)   (revision,     (store path)    (cache,         (deployment,
                    deployment)                    store path)     revision)
```

## What changes from today

| Today                                                                                       | With revisions                                                                                     |
| ------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| A flake keeps one reading with its current revision; the history of revisions is not kept. | Every revision seen is a row, ordered by the branch's Git history.                                 |
| A deployment keeps one `Evaluation` and evaluates again every `eval_interval`.             | A deployment is evaluated once per revision (and again only when its evaluation operation changes or the last attempt failed). |
| A cache finds unbuilt targets with its own check, on its own cycle.                         | A cache's entries are rows keyed by store path; a missing one is an absence of the revision.       |
| Drift is judged per deployment, and an automatic switch waits `auto_switch_after`.          | A host is behind when its running system belongs to an older revision than the newest it may take. |
| Superseding is a step each owner takes when told the flake moved, with exceptions.          | Every job carries its revision; a newer revision supersedes every job of an older one before its switch's activation. |
| `parent_job_id` records which job's end started a job.                                      | Each job also records the revision and the absence it resolves, so the job tree is the revision's lineage. |

## Where X-Nix is today

Checked against the code on 2026-12-14, before step 1; each gap now says which step closed it.

**Already there.** Several parts of the event-driven model exist, but per owner (flake, deployment, cache, host)
rather than per revision:

- An update that ends well, or a flake read that finds a change, has every deployment and cache naming the flake
  evaluate again and supersede its stale jobs (`on_updated` in `services.ts`).
- A push webhook reads or updates the flake, or makes the deployments it matches evaluate again (`webhook.ts`).
- A new job, or a run that ends, makes its owner cycle at once (`follow_new_jobs`, `RunNudges`).
- A deployment of a declared flake is evaluated once per revision, as soon as the revision is recorded (step 2, below).
- Builds are fixed at the evaluated commit and refused when they make a different store path (`built_refusal`).
- Superseding exists, with `max_supersede_delay` (`supersede.ts`); step 5 makes it one rule set by revision.
- A cache's `build_pending` builds each revision once.
- `parent_job_id` records the job whose end started each job.

**Gaps**, most important first:

1. **Revisions are not kept.** A flake keeps one reading with its current revision and each deployment one evaluated
   revision, both overwritten. A job's revision is recovered by parsing `?rev=` out of its command (`job_revision`).
2. **"Older" has no meaning.** Drift is the running system differing from the target, so after a force push the
   server can switch a host backwards. Only pull mode checks Git ancestry (`merge-base --is-ancestor` in
   `src/agent/pull.ts`). *Step 4 closes this: a host is behind only when it is at a revision placed earlier on the
   branch, and one ahead is never switched back.*
3. **An evaluation does not lead to a build.** Builds start only from an automatic switch once drift has lasted
   `auto_switch_after`, the daily `build_at`, a cache's `build_pending`, a fleet run or a person. A deployment that
   does not switch automatically and is in no cache is never built. *Step 3 closes this: an evaluated revision's
   system is built at once where it is absent.*
4. **Builds are not known per store path.** The `builds` table is keyed by owner and target name, so two deployments,
   or two revisions, with the same system do not share what is built. *Step 3 adds `system_builds`.*
5. **Cache presence is an hourly check of the whole cache**, kept as one reading of target rows, not entries per
   store path. A push happens only in a switch building elsewhere or through `retry_push`, one target per check.
   Caches also evaluate their own target lists apart from the deployments. *Step 3 adds `cache_entries` and pushes
   every absent one; caches still evaluate their own target lists.*
6. **Deploying is timed, not driven by revisions.** Drift must last `auto_switch_after` (30 minutes by default),
   judged on the deployment's 5-minute probe cycle. *Step 4 makes it the switch absence: `auto_switch_after` counts
   from when the target's system became available; the probe cycle still finds the host's running system.*
7. **New revisions are found by polling.** With the GitHub App connected, the head watcher finds a `github:` flake's
   new commit within seconds ([below](#watching-branch-heads)); without it or a webhook the flake is read every hour. A deployment naming a flake
   reference rather than a declared flake, or a `path:` flake, evaluates every `eval_interval` whatever changed, as the
   slow resync that finds its revisions. *Step 6 keeps these as the slow resync only; everything after a revision is
   recorded is driven by events.*
8. **Superseding is a rule set per owner**, with chains kept in memory and exceptions: a switch someone asked for, a
   fleet run's Build and a push are never stopped. It also stops builds whose system did not change. *Step 5 makes it
   one rule set by revision, with its chains in the store; only a switch someone asked for keeps its exception.*
9. **Absences are stored as special states.** `switch_wait`, `held_build`, `superseded_build` (gone in step 5),
   `auto_switch_due` (gone in step 4), `pending_build` (gone in step 3) and the schedule slots each encode something missing, in each owner's own JSON, and a cycle takes
   only the first step that applies, so evaluation → build → push → switch takes several cycles.
10. **The job tree has no revision.** There is no way to list every job of a revision.
11. **Some changes are not announced.** A host's running system changing is seen only by its 5-minute probe, an
    agent reconnecting starts nothing but its pull reports, and a cache's garbage collection is no event. *Step 6 makes
    an agent's connection an event; a system switched by hand and a collection behind X-Nix's back stay with the slow
    resync, as decided.*
12. **A host running a system no revision names** is never switched automatically. The design keeps that as the
    default and adds `X_NIX_UNKNOWN_SYSTEM=replace` (below). *Built in step 4.*

## Entities

Each is a table. Rows are written only by the reconciler and the jobs it starts, never by the page.

### Revision

`flake_revisions (id, flake_id, commit, nar_hash, last_modified_epoch, position, seen_epoch, seen_by_job_id)`

One per commit of the branch a flake follows (or the commit a pin names). A revision changes only when the flake's
source changes, and since `flake.lock` is part of that source, an update of an input is a new revision too. A `path:`
flake has no commit; its `nar_hash` is its identity.

Revisions are ordered by the branch's first-parent history: `position` counts commits from the branch's root, so "newer"
means "later on the branch", never "read later" or "a later clock". A revision that is not on the branch (a force push
dropped it) keeps its row but is marked `abandoned` and is never the target of new work.

Two revisions may build exactly the same system for a host, for example when a commit changes only a README. The
evaluation finds this, and everything after it is keyed by the store path, so such a revision costs one evaluation and
nothing else.

### Evaluation

`evaluations (revision_id, deployment_id, operation_hash, state, drv_path, out_path, job_id, error)`

The deployment's toplevel at that revision: the derivation and the store path it builds. Evaluation of a locked flake
is pure, so one success per revision, deployment and operation is final. `operation_hash` covers what else shapes the
evaluation (the attribute, overrides, the evaluating host's Nix), so a config change asks for a new one.

### System build

`system_builds (out_path, drv_path, builder, state, job_id)`

A system is built once per store path wherever the deployment's `direct_on` says, whatever revision or deployment
asked for it. Two hosts that share a system, or two revisions with the same system, share the build.

### Cache entry

`cache_entries (cache_id, out_path, state, job_id, checked_epoch)`

Whether a cache holds the system. `present` is learnt from a push that succeeded or a check of the cache's narinfo;
`absent` from a check or from the cache server's garbage collection.

### Host deployment

`host_deployments (deployment_id, revision_id, out_path, state, job_id, activated_epoch)`

A switch of a deployment to a revision's system, with the states `waiting`, `switching`, `activated`, `confirmed`,
`rolled_back`, `failed`. The host's running system, read by its probe, is mapped back to revisions through
`evaluations.out_path`: the host *runs* revision R when its running system is R's system for that deployment, and
*is at* the newest such revision.

## Absences and the jobs that resolve them

For the target revision `R` of each flake (the newest one on its branch, or the pin's), the reconciler walks this
list for every deployment `D` following it and starts the first job each chain is missing:

| Absence                                                                          | Job started                | Parent job                    |
| -------------------------------------------------------------------------------- | -------------------------- | ----------------------------- |
| No successful evaluation of `(R, D)`                                             | `eval`                     | The job that found `R`        |
| No successful build of the evaluation's `out_path` where `D` builds, and no cache that `D` reads from holds it | `build`                    | The evaluation                |
| A cache serving `D` has no entry for `out_path`                                  | `push` (or the cache's own build when the cache builds) | The build              |
| `D` switches automatically, its host is at a revision older than `R`, and nothing holds the switch | `switch`                   | The push, or the build when no cache is involved |

A host whose running system no revision names (switched by hand from a checkout, or by another tool) is handled as
the server's environment says, through `X_NIX_UNKNOWN_SYSTEM`:

- `hold` (the default): the switch is held with the reason "the running system was not built from this flake", as
  today, until someone switches the host once by hand.
- `replace`: the host counts as behind and gets `R`'s system like any other.

Holds stay what they are today, read at the last step only: a pin, a maintenance window, the fleet freeze, a staged
rollout's earlier stage still soaking, `auto_switch_after`. A held switch is an absence that is known and waiting,
shown with the reason that holds it, not a job.

A failed job leaves its absence in place with a back-off (`retry_interval`), so a broken revision is retried a few
times and then shown as failed at that revision until a newer one arrives.

## Events

The reconciler runs for a flake whenever something changes either side of its comparison, at once and one run at a
time per flake (later events during a run fold into one more run):

| Event                                                        | What it changes                                    |
| ------------------------------------------------------------ | -------------------------------------------------- |
| The head query, an update job's end or a flake read finds a new commit | A new revision; the target revision moves. |
| Any job of the chain ends                                    | An absence resolved, or failed.                    |
| A host's probe reads a different running system, or its agent connects | Which revision the host is at.            |
| A cache check or the cache server's garbage collection       | Cache entries present or absent.                   |
| A config reload, a pin set or cleared, a freeze or window that ends | Which revision is the target; what holds a switch. |

### Watching branch heads

New revisions are found by asking GitHub, not by waiting for a webhook, since X-Nix's server is often reachable only
on a private network. Every 10 seconds (`X_NIX_HEAD_POLL`) the server sends **one** GraphQL query to
`https://api.github.com/graphql` that asks, through one alias per repository, for the head commit (`oid`,
`committedDate`) of every branch it follows: each flake's own branch and the branch of every input (an input locked to
a commit is skipped, and an input with no ref follows the repository's `defaultBranchRef`). One query of any number of
repositories costs about one point of the token's 5,000 points an hour, so polling every 10 seconds uses about 360.
The query runs with an installation token of X-Nix's GitHub App (see [decisions](/decisions/#one-github-app-created-and-connected-from-the-page-instead-of-tokens)).

Every input is queried, but how soon a move is taken depends on the input:

| Input                              | When it moves                                                                     |
| ---------------------------------- | --------------------------------------------------------------------------------- |
| Named in `watch_inputs`            | Updated at once: only the inputs that moved are updated (`nix flake update <input>…`), so an upstream input never rides along with a change being landed. |
| Any other                          | Noted ("nixpkgs moved 3 hours ago; updates in 9 hours") and updated with the others every `update_every` (default `1d`, at `update_at` when set). |

So the inputs being worked on (one's own apps, say) land within seconds, while a fast-moving upstream such as nixpkgs
reaches the fleet once a day, and a fleet nobody is developing on is not rebuilt and switched all day long.

When a head moves and is taken:

- **A flake's own branch:** the flake is read at once, which records the new revision and starts its evaluations,
  builds, cache pushes and deployments.
- **An input's branch:** the flake is updated (above); the update lands on the flake's branch (pushed, or through its
  pull request), the next query sees that branch move, and the chain above follows. The move stays pending until
  such an update lands: each update carries every pending move, and one that fails, is stopped, is held by a failed
  Build or whose pull request closes unmerged leaves its moves pending, tried again with the next move or after a
  back-off that starts at `interval` and doubles to at most a day (a person's stop or close waits for the next update).

An input outside GitHub keeps today's `git ls-remote` check every `input_check_interval`. When the query fails or the
token runs out of points, the server backs off and the slow resync still finds the move. This part is built: `src/server/head_watch.ts`, described in the
[flows](/developer/flows/#branch-heads-through-the-github-app).

Polling stays only for facts nothing announces: the flake's branch moving without a webhook, a host switched by hand,
a cache emptied behind X-Nix's back. Each is read on a slow timer, and a difference it finds is an event like any
other. A job's run is still followed by offset as today ([long runs](/developer/flows/#long-runs)); its end is the
event.

## Superseding

Because every job knows its revision, superseding needs no per-owner rules. When the target revision of a flake moves
from `R1` to `R2`:

1. Every running evaluation of a revision older than `R2` is stopped.
2. Every running build or push is kept until `R2`'s evaluation for the same deployment ends; it is stopped then only
   if `R2` builds a different system, so a build of an unchanged system is never thrown away. A build several
   deployments share is stopped only when none of them still needs it.
3. Every waiting or building switch of an older revision is stopped. A switch past its pre-switch checks, which run
   before its build and again after it (its activation has begun), is never stopped; it ends, and the host is then simply behind `R2`.
4. The stopped jobs end as "Superseded by revision …", which nothing reads as a failure, and their absences move to
   `R2`.

`max_supersede_delay` stays as the guard against a flake that moves faster than it builds: once the chain of a
deployment has been superseded for that long, the running build is left to finish and its system is deployed, then the
deployment catches up.

## The job tree

Every job row gains `revision_id` and `absence` (`eval`, `build`, `push`, `switch`). `parent_job_id` stays the job
whose end started it. Together they draw the tree the Jobs page shows:

```text
Revision a1b2c3d (fleet-config, main, position 412)
└─ update #9001
   └─ eval desktop #9002 ─▶ /nix/store/…-nixos-system-desktop
      └─ build #9005 on desktop
         ├─ push to cache-main #9007
         │  └─ switch desktop #9010   confirmed
         └─ push to cache-spare #9008
   └─ eval laptop #9003 ─▶ /nix/store/…-nixos-system-laptop
      └─ build #9006 on desktop   (shared by server: same system)
```

A revision's page shows the same tree as a grid: one row per deployment, one column per step, each cell present,
running, absent, held (with why) or failed.

## Moving there

The reconciler can grow beside today's owners, one step at a time, each step shippable on its own:

1. Record revisions: write `flake_revisions` from every flake read, update and webhook, and `revision_id` on every
   job. Nothing else changes. **Built** (see below).
2. Evaluate per revision: `evaluations` replace the deployment's single `Evaluation` as the source of the target, and
   a new revision starts evaluations at once. `eval_interval` goes. **Built** (see below).
3. Build and cache per store path: `system_builds` and `cache_entries`; the cache's check writes entries rather than
   its own target rows, and Build all becomes the reconciler's build absences. **Built** (see below).
4. Deploy per revision: `host_deployments` and the switch absence replace drift and the automatic-switch steps of the
   deployment's state machine. **Built** (see below).
5. Supersede by revision, as above, replacing `supersede.ts`'s per-owner rules. **Built** (see below).
6. Drop the owners' cycles down to the slow reads that remain. **Built** (see below).

### Step 1 as built

`flake_revisions` and `jobs.revision_id` are in the [data model](/developer/data-model/#flake_revisions); the flake's
page lists its revisions and each job's page names its revision. Where it differs from the design above:

- **Who writes.** A read of the flake (`read`), an update's end or its pull request's merge (`update`, naming the
  update job), the head watcher seeing the flake's branch move (`head_watch`, with GitHub's commit time), a push
  webhook's read (`push`), and every evaluation and cache check (`read`, naming the job). Only declared flakes are
  recorded; a deployment naming a raw flake reference has none.
- **Placing on the branch.** Only a sighting of the branch's head places a revision. An evaluation's or check's
  sighting does not, as one that started before the branch moved reads an older commit, which would look like a
  reset; its revision stays unplaced (`position` null) until the flake's own read places it.
- **Position** grows by GitHub's compare `ahead_by` and is relative to the first revision recorded, not counted from
  the branch's root, so it needs no extra query. `ahead_by` counts every commit a merge brings in, not only the
  first-parent chain; that only spaces positions further apart and keeps them in the branch's order.
- **Fallback.** Without the App, outside GitHub, or when GitHub cannot answer, a new head goes after the largest position
  yet (the order seen), and a commit seen again keeps its place, since a reset cannot be told from a stale read. Nothing
  is then abandoned.
- **Cache jobs.** A cache's Build, Build all and push name the revision its last check read, though they follow the
  branch's head rather than being fixed at it. Superseding now reads a job's revision from `revision_id` (`job_commit`
  in `supersede.ts`), falling back to the `?rev=` in its command; so a cache build started from the new revision's
  check is no longer stopped when the flake's read of that same revision follows.
- `parent_commit` is filled only when GitHub's compare says the head is exactly one commit ahead.
- Abandoned revisions older than the history's retention go once no kept job names them; the rest are kept.

### Step 2 as built

`evaluations` is in the [data model](/developer/data-model/#evaluations), the due rule in the
[flows](/developer/flows/#evaluating-per-revision); the host's system tab lists a deployment's evaluations per
revision, and the flake's revisions count them. Where it differs from the design above:

- **The `Evaluation` document stays.** Drift timing, the switch wait, held and superseded builds, `in_sync` and the
  rest are not per revision and stay in it. Its `target`, `target_drv` and `flake_revision` are written from the same
  result as the row, and `align_target` sets them from the target revision's successful row whenever they disagree, so
  the row is their source; builds and switches still read them from the document.
- **Evaluated at the target's commit.** An evaluation of a deployment following its branch is fixed at its target
  revision's commit (`?rev=`), so it evaluates exactly the revision it lacks, even when the branch moved since. A new
  commit is therefore evaluated once the flake's read, update, head watch or push records it, not when an evaluation
  happens to read the branch's head; without the App or a webhook that is the flake's hourly read.
- **`eval_interval` narrowed, not gone.** It is the slow resync for a deployment naming a plain flake reference or a
  `path:` flake, whose revisions only an evaluation finds, and for a declared flake none of whose revisions is placed at
  a commit yet. The daily re-evaluation of an unchanged flake is gone. The key is still read.
- **Retries.** A failed revision is retried after `retry_interval`, then twice that, and is shown failed after three
  counted attempts until a newer revision arrives or someone asks; a failure whose host never answered is not counted.
  A forced evaluation (a person, a job's end, a changed running system) still runs whatever the table says, and a
  success is never overwritten by a later failure.
- **`operation_hash`** hashes `evaluated_operation` (attribute, nix, the pin's flake reference and `eval_timeout`), not
  the evaluating host, so moving `eval_agent` does not ask for a new evaluation.
- **Shared passes.** A pass's `also` attributes report no result of their own, so each deployment's row comes from its
  own evaluation, which reads what the pass left in nix's cache.
- **Caches.** A cache's check writes the row of each deployment it evaluates for, under the revision the check read and
  the deployment's own operation hash. The cache still evaluates its own target list, and its jobs are still
  superseded at once; both move in step 3.
- **Superseding** (as [decided](/decisions/#drive-everything-from-flake-revisions)). A deployment's running evaluation of an older revision is stopped at once. A Build,
  or an automatic switch still building, waits for the new revision's evaluation, which runs beside it, and is stopped
  then only if the system differs; with the same system, or a failed evaluation, it runs on. `cancel_superseded`, pins,
  a fleet run's Build, a switch someone asked for and `max_supersede_delay` keep their meaning. The rest of step 5 is
  still to come.

### Step 3 as built

`system_builds` and `cache_entries` are in the [data model](/developer/data-model/#system_builds), the absences in the
[flows](/developer/flows/#building-and-pushing-per-store-path); the host's system tab shows the target revision's
builds and cache entries (`GET /api/deployments/:id/target`), and the cache's page its entries with the revisions that
name them (`GET /api/caches/:id/entries`). Where it differs from the design above:

- **Who builds.** A deployment resolves its own build absence: once its target revision's evaluation names a system
  that no host it builds on has built and no cache serving it holds, it starts a Build there at once (trigger
  `revision`, the evaluation as its parent), as its own job, where `direct_on` says, as before. With a building cache
  that Build is the cache's build, which also pushes. It waits, with the reason on the system tab, while the same
  store path builds anywhere, another system builds on its host (the held-build gate), the deployment runs another
  job or its evaluation is due, or the fleet is frozen. Maintenance windows do not hold it. A failed build is retried
  after `retry_interval`, doubling, at most three times per store path and host.
- **Who pushes.** A cache resolves its push absences: the target system of each deployment it serves (one listing the
  deployment's configuration and named by its `cache`, or else serving its `cache_url`) and each of its own targets,
  that it lacks and one of its hosts has built, is pushed from there, one job at a time, after every job it runs ends,
  before each check and as soon as a serving deployment's build ends. `retry_push` (on by default) turns this off,
  where before it pushed one target per check. A failed push waits 15 minutes, doubling, at most three times.
- **`build_pending`** now builds, one target at a time, those of the cache's own targets no deployment builds (an
  installable, or a configuration no deployment names) that are built nowhere it pushes from, with the same back-off,
  instead of starting Build all once per revision; the remembered `pending_build` is gone.
- **`build_at` and Build all** stay as scheduled or manual extras; their results write the same rows, so what they
  build is no longer absent. Since then, Build all is a parent job of one Build per target the cache lacks (see
  [flows](/developer/flows/#cache-check-and-build-all)), so a target that fails fails only its own Build, a target
  the cache holds is skipped by the same entries the absences read, and step 5's rules judge each Build alone.
- **A switch building elsewhere** still goes build → push → activate; when a serving cache's entry says it holds the
  system already, the build is skipped and the push step only checks the switching host can fetch it.
- **Caches still evaluate their own targets.** The check's `TargetRow` reading stays as the cache page's Tracked
  targets, written from the same report as the entries.
- **Collect now** marks the cache's entries `unknown` and starts a check, rather than the cache server's garbage
  collection being an event.
- **Cache superseding by store path.** A cache's running check is stopped at once, as before. A running Build or Build
  all is kept until the new revision's evaluations of the deployments it serves have ended, then stopped only when
  none of the store paths it builds is still any deployment's target; a failed evaluation keeps it. One building a
  path no evaluation names (an installable) runs on, as only the next check learns its new path, and so does every
  build of a cache whose check evaluates the deployments it serves (`cache` set and no pin), since that check waits for
  the build. A stopped build someone asked for starts again from the new revision; one an absence started is left to the
  new revision's absences. A deployment's Build whose system another deployment still targets runs on.
- **No forced evaluation after a job's end** when the target revision is already evaluated, as it would only find the
  same system; a changed running system still asks for one.

### Step 4 as built

`host_deployments` is in the [data model](/developer/data-model/#host_deployments), the switch absence in the
[flows](/developer/flows/#automatic-switch); the host's system tab says under Target system where the host stands
against the target revision and what its automatic switch does, and lists its switches (`GET
/api/deployments/:id/deployments`, and `host` in `GET /api/deployments/:id/target`). Where it differs from the design
above:

- **Who writes.** Every switch kind but a dry activation (`switch`, `boot`, `test`), started automatically, by a person
  or by a fleet run, gets a row when its job is made, and each cycle settles the rows whose job moved on. The
  `activated` state is set from the run's `activated` marker line, so a switch from an agent that prints none goes
  from `switching` straight to how it ended. A pull-mode switch is added when its agent reports it, at the system the
  deployment's evaluation of that revision named, or none when it has no such evaluation. The held automatic switch is
  the deployment's one `waiting` row, made afresh when the target changes and deleted when nothing is absent, so the
  history keeps switches that ran, not every hold.
- **Where the host is.** As designed, through `evaluations.out_path` for the deployment, those revisions still on the
  branch before those abandoned. Two fallbacks keep today's hosts switching: a system no evaluation names but which
  X-Nix saw the flake build (`flake_system`, from before revisions were kept) is at the revision it was evaluated at,
  and with no revision on either side (a revision never kept, or a flake with no revisions) the host counts as behind
  whenever its system differs, as before. A revision not placed on the branch cannot be ordered, so it counts as unknown.
- **Pins.** A pinned deployment switches to its pin whichever side of it the host is: the pin is a person's choice, and
  the rule against switching back is about following the branch.
- **Ahead** is a placed revision later than the target. Since the target is the newest revision still on the branch,
  only an abandoned revision (after a force push) is ahead of an unpinned target.
- **Available** means built on a host the deployment builds on (`system_builds`), or held by a cache serving it
  (`cache_entries`): the build absence's own test. A switch building elsewhere still goes build → push → activate,
  which with the system built is quick; it skips the build when a serving cache holds the system.
- **`auto_switch_after`** counts from the first time the absence found the system available, set to when its build
  ended or its cache entry was learnt; for a deployment whose flake has no revisions, from when the absence was first
  found, as the drift's start was before. The default stays 30 minutes.
- **Once per system.** An automatic switch is not run again to a system it already ran to (any end but being
  superseded), which `auto_switch_target` did before; a switch someone asks for resets nothing, and a newer revision
  with another system starts afresh. *Replaced by retries and a lock, below.*
- **Same cycle.** The switch starts in the cycle that finds it due, after the build absence (which goes first), rather
  than being armed for the next cycle; the holds are read once, there.
- **What stayed.** `drift_target` and `drift_since_epoch` are still written for the page and the metrics, `in_sync`
  still means the host runs the target's system (which with revisions is the target revision's), and
  `switch_failure`, `deferred_switch`, `units_failed`, the guarded switch with its watchdog, rollback and fleet runs
  are unchanged.

### Step 5 as built

The rule set is `supersede.ts`, applied by `deployment/superseding.ts` and `Cache.supersede_jobs()`, described in the
[flows](/developer/flows/#superseding); `supersede_chains` and `jobs.superseded_by_revision_id` are in the
[data model](/developer/data-model/#supersede_chains), and a superseded job's page links the revision that stopped it.
`Evaluation.superseding`, `Evaluation.superseded_build`, the cache's remembered `superseding`, the in-memory
`Supersessions` and the per-owner `supersede()` calls are gone. Where it differs from the design above:

- **Applied by each owner's cycle, without remembered state.** Every cycle of a deployment or cache judges its own
  running jobs against its target revision; `on_updated` only asks for an evaluation or check and a cycle at once. What
  a job waits for is read from the `evaluations` table each time, so a restart loses nothing.
- **Builds.** A build waits for the target evaluation of every deployment needing one of its store paths: those whose
  evaluations name it, the deployment owning it and the deployments a cache serves. A failed one keeps the build, as
  decided; when a later retry of that evaluation succeeds while the build still runs, the build is judged again then. A
  fleet run's Build is no longer exempt; a fleet run tries a superseded host again (see the decisions below).
- **Pushes** are judged like builds, by their `pushing` cache entries; a stopped push's entries become `unknown`.
- **Build all** (since it became a parent of per-target Builds) is never judged itself, having no run; a cache judges
  each of its running jobs with a run, so each Build of a Build all is kept or stopped by its own store path, and the
  Build all goes on with the rest.
- **Switches.** Only a switch an automatic switch or a fleet run started that is still in its `switch_wait` (building,
  or waiting for the cache) is stopped, when the new revision names another system. A switch whose own run started is
  never stopped, because whether its activation began is known only from a marker line read after the fact; stopping
  it could leave the host rolling back. A switch someone asked for keeps its exception. While a switch waits, the
  stored target stays the one it was started for.
- **No restart state.** A stopped Build or cache build is not started again; the new revision's build and push absences
  build and push what it lacks. A Build of a deployment that does not evaluate per revision names no revision and is
  never superseded.
- **`max_supersede_delay`** keeps one chain per flake and job kind in `supersede_chains`, shared by every owner of the
  flake. The kept job's revision is the target of each automatic deployment needing its system until its host runs it
  (`landing_revision`); then the deployment catches up. A deployment that does not switch automatically just moves on.
- **Evaluating beside.** A Build or a waiting switch has the target revision evaluated beside it whenever that
  evaluation is absent, whatever `cancel_superseded` says (it then only never stops anything). A deployment whose
  cache's check evaluates for it evaluates the new revision on its own while that cache runs a build, push or
  collection, so a cache's build no longer waits on a check it holds up; once the target is evaluated and the cache is
  free, its check evaluates for the deployment again.

### Step 6 as built

The events are `src/server/events.ts`, listed with what each cycles and each owner's remaining timer in the
[flows](/developer/flows/#events); the switch's gate is in the [flows](/developer/flows/#superseding). Where it differs
from the design above:

- **No reconciler of its own.** The owners' cycles stay the reconciler: each still resolves its own absences, one step
  per cycle. What the design calls running the reconciler for a flake is each event having the owners it concerns
  cycle soon (`poller.soon()`), which folds events that come close together into one cycle. A job's end is passed on
  only after its owner's cycle that saw it has written its results, and a nudge that comes while an owner's own cycle
  runs is kept, where X-App's cycle poller would have dropped it when it set the owner's timer after the cycle.
- **Timers.** No key was removed and no default changed. A deployment's `interval` is the probe that finds a system
  switched by hand; a flake's `interval` counts from its last read and finds a new revision without the GitHub App or a
  webhook; a cache's `interval` counts from its last check, and a cache's cycle no longer starts a check every time it
  runs, only once that has passed or when asked, so a nudge only pushes and builds. `eval_interval` stays the slow
  resync of a deployment whose revisions only an evaluation finds. An owner held by something that ends at a known time
  (`auto_switch_after`, a maintenance window, a retry's back-off, the next `build_at`) sets its idle timer to wake then
  (`deployment/deadlines.ts`); a cache does the same for a push tried again. The readiness check still judges the
  poller by each owner's `interval`, not by an idle timer shortened for a deadline.
- **A switch on its own host is superseded while it builds.** Agents now print `phase build` first. Its policy checks,
  pre-switch checks, fetch or build and the pre-switch checks' second pass change nothing the host runs, so the whole
  of that phase may be stopped, not only what comes before the pre-switch checks: the agent runs the pre-switch checks
  before the fetch or build, so stopping only before them would have left a switch that builds on its host unstoppable
  for as long as it builds. The agent then runs the same checks again right after the fetch or build, so what changed
  while it ran (a `/boot` that filled up) still refuses the switch, saying the check `failed after the build`; that
  pass prints `phase pre-switch-checks` too, so it stays inside the build phase for every server. Before it
  sets the next boot, starts its watchdog or activates, the switch takes its gate, a file made with `O_EXCL`; the
  server stops such a switch only once the agent's `stop_switch` took the gate first, so a stop either comes before the
  switch changes anything or is refused. A run without the marker (an older agent, or an older server's run with no
  marker token) is never stopped. A `nixos-rebuild switch` with pre-switch checks builds its configuration first, as a
  watched one does, so it is stoppable through its build and both passes. One that builds and activates in one command
  (a `build_host`, or no configuration named, and nothing watching it) runs its checks once and takes its gate before
  that command, so it is stoppable only during its pre-switch checks.
- **What still waits on the slow resync.** A host switched by hand, a flake moved without the App or a webhook, a cache
  collected behind X-Nix's back, a deployment naming a plain flake reference, and an automatic switch held by an earlier
  fleet stage, which is judged again on the deployment's next probe once that stage has switched and soaked.

### An update's check, as built

An update's check used to build every checked attribute inside the update job, one after another on the flake's host,
before it landed. Since the [decision of 2026-12-14](/decisions/#the-update-lands-once-it-evaluates-a-build-check-builds-one-build-per-deployment)
an update by default only evaluates and lands, and the landed revision is built per deployment by the absences above.
With `check_update` `build`, a `github:` flake's update leaves its commit as a candidate and becomes the parent of one
Build per deployment, built where and as that deployment builds (through its cache's build when one builds it), one
system build per host as the build gate allows; it lands, by its pull request or a `land` job, only once all pass. A
candidate's Build writes `system_builds` like any Build, so once the lock lands, a deployment whose landed system is the
one built has its build absence resolved already (`Built on …`). The Builds sit outside superseding: they belong to no
deployment or cache, and no newer update starts while they run. See the [flows](/developer/flows/#an-update-that-builds-before-it-lands).

### Decisions after the steps

The answers to what the steps left open (in [decisions](/decisions/#a-host-ahead-of-its-target-counts-as-in-sync) and after) changed these:

- **Ahead counts as in sync.** `assemble()` judges the switch absence before drift, and a host whose place is
  `ahead` reads `up_to_date` with `Reading.ahead`, gets `in_sync` at the target revision and raises no `drift_status`,
  so `Fleet.auto_switch_hold`, a fleet run's verification and soak, and `Events.stage_moved` all read it as in sync
  with no change of their own. Its `flake_system` is left alone, as it does not run the target's system. A pinned
  deployment never reads `ahead`, and a host on an abandoned revision before the target stays `behind`: neither
  changed.
- **Retries and a lock** replace once per system, in `deployment/switch_retries.ts`. The attempts are derived
  from `host_deployments` rather than kept in a table of their own: the automatic rows to the system after
  `Evaluation.switch_attempts_from.after_id` and after the last switch a person or a fleet run started, so a pruned
  history can only forget attempts, never invent one. `retry_at` and its limit of 3 are the builds' own
  (`store_paths.ts`); `deadlines.ts` wakes the deployment when a retry is due. A lock is a `switch_failure` at the
  target revision for the fleet stages, and Clear (`POST /api/deployments/:id/switch-attempts/clear`, admin) moves
  `after_id` to the last row. A host switched away by hand is found by the next probe; its back-off counts from the
  waiting row that probe makes, so a hand rollback found a day later still waits `retry_interval`.
- **A fleet run retries a superseded host** rather than counting it as skipped, bounded by
  `max_supersede_delay` as every superseded job is (see [flows](/developer/flows/#fleet-runs)).
