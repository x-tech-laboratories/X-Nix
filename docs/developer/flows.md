---
title: Flows
sidebar:
  order: 4
---

How each long-running process in X-Nix moves, from the outside in. File names point at the code that does each step.

## A job's life

Every job, of any kind, moves through the same states. The owner creates the row when it starts the run, and finishes
it when the run's exit status arrives or the start fails, as `succeeded` or `failed`; a job a person stopped ends
`stopped`, and one newer work made stale ends `superseded`. Neither of those two is a failure: the page shows both in
grey, a fleet run skips or retries the host, and a Build all or update a person stopped ends `stopped` too.

![A job's states: running, then succeeded, failed, stopped or superseded](/assets/diagrams/job-states.png)

## Agent connection and login

`src/server/agents/hub.ts`, `src/agent/agent.ts`, `x-app-agent`'s `client` and X-App's `server/agents/hub`.

![Sequence of an agent connecting and logging in to the server](/assets/diagrams/agent-login.png)

## Long runs

A long run is how anything slow survives restarts. `x-app-agent`'s `long_runs` and X-App's `server/runs`; X-Nix's
`src/agent/tasks.ts`, `src/agent/runner.ts`, `src/server/runs.ts`.

![Sequence of a long run from start_run to finish_job](/assets/diagrams/long-runs.png)

The runner never depends on the agent or the server: either can restart, and the next poll continues from
`output_offset`. A run whose process is gone without an `exit` file reads as `lost` and fails the job.

## The poller

`src/server/poller.ts` over X-App's `CyclePoller`. Every owner gets its own timer: `job_poll` while it runs a job, and
otherwise its idle interval, which is the slow resync of what nothing announces (below) or an earlier deadline. A
`soon()` that comes while the same owner's cycle runs would be undone by the cycle poller setting the owner's timer
after the cycle, so `Poller` remembers it and makes it again once the cycle has ended; `on_cycled()` tells its
listeners of every cycle's end, while the cycle still counts as running.

![How the poller schedules each owner's cycle](/assets/diagrams/poller.png)

## Events

What one owner's work changes for another is passed on as an event in `src/server/events.ts`: each event has the
owners it concerns cycle `soon()` (or, for a new revision, at once with `refresh()`). A job's end is heard through
`Store.on_job_finished` and passed on once its owner's cycle that saw it has ended (`Poller.on_cycled`), so what that
owner wrote of it (builds, cache entries, the evaluation) is in the store first; a job that ended outside its owner's
cycle, as one a person stopped, has its owner cycle first.

| Event                                    | What cycles                                                                                         |
| ---------------------------------------- | --------------------------------------------------------------------------------------------------- |
| A revision recorded (a read or update that moved the flake, the head watch, a push) | Every deployment and cache naming the flake, at once, asking for an evaluation or a check |
| A deployment's evaluation ends           | That deployment (its build absence) and the caches serving it (pushes, superseding)                 |
| A deployment's build ends                | That deployment (its switch), the caches serving it, every deployment building on the same host or targeting a system it built, and every cache building on that host |
| A switch or rollback ends                | That deployment, and its host, whose collection and reboot wait for switches                        |
| Any job of a cache ends                  | Every deployment it serves or evaluates for                                                         |
| A host's job ends (collection, reboot)   | Every deployment on the host                                                                        |
| Any other job of a deployment ends       | That deployment                                                                                     |
| An agent connects                        | Its host, and every deployment, cache and flake whose work runs there                               |
| An agent reports the switches it pulled  | Every deployment on its host                                                                        |
| A cycle of a deployment changes what later fleet stages wait on (`in_sync` at a revision, `switch_failure` set or cleared, its reading failed) | Every deployment of a later stage following the same flake by itself (`Fleet.later_stages`), whose automatic switch waits on it with `fleet.auto_switch_staged`; heard through `Poller.on_cycled`, and the first cycle after a start counts as a change |
| A config reload                          | Every owner whose settings changed                                                                  |

Each owner's idle timer is the backup for what nothing announces, and turns what it finds into the same events:

| Owner      | Its idle timer                                                                                                          |
| ---------- | ----------------------------------------------------------------------------------------------------------------------- |
| Deployment | `interval` (5 minutes): the probe, which finds a running system changed by hand. Sooner when a hold on it ends at a known time (`deployment/deadlines.ts`): `auto_switch_after` running out, the next maintenance window opening, an earlier fleet stage's `soak` at the waiting switch's revision running out, a failed evaluation or build tried again, the next `build_at`. `eval_interval` stays the slow resync of a deployment whose revisions only an evaluation finds. |
| Flake      | `interval` (1 hour) after the last read: the read that finds a new revision without the GitHub App or a webhook; `input_check_interval` for the inputs outside GitHub; the scheduled updates. |
| Cache      | `interval` (1 hour) after the last check: the check that finds what a garbage collection behind X-Nix's back removed. Sooner when a failed push is tried again. Any other cycle only resolves absences, and checks only when asked (a new revision, Check now, a collection's end). |
| Host       | `interval`: the store and boot probes.                                                                                  |

## A deployment's cycle

`Deployment.cycle()` in `src/server/deployment.ts`, whose header describes the job state machine; its parts are in
`src/server/deployment/`. Cycles of one deployment run one at a time (`serial`).

![A deployment's cycle: jobs, probes and judging the reading](/assets/diagrams/deployment-cycle.png)

### The job state machine

At most one main job (update, build, a switch kind, rollback, collect) runs per deployment, with an evaluation beside it.
Each cycle first thaws what was frozen for a force-started job that has ended and stops what a newer revision superseded ([Superseding](#superseding)), then does the first of these that applies:

| Step | When                                  | Does                                                                        | Module                     |
| ---- | ------------------------------------- | --------------------------------------------------------------------------- | -------------------------- |
| 1    | A main job is running                 | Polls it; confirms or rolls back a guarded switch; judges how it ended. While it is a Build or a waiting switch and the target revision lacks its evaluation, also steps the evaluation beside it. | `deployment/switch_run.ts` |
| 1a   | `evaluation.switch_wait` is set       | A switch building elsewhere first moves build → push → its own run.         | `deployment/switch_wait.ts` |
| 1b   | `evaluation.held_build` is set        | A Build waits for another system build on its host to end.                  | `deployment/held_build.ts` |
| 2    | A daily slot came round               | Starts the daily Build.                                                     | `deployment/daily.ts`      |
| 3    | Otherwise                             | Probes the host, steps the evaluation, takes the target from the target revision's evaluation and judges drift and the switch absence, then starts the Build its system lacks, or else the automatic switch the absence found due. | `deployment/reading.ts`, `deployment/evaluation.ts`, `deployment/targets.ts`, `deployment/absences.ts`, `deployment/switch_absence.ts` |

Every cycle ends by settling `host_deployments` (`settle_host_deployments` in `deployment/host_deployments.ts`): each
switch whose job moved on is marked `activated`, `confirmed`, `rolled_back` or `failed`.

A waiting switch or held Build is a job with no run of its own yet, named by the stored evaluation; it is cleared once
its run starts, or when it fails or is stopped (`stop_before_start`). Force start starts either at once, freezing the
host's other evaluations and builds until it ends (`deployment/force_start.ts`, `force.ts`). Once any job ends, the next
cycle evaluates afresh, unless the target revision's evaluation already succeeded. A switch its watchdog set for the next boot leaves `deferred_switch`, and units that failed in
the kept system leave `units_failed`, each until the running system changes; a failed switch or test leaves
`switch_failure` at its revision until one succeeds.

### Evaluating per revision

`due_for_evaluation()` in `deployment/evaluation.ts`, with `deployment/targets.ts`. A deployment following a declared
flake that is not a local path, pinned or with a revision placed at a commit, evaluates by **absence**
(`revision_driven`): its target revision is the newest revision not abandoned (`Store.latest_revision`), or its pin's
commit (for a tag, the revision the last evaluation at it read), and it is due when the `evaluations` row of that
revision, deployment and `operation_hash` is missing, `running` with a job that is no longer running, or `failed` and
due again (`retry_due`: `retry_interval`, doubled after each counted failure, none after `evaluation_attempts`, 3).
`launch_evaluation` fixes the run at the target's commit (`evaluating_settings`), names the revision on the job and
writes a `running` row; `poll_evaluation` writes how it ended under the revision the metadata read. `fold_cache_check`
writes the row a cache's check found. `align_target` then makes `Evaluation.target`, `target_drv` and `flake_revision`
the target row's, so the table is their source, including when a force push moves the target back to a revision
evaluated before. A new revision needs no timer: the next cycle finds it absent, and `on_updated` in `services.ts` has
every deployment of the flake evaluate at once. `force_eval` (a person, a job's end, a changed running system, a pin)
still evaluates whatever the table says.

Any other deployment (a plain flake reference, a `path:` flake, or a declared flake none of whose revisions is placed
at a commit yet) learns of revisions only by evaluating, so it evaluates every `eval_interval` as a slow resync, after a
failure every `retry_interval`; a declared flake skips it while the flake's own later read finds the revision evaluated
(`flake_unchanged_since`). There is no daily re-evaluation of an unchanged flake any more.

### Automatic switch

`judge_switch()` in `deployment/switch_absence.ts`, called by `assemble()` in `deployment/reading.ts` with the running
system the probe just read; the cycle's step 3 then starts the switch it found due (`launch_auto_switch()`), in the same
cycle, unless the build absence started a Build. It replaces the drift timer (`drift_since_epoch`), the armed
`auto_switch_due` and the per-target `auto_switch_target` of before; `drift_target` and `drift_since_epoch` stay only
for the page and the metrics.

1. **The target.** For a deployment that evaluates per revision, the target revision's successful evaluation, once the
   stored evaluation has taken its system (`switch_target`); for any other, the stored evaluation's target while it
   succeeded. None: nothing is absent.
2. **Where the host stands** (`host_place`). The running system is mapped to the revisions whose successful evaluation
   for this deployment names it (`Store.revisions_running`, those still on the branch first, then by position); the
   host *is at* the first. A system no evaluation names but `flake_system` says the flake built is at the revision it was
   evaluated at, or at none when that revision was never kept. The host runs the target's system (`target`); is at a
   revision placed later than the target (`ahead`: never switched back, and `assemble()` counts it as in sync at the
   target revision: `up_to_date` true with `Reading.ahead`, `in_sync` set, no `drift_status`); is at an earlier one, or at one nothing can be
   compared with (a pin, which is followed whichever side the host is; no revision on either side, as before revisions)
   (`behind`); or runs a system nothing names, or one whose revision is not placed (`unknown`).
3. **The holds**, in this order, each keeping the deployment's `waiting` row of `host_deployments` with its reason and
   adding a message to the reading: `auto_switch` off (none is kept); the evaluation's revision disagreeing with the pin
   or the flake's own read (`revision_refusal`, which asks once); an unknown system while `X_NIX_UNKNOWN_SYSTEM` is
   `hold` (`NixSettings.unknown_system`, passed to each deployment as `unknown_system`); the automatic switch's attempts at this
   system (`deployment/switch_retries.ts`): `Store.automatic_switch_attempts` lists the automatic rows to the system
   that ended `failed`, `rolled_back` or `confirmed` (a confirmed one counts only because the host no longer runs it, so
   it was undone by hand), one a newer revision superseded never, after the later of
   `Evaluation.switch_attempts_from.after_id` (moved to the last row when the target's system changes, which
   `note_attempts_target` notes before anything else is judged, and by Clear) and `Store.last_asked_switch_id` (the last
   switch a person or a fleet run started); with some, the switch waits `retry_at(attempts, since, retry_interval)` (as
   builds do, `since` the later of the last attempt's end and the waiting row's start), and after the third it locks,
   noting an event and `switch_failure` at the target revision once; inputs older
   than `auto_switch_max_input_age`; the system not yet available (`built_where` on a build host, or `held_by_cache`;
   always available without revisions, where the switch builds); `auto_switch_after` counted from the row's
   `available_epoch`, set the first time it was found available to the build's end or the cache entry's check, whichever
   says so; the fleet's freeze; the maintenance windows; `auto_switch_hold` (staged rollout, noted as an event once per
   system); an agent away; another main job running; a collection on the host.
4. **Due.** `launch_auto_switch()` starts the switch with `trigger: "automatic"`, its parent the last attempt's job
   for a retry, else the job that made the system available (else `target_found_by`), building elsewhere first through `wait_for_dependencies()` as any switch does.
   `begin_host_deployment()` (called from `launch`, `record_failed_launch` and `wait_for_dependencies`) turns the
   waiting row into the switch's own. A host that never answered leaves it waiting.

`Fleet.auto_switch_hold()` answers for the deployment through the `auto_switch_hold` callback `services.ts` passes, so
`deployment.ts` never imports the fleet. With `fleet.auto_switch_staged`, a deployment of a later stage waits on every
deployment of an earlier stage that switches automatically, follows the same remote flake and has no pin: each must have
`evaluation.in_sync` at the same `flake_revision` for the fleet's `soak` without reading failed, and none may have
`evaluation.switch_failure` at that revision. The revision, not the store path, is compared, as each host's system
differs. `in_sync` is written when the host runs the target system, which for a deployment that evaluates per revision
is the target revision's, so it means the host is at the target revision.

A held deployment is judged again exactly when it can go, not at its next probe. A wait for an earlier stage's soak
names when the soak ends (`AutoSwitchHold.until_epoch`), which `deployment/deadlines.ts` adds to the deployment's
deadlines, so its timer wakes then. Anything else an earlier stage does that a later one waits on (its switch reaching
`in_sync` at the revision, a `switch_failure` set or cleared, its reading turning failed or back) is an event:
`Events` notes what the stages read of each deployment after each of its cycles and, when that changed, cycles every
deployment `Fleet.later_stages()` names, those of a later stage following the same flake by themselves.

## Build and switch

`Deployment.act()`, then `wait_for_dependencies()`, `advance_build()`, `advance_push()` and `start_switch()` in
`deployment/switch_wait.ts`.

### Where it builds

![Where a build or switch builds, by direct_on and the cache](/assets/diagrams/where-it-builds.png)

### A switch's steps

![A switch's steps from the action through build, push and activation](/assets/diagrams/switch-steps.png)

`switch_wait` lives in the deployment's stored `Evaluation`, so a restart of the server picks up a waiting switch
exactly where it stood. Each poll of the switch job calls `advance_wait()`.

An evaluation that several deployments are due for at once is shared (deployment/evaluation.ts): `launch_evaluation()`
puts the attributes of the other due deployments with the same `pass_key()` (evaluating host and `eval_operation()`
without the attribute) in `EvaluateOperation.also`; the agent evaluates them all in one `nix path-info --derivation`
before its own, its error output under a `shared` marker the server ignores. While that run is followed,
`shared_pass_for()` keeps the others from launching (and `busy()` true), so each then evaluates its own system from the
filled evaluation cache. `evaluated_operation` is saved without `also`.

What a switch activates is tied to the evaluation in three ways:

- Every build, a plain Build included, uses `evaluated_settings()`: a remote flake fixed at `evaluation.flake_revision`,
  so a branch that moves after the evaluation never changes what is built. A cache's build of the deployment gets the
  same fixed flake. `evaluated_system()` (core.ts) answers `evaluation.target` and `target_drv` while that evaluation
  fully succeeded, is of today's `eval_operation()` and fixed a commit: `build_operation()` passes both to the agent,
  which builds `<drv>^*` when its store holds the derivation and asks `cache_url` for the target without evaluating, and
  `known_target()` returns the derivation when the switching host holds it but not the target, so
  `switch_job_operation(…, target, drv)` builds it in its fetch steps and activates the target, as a switch from the
  cache does, with no `nixos-rebuild` evaluation.
- `built_refusal()` lets `advance_push()` and `start_switch()` go on only when the path the build reported is a store
  path equal to the current `evaluation.target`; otherwise `refuse_built()` fails the switch job with both paths, records
  the event and requests an evaluation, before any operation reaches the switching host. `parse_report()` drops a
  reported `target` that is not a store path and fails that target's row.
- `revision_refusal()` compares `evaluation.flake_revision` with the pin when the pin is a full commit, and otherwise with
  the `FlakeReading` of the deployment's flake when that reading's `host` differs from `evaluation.evaluated_on`,
  revision and `last_modified_epoch` both. `action_refusal()` returns it for every switch mode, and
  `consider_auto_switch()` and `launch_auto_switch()` hold on it; on a disagreement `ask_about_revision()` records an
  event, requests an evaluation and has the flake read again, once per disagreement.

A switch building elsewhere skips its build when a cache serving the deployment holds the evaluated system already
(`held_by_cache`, its `cache_entries` row is `present`): it goes to the push step at once, which checks that the
switching host can fetch it, and a switch that finds it there marks the entry `present`.

These checks hold against one misbehaving host only: the hosts named as `eval_agent`, build agents and cache hosts are
as trusted as the machines they build for, and when the same host evaluates and builds, their agreement proves nothing.

## A guarded switch

`src/agent/operations/switch.ts`, `src/agent/watchdog.ts`, `Deployment.tend_switch()`.
The switch prints `@@x-nix-switch <token>` marker lines (`phase …`, `activated`, `awaiting-confirmation`, `refused …`,
`outcome …`) with the run's marker token, which `switch_verdict()` reads, ignoring any line without the job's token
once the run has printed `@@x-nix-markers <token>` (see [marker lines](/developer/agent-protocol/#marker-lines)). In its
confirmation window the watchdog looks for a `rollback` file before a `confirmed` one, so a rollback the health checks
or X-Nix asked for wins over a confirmation that came with it.

![Sequence of a guarded switch between the server, the switch run, the watchdog and the host](/assets/diagrams/guarded-switch.png)

The switch's steps run in this order: the policy's checks, the pre-switch checks, the fetch or build (`fetch_steps`),
the pre-switch checks again, then the gate and the activation side (the next boot, or the watchdog and the
activation). The first pass refuses before a long build; the second, right before the activation side, refuses on what
changed while the build ran, its refusal saying `failed after the build`. Both passes print `phase pre-switch-checks`,
which the server reads as part of the build phase, so a switch stays stoppable through the second pass and an older
server reads it as before. With nothing to fetch or build the checks run once, already right before the activation.
For a nixos-rebuild switch with pre-switch checks, `switch_job_operation()` builds the configuration's toplevel first
(`rebuild_build_steps()`), as it does for a watched or deferrable switch, so the second pass has a build to follow; a
nixos-rebuild that builds elsewhere (`build_host`) or names no configuration builds and activates in one command and
runs its checks once, before it.

Stop on such a switch after `activated` and before `outcome` (`stop_job` in `src/server/runs.ts`, also the fleet's
stop with its jobs) sends `signal_rollback` with the reason `Stopped by <who> after the activation` instead of stopping
the run, whose unit holds the watchdog; the run then ends with the watchdog's outcome. `stop_overdue_rollbacks` stops it
outright once the watchdog's window has passed without one, and a signal that cannot be delivered stops it at once.

The run exits with a failure for every outcome but `confirmed` and `kept`, `unchanged` included, and `judge_switch()`
fails the job for `unchanged` too, so a switch whose checks failed with nothing to roll back never reads as a success,
in its job or in a fleet run, even from an agent that still exits 0 for it.

The watchdog's own states:

![The watchdog's states from waiting for activation to the outcome](/assets/diagrams/watchdog-states.png)

## Flake reads, input checks and Update

`src/server/flake.ts`, `src/server/nixos/commands.ts`, `src/agent/operations/deploy.ts`.

![A flake's cycle: reads, input checks and Update](/assets/diagrams/flake-cycle.png)

### Branch heads through the GitHub App

`src/server/head_watch.ts`, `Flake.take_watched_heads()` in `src/server/flake.ts`.

1. `HeadWatcher` runs on its own timer, every `X_NIX_HEAD_POLL` (`head_poll_seconds`, 10 seconds by default). Without
   an App (`GithubApp.credentials()` null or throwing) or with one installed nowhere, it is off: it hands every flake
   `null`, which leaves each input to the flake's own `git ls-remote` check, and looks again every minute.
2. It collects the branches: each `github:` flake's own (`own_branch`) and each lock input whose remote is on
   github.com and follows a branch or the default branch (`input_branch`; tags and other refs are left to `git
   ls-remote`). `heads_query` turns them into one GraphQL query, one alias per repository (`r0`, `r1`, …) holding one
   alias per branch (`b0`, … for `ref(qualifiedName:)`, `d` for `defaultBranchRef`), every owner, name and ref passed
   as a variable, plus `rateLimit`.
3. The token is an installation token of the installation on the account owning most flakes' own repositories, else
   the first; the list of installations is kept ten minutes.
4. `read_heads` reads each branch's `oid` and `committedDate`; a branch GitHub answered null for (a repository it
   refused, or a missing branch) is handed to the flake as refused.
5. Each flake gets `WatchedHeads`, unless it is still taking the last poll. `take_watched_heads` records which inputs
   GitHub covered and refused, then, serialised with the flake's cycle: a new own-branch head that differs from the
   last read and from `branch_head_read` reads the flake (no read while an update runs), and the input heads go
   through `take_input_heads`, the same path the `git ls-remote` check takes.
6. `take_input_heads` keeps each head in `input_heads` (written only when the head, the locked revision or the source
   changed, with `moved_epoch` from when it first passed the lock), then starts an update of only the inputs taken at
   once (`takes_at_once`) that moved and are not in `input_heads_tried`, unless an update runs or the fleet is
   frozen. `update_operation(settings, attributes, inputs)` passes the names as `inputs`, which the agent appends to
   `nix flake update` after checking each is an input's name.

   Pending moves: `pending_moves()` is every input taken at once whose noted head in `input_heads` is past its locked
   revision, so it clears only once a read finds the lock at the head, after a landed update. `start_update` adds
   every pending move to the inputs it names (one naming none updates every input), and `launch` records the heads
   it carried in `input_heads_tried` (`carry`), so the head watch and input check start for a head once. `ended`
   calls `landed` after a direct push or write, and `read_merged` after the pull request merges, which resets
   `pending_retry.failures`. A failed, stopped or held update, an update that could not start, and a pull request
   closed by X-Nix or a person call `put_back`, which sets `pending_retry`: after a failure `epoch` is now plus
   `interval × 2^(failures − 1)`, at most `pending_retry_cap_in_seconds` (a day), and the cycle's `retry_pending`
   starts an update of the pending moves once it is due and the fleet is not frozen; after a person's stop or close
   `epoch` is null and the moves wait for the next update. `idle_interval` wakes the flake for the retry.

   With `wait_for_cache`, `take_input_heads` first calls `judge_caches`, which asks `FlakeGithub.workflow_runs`
   (`GithubApp.workflow_runs`: the REST Actions runs on the head, with the App's token, else anonymously) at most every
   `cache_check_interval_in_seconds` per input, and keeps a `CacheWait` per input in `cache_waits` (`waiting`,
   `running`, `failed` or `ready`, for one head). `held_inputs` are the inputs taken at once past their lock at a head
   not `ready`; `pending_moves` leaves them out, `take_input_heads` does not start for them, and `start_update` and
   `launch_scheduled` drop them from the inputs they name, naming every other root input instead of none when any is
   held, so no update carries them. `update_plan` builds what every update names: with `wait_for_cache`, each input
   it covers whose head past its lock was found `ready` is pinned at that head (`pins`, a `pin_reference` from
   nixos/flake.ts, which the agent passes as `--override-input`, as the remote may have moved on since), and every
   other one it covers (held, at its lock when last seen, or with no reference fixing it at a commit) is left out,
   so an update naming no input names every other root input instead. An unchecked local checkout's update that pins
   goes through `local_update` with no attributes to check, as an agent policy refuses `--override-input` in a
   program it runs. Grace runs from the head's `seen_epoch`, `max_wait` from its `moved_epoch`; once either ran out the
   head is judged again at once. `Flake.reading_view` adds a message per held input, and `input_heads` a `held`.
7. The cycle's `check_inputs` asks with `git ls-remote` the watched inputs GitHub did not cover, every
   `input_check_interval`, and the refused ones every five minutes (`refused_checked_epoch`).
8. Inputs not taken at once wait: `inputs_update_due_epoch` is `inputs_updated_epoch` (or the earliest `moved_epoch`)
   plus `update_every`, and the cycle's `update_moved_inputs` updates them together, only those. With `update_at` set
   the daily update takes them instead.
9. Back-off: a failed query waits `interval × 2^failures`, at most 15 minutes, or what GitHub said (`retry-after`, or
   `x-ratelimit-reset` with none left); a good answer with fewer than ten points left waits for `rateLimit.resetAt`.
   After six intervals, at least five minutes, without a good answer, every flake is handed `null` again.

`HeadWatcher.view()` is the server's watch state (`HeadWatchView`), and `Flake.input_heads()` each input's latest head
with its pace and due time; both are on the flake's view.

## Superseding

`supersede.ts` holds the one rule set; `deployment/superseding.ts` (`supersede_jobs`) and `Cache.supersede_jobs()`
apply it to their own running jobs at the start of every cycle, and a deployment once more after polling its main job.
Nothing is remembered between cycles but the `max_supersede_delay` chains: what the new revision's evaluations say is
read from the `evaluations` table each time. When an update or a read moves a flake, the revision event
(`Events.revision_recorded`) has every deployment and cache naming it ask for an evaluation or check and cycle at once.

1. **R2.** A deployment judges against its target revision (`target_revision`), a cache against the newest revision on
   its flake's branch (`Store.latest_revision`). Nothing is judged without `cancel_superseded`, for a pinned deployment,
   or for one that does not evaluate per revision.
2. **Older.** A job is older than R2 (`stale`) when the revision it works on (`revision_of`: its `revision_id`, else
   the `?rev=` its command is pinned at) is placed earlier on the branch or abandoned. A job following the branch's
   head whose revision is not known yet, such as a cache's check before it has read the flake, is older when it started
   before R2 was seen (`seen_epoch`).
3. **Evaluations** (`evaluation_verdict`): a deployment's evaluation or a cache's check that is older is stopped at
   once; a deployment's `running` row in `evaluations` is deleted and the target evaluated in the same cycle.
4. **Builds and pushes** (`build_verdict`): the store paths a job makes are its `system_builds` rows (for a
   deployment's Build of a system built before, the system its revision's evaluation names) or a push's `pushing`
   cache entries. It runs on, the history saying why once (`Job #… runs on: …`), when the paths are not known, when a
   running switch waits on it (`switch_wait.step_job_id`), when an evaluation of R2 failed, when a path is named by no
   evaluation (a cache's own target), or while any deployment still targets a path. It waits, saying nothing, while the
   target evaluation of any deployment needing a path (one whose evaluation names it, the deployment owning the Build,
   the deployments a cache serves) is missing or running. Otherwise it is stopped.
5. **Switches** (`switch_verdict`): only a switch an automatic switch or a fleet run started is judged, while it is
   still in its `switch_wait` (building or waiting on the cache, its own run not started), or while its own run is
   still in its build phase (`still_building`: the run printed `phase build` and nothing past `pre-switch-checks` and
   `fetch`, the second pass of the pre-switch checks after the build included). It waits for the deployment's target evaluation, runs on when that failed or names the system the switch
   takes (its revision's system, else its host deployment's), and is stopped otherwise. A waiting switch's build is
   then judged by step 4. A running switch is stopped through its agent (`stop_building_switch`): `stop_switch` takes
   the switch's gate, and only once the agent agreed is its run stopped; an agent that refuses, as the switch has taken
   its gate, leaves it running, noted in the history. A switch whose run printed no build phase (an older agent) or has
   gone past it, and every switch a person asked for, is never stopped. While a switch waits, `align_target` leaves the
   stored target alone, so the build is checked against the system the switch was started for.
6. **Chains** (`chain_verdict`, `note_stopped`): a job a verdict stops is stopped only while its kind's chain for the
   flake (`supersede_chains`) is younger than its owner's `max_supersede_delay`, counted from when the chain's first
   stopped job started; a job starting that long after the last stop starts a chain afresh. The job judged once the
   chain reached it runs to its end, noted in the history, and is kept as the chain's `kept_job_id` with its revision.
   A kept Build, or build-target (a Build all's children among them), makes its revision the target of every deployment with `auto_switch` whose
   evaluation of it names a system the kept job builds, until the host runs that revision or a later one, the build
   fails or the automatic switch to it locks (`landing_revision` in `deployment/targets.ts`); then the deployment
   catches up with the newest.
7. **Stopping** (`stop_superseded`, `end_superseded`): the run is stopped and the job ends `superseded` with "Superseded by
   revision …", naming the revision in `jobs.superseded_by_revision_id`; a job whose run is still starting, or ended
   before the stop reached it, is left alone. A waiting switch is ended without a run to stop, its `switch_wait`
   cleared. A stopped Build's `running` rows are deleted, and a stopped push's entries become `unknown`. Nothing starts
   a stopped job again: the new revision's build and push absences start what it lacks. A fleet run tries a superseded
   job's host again (see [fleet runs](#fleet-runs)), and an automatic switch that was superseded is not an attempt.

**Why a stopped switch never leaves a half-activated host.** The agent's switch (`agent/operations/switch.ts`) prints
`phase build` first, runs its policy checks, pre-switch checks, fetch or build and the pre-switch checks again, none of
which changes what the host runs, and then, before it sets anything for the next boot, starts its watchdog or
activates, takes its gate: the file
`x-nix-switch-<marker token>.gate` in the switch folders, made with `O_EXCL`. `stop_switch` makes the same file with the
stop's reason. Exactly one of the two makes it; the other reads it. A stop that made it first keeps the switch from
going past the gate: the switch prints `refused <reason>` and returns, whether the server's stop of its run came first
or not. A switch that made it first answers every later `stop_switch` with status 1, so the server leaves it running.
The server reads the output only to decide whether to ask; the gate alone decides, so output read late never lets a
stop land halfway.

An evaluation runs beside a deployment's Build, waiting switch or switch still in its build phase whenever an evaluation runs or the target revision's
evaluation is absent (`Deployment.evaluates_beside`), whatever `cancel_superseded` says. A deployment whose cache's
check evaluates for it (`cache` set, no pin) evaluates on its own while that cache runs anything but a check and its
target lacks an evaluation (`DeploymentCore.evaluating_cache`), so a cache's build waiting on the new revision's
evaluation never waits on the check it holds up.

## Push webhook

`src/server/webhook.ts`, X-App's `server/forge_webhook`.

![How the push webhook checks a delivery and what it refreshes](/assets/diagrams/push-webhook.png)

### An update that builds before it lands

`Flake`'s Update builds section in `src/server/flake.ts`, `candidate_builder` in `src/server/deployment/jobs.ts`.

With `check_update` `build` on a flake that pushes to GitHub (`builds_candidate`) and at least one deployment naming it
(`candidate_builders`, from `services.ts`), `update_request` asks `update_operation(…, candidate = true)`: the
`github_update` carries `candidate: { branch: "x-nix/flake-update" }` beside a check that still says `build: true`, so
an older agent, which ignores `candidate`, builds inside the update and lands as before, and its job ends with its run.

1. A newer agent evaluates, commits and force-pushes the commit to the candidate branch (with a pull request, as its
   head, not set to merge, an auto-merge on it turned off first) and prints `Candidate <commit> on <branch>`.
2. `poll_job` follows the run with `goes_on`: when the run succeeded and its output names a candidate (`candidate_of`),
   `follow`'s sink calls `store.detach_run` instead of `finish_job`, so the update job stays running with `run_id` null.
   `begin_builds` keeps `update_builds` in `FlakeState` (job, commit, branch, deployment ids, `lands` when no pull
   request was opened); a server that lost it rebuilds it from the output and the children.
3. While the update runs, `running_job()` answers it, so no other update starts, no input check starts one, and the
   pull request is not tended. Each cycle `step_builds`:
   - follows each running child (`follow_job`, a Build with `build_translation` for its live progress); an ended Build
     calls the builder's `ended`, which notes the built store path in `system_builds` on its host, writes what a cache's
     build reported into the cache's entries, and has the serving caches reconcile;
   - unless stopped or the fleet is frozen, starts the Build of each deployment without one (`start_builds`): on the
     host `d.agent_for("build")` picks, highest `build_priority` first, one per host per step and only when
     `build_host_gate` finds a slot free there for it, held through the gate while it launches. The child is a `build` job owned by the flake, with the
     update as `parent_job_id`, the deployment id as `target`, the update's trigger, and the deployment's build at the
     candidate (`candidate_build_operation`: its cache's `cache_build` with the flake fixed at the commit, which pushes,
     else its own `build` with `root_link` suffixed `.update`). A deployment whose flake cannot be fixed at a commit,
     or whose run could not start, gets a failed child;
   - once nothing runs and no deployment waits, ends: stopped, or failed naming every deployment whose Build did not
     pass; or, all passed, with a pull request ends succeeded, and without one starts a `land` child (`land_operation`,
     the `github_land` on the flake's host, with the App's token on stdin when it pushes through the App) and ends once
     it does, as it ended.
4. `end_builds` finishes the job and runs the same end as any update (`ended`): `last_update`, the flake's read, and
   `on_updated` when it moved. A pull request is watched; once the Builds failed it is watched `held`, and
   `tend_pull_request_operation(…, held)` sends `merge: null`, so it is looked after but never set to merge. One whose
   Builds passed is tended at once, which sets it to merge.

`Flake.stop_before_start` (through `POST /api/jobs/:id/stop`) stops such an update: it notes who stopped it, stops its
running children and starts no more, and the update ends `stopped`, "Stopped by …", on the step that finds none running.
Nothing supersedes the Builds: they are not any deployment's or cache's jobs, and no newer update starts while they run.

## Cache check and Build all

`src/server/cache.ts`, `src/server/nixos/attic.ts`, `src/agent/operations/cache.ts`.

![A cache's cycle, cache_check on the cache host and Build all](/assets/diagrams/cache-cycle.png)

Every check, build and push writes the cache's entries and the systems found in its host's store
(`learn_from_report` in `store_paths.ts`), and then resolves the cache's absences (below). A cycle with no job running
resolves them before it checks; Collect now marks every entry `unknown` and checks at once.

Build all (a person's, or the daily one at `build_at`, skipped while the fleet is frozen) is a parent job with no run:
`start_build_all` keeps a `build-all` job with `run_id` null and remembers it in the cache's memory (`build_all`: its
job, the targets skipped, who stopped it), so a restart carries it on. While it runs, `running_job()` answers it before
its children, so the cache starts no check, push or other build, and every cycle takes it one step
(`step_build_all`):

1. Follow each running child (`poll_job`, as any Build of one target: its rows, entries, `system_builds` and build
   history are written as it ends).
2. Skip each target not yet started whose known store path (`known_path`: the target system of a served deployment
   naming it, else the last check's row) has a `present` entry, noting it in the parent's output.
3. Start the next targets (`start_children`): on each of the cache's hosts that is connected (else the one it would
   wake) with no running child of this Build all and a slot free (`build_host_gate`), one `build-target` job,
   highest `build_priority` first, running `build_operation`, with the parent as `parent_job_id` and the parent's trigger. A target whose path
   another job is building waits; one whose run could not start is kept as a failed child; an unreachable host starts
   nothing until a later step.
4. Once no child runs and every target is started or skipped (or a person stopped it), `finish_parent` ends it:
   succeeded when no target failed, else failed with `N of M targets failed: …`; the per-target results go to
   `CacheReading.build_all` with each child's `job_id`, and the cache resolves its absences.

Superseding judges each running job with a run (`supersede_jobs`), so each child alone; the parent, having no run, is
never judged. A superseded child counts as `superseded`, which does not fail the parent. Stopping the parent
(`Cache.stop_before_start`, through `POST /api/jobs/:id/stop`) stops its running children and starts no more; it ends
on the step that finds none running. A `build-all` with a run, started by an older server as one `cache_build_all`
(nix-eval-jobs) run, is followed and finished as before (`finish_build_all`); the agent keeps that operation for such
servers.

## Building and pushing per store path

`src/server/store_paths.ts`, `src/server/deployment/absences.ts`, `Cache.resolve_absences()` in `src/server/cache.ts`.

1. **Build.** After its probe and evaluation step, a deployment that evaluates per revision takes its target revision's
   successful evaluation (`target_system`) and looks for its store path: built on one of its build hosts
   (`build_hosts`, as `direct_on` says) in `system_builds`, held by a serving cache (`serving_caches`) in
   `cache_entries`, or running on its own host when that host builds its own system, which is written as built. When it
   is none of these, `build_absence` says why it waits (the path builds anywhere, the last attempts failed and
   `retry_due` says not yet, the fleet is frozen, another job runs, the evaluation is due, or `build_host_gate` names
   another system build on the host) or `resolve_build_absence` starts a Build (trigger `revision`, parent the
   evaluation's job). `launch` writes its `running` row; `record_builds` writes how it ended, and the serving caches
   reconcile at once.
2. **Push.** `Cache.resolve_absences` runs after each job of the cache ends, before each check and when a serving
   deployment's build ends. It wants the target system of every deployment it serves and each of its own targets as
   its last check named them. For the first it lacks (no `present` entry, no push running), when one of its hosts built
   it, it pushes from that host (trigger `revision`) unless `retry_push` is off, writing `pushing`; after failed pushes
   it waits `push_retry_in_seconds` (15 minutes), doubling, up to three. A push that fails counts as a failed attempt
   even when its report says what the cache lacks, and a check or push that finds the path gone from its host's store
   (`built 0`) forgets that host's build, so the cache builds it again rather than pushing from a host that lacks it.
   A build that follows the branch's head and makes another store path than the one its check named ends that path's
   row as failed, not built.
3. **The cache's own build.** With `build_pending`, a target no served deployment builds that is built nowhere it
   pushes from, is not building anywhere, and whose host has no other system build, is built (`build-target`, trigger
   `revision`) with the same back-off, unless the fleet is frozen.

`build_at`, Build all and a person's Build still run beside these; their ends write the same rows.

## Fleet runs

`src/server/fleet.ts`. Every running run is advanced every five seconds by `Fleet.advance()`, from the stored JSON.

![A fleet run's states: running, then succeeded, failed or stopped](/assets/diagrams/fleet-run-states.png)

![One host's states in a fleet run](/assets/diagrams/fleet-host-states.png)

![What the fleet runner does every 5 seconds](/assets/diagrams/fleet-run-cycle.png)

A host whose job ended `stopped` is `skipped`, and a run with a skipped host and none failed ends `stopped`. A host
whose job ended `superseded` goes back to `queued` with the job appended to
`FleetHost.superseded_jobs` (`retry_superseded`). It starts again, through `Deployment.act()` with the last superseded
job as `parent_job_id`, once its deployment's `Evaluation.flake_revision` is no longer that job's revision, or
`sync_timeout` after it was superseded (`retry_ready`); until then it keeps its stage unfinished, so a staged run's next
stage waits for it to be verified. The retries are bounded by `max_supersede_delay`: the run's jobs belong to the
flake's supersede chain like any other, so once a kind of job has been superseded for that long, the next runs to its
end. The diagrams above predate the retry, which is a `running` to `queued` edge.

## Wake-on-LAN

`AgentPool.start_when_awake()` in `src/server/agents/agent.ts`, `src/server/agents/wake.ts`.

![Sequence of waking a sleeping host before a run](/assets/diagrams/wake-on-lan.png)

`kept_awake` makes the run hold `systemd-inhibit --what=sleep cat` reading a pipe only the run holds, so the
inhibitor ends when the run ends, however it ends.

## Pull mode

`src/agent/pull.ts`, `src/server/pull_reports.ts`.

![Pull mode: how an agent switches itself while the server is unreachable](/assets/diagrams/pull-mode.png)

## Provisioning an install

`src/server/provisioning.ts`, `src/agent/operations/provision.ts`.

![Sequence of provisioning an install with nixos-anywhere](/assets/diagrams/provisioning.png)

## Overdue jobs

`src/server/overdue.ts`.

![How overdue jobs are found and notified once](/assets/diagrams/overdue-jobs.png)

While a job is overdue, the owner's reading also carries a warning naming what the job waits on.
