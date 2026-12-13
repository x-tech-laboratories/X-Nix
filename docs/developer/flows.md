---
title: Flows
sidebar:
  order: 4
---

How each long-running process in X-Nix moves, from the outside in. File names point at the code that does each step.

## A job's life

Every job, of any kind, moves through the same three states. The owner creates the row when it starts the run, and
finishes it when the run's exit status arrives or the start fails.

![A job's states: running, then succeeded or failed](/assets/diagrams/job-states.png)

## Agent connection and login

`src/server/agents/hub.ts`, `src/agent/agent.ts`, X-Libs `agent/client` and `server/agents/hub`.

![Sequence of an agent connecting and logging in to the server](/assets/diagrams/agent-login.png)

## Long runs

A long run is how anything slow survives restarts. X-Libs `agent/long_runs` and `server/runs`; X-Nix's
`src/agent/tasks.ts`, `src/agent/runner.ts`, `src/server/runs.ts`.

![Sequence of a long run from start_run to finish_job](/assets/diagrams/long-runs.png)

The runner never depends on the agent or the server: either can restart, and the next poll continues from
`output_offset`. A run whose process is gone without an `exit` file reads as `lost` and fails the job.

## The poller

`src/server/poller.ts` over X-Libs' `CyclePoller`. Every owner gets its own timer.

![How the poller schedules each owner's cycle](/assets/diagrams/poller.png)

## A deployment's cycle

`Deployment.cycle()` in `src/server/deployment.ts`, whose header describes the job state machine; its parts are in
`src/server/deployment/`. Cycles of one deployment run one at a time (`serial`).

![A deployment's cycle: jobs, probes and judging the reading](/assets/diagrams/deployment-cycle.png)

### Automatic switch

![How a found drift becomes an automatic switch, or a note saying why not](/assets/diagrams/automatic-switch.png)

`Fleet.auto_switch_hold()` answers for the deployment through the `auto_switch_hold` callback `main.ts` passes, so
`deployment.ts` never imports the fleet. With `fleet.auto_switch_staged`, a deployment of a later stage waits on every
deployment of an earlier stage that switches automatically, follows the same remote flake and has no pin: each must have
`evaluation.in_sync` at the same `flake_revision` for the fleet's `soak` without reading failed, and none may have
`evaluation.switch_failure` at that revision. The revision, not the store path, is compared, as each host's system differs.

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

## Push webhook

`src/server/webhook.ts`, X-Libs `server/forge_webhook`.

![How the push webhook checks a delivery and what it refreshes](/assets/diagrams/push-webhook.png)

## Cache check and Build all

`src/server/cache.ts`, `src/server/nixos/attic.ts`, `src/agent/operations/cache.ts`.

![A cache's cycle, cache_check on the cache host and Build all](/assets/diagrams/cache-cycle.png)

## Fleet runs

`src/server/fleet.ts`. Every running run is advanced every five seconds by `Fleet.advance()`, from the stored JSON.

![A fleet run's states: running, then succeeded, failed or stopped](/assets/diagrams/fleet-run-states.png)

![One host's states in a fleet run](/assets/diagrams/fleet-host-states.png)

![What the fleet runner does every 5 seconds](/assets/diagrams/fleet-run-cycle.png)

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
