---
title: Data model
sidebar:
  order: 3
---

X-Nix keeps everything it learns in one SQLite file, the one the config's `database` names (`x-nix.sqlite` in the
module's `/var/lib/x-nix`). X-App's base server opens it first, for its backups and the change feed; `Store`
(`src/server/store.ts`) opens it again on a connection of its own through `node:sqlite` in WAL mode, and brings its
tables up to date with X-App's counted migrations (owner `x-nix`). The accounts live in a file of their own,
`accounts.db` beside it, which the base app opens, so restoring a backup of the data never changes who can sign in.

What *exists* (hosts, flakes, deployments, caches) is never in the database: it comes from the config file at start.
Rows refer to those things by their config id, which is why the diagram below draws them as one conceptual entity.

## Entity-relationship diagram

No table declares a foreign key; every relation below is kept by the code. Dashed lines are relations through an id
held inside a JSON column.

![Entity-relationship diagram of the X-Nix database tables](/assets/diagrams/data-model.png)

## Tables

### `deployment_state`

Despite its name, this is the state of **every owner**: deployments (by id), flakes (by id), hosts (as
`host:<name>`) and caches (by id). Each row has two JSON columns, written whole by the owner class:

| Owner        | `evaluation` holds                                            | `reading` holds                     |
| ------------ | ------------------------------------------------------------- | ----------------------------------- |
| Deployment   | `Evaluation`: the target store path and the derivation that builds it (`target_drv`), eval and metadata errors and whether the evaluating host never answered (`eval_unreachable`), flake revision, the host that read it (`evaluated_on`) and ages, drift start (shown and counted by the metrics, no longer what arms an automatic switch), handled schedule slots, a pin override, the last package diff, a waiting switch (`switch_wait`), a Build held while its host builds another system (`held_build`), a switch set for the next boot (`deferred_switch`), units that failed in the kept system (`units_failed`), the revision it has run in sync with since when (`in_sync`), the revision its last switch failed at (`switch_failure`), the target an automatic switch was last noted as held for by a fleet stage (`auto_switch_held`), where the automatic switch's attempts at the target's system are counted from and the attempt whose lock was noted (`switch_attempts_from`), the system the flake was last seen to build (`flake_system`), and the operation it last evaluated with (`evaluated_operation`). | `Reading`: status, messages, running/booted system, generation, version, last switch, in sync, ahead of the target (counted as in sync), reboot required. |
| Host         | `HostState`: the last collection seen, the last daily collection slot. | `HostReading`: status, the store reading, the boot entries. |
| Flake        | `FlakeState`: the last update's outcome, the daily slot, the input heads already tried, the last input check error, the watched pull request (`held` once its candidate's Builds failed), and `update_builds` while an update builds its candidate (its job, commit, branch, deployments, whether it lands by a push, who stopped it). | `FlakeReading`: status, messages, revision, ages, locked inputs, the host that read it. |
| Cache        | What the cache remembers between cycles, such as handled slots. | (unused; see `cache_state`)         |

`save_evaluation` and `save_reading` each upsert only their own column, so one never overwrites the other. A document
saved unchanged is not written, and one whose only change is a `checked_epoch` is written without telling the pages,
so a probe that finds nothing new does not make every open page load again. A fleet run saved unchanged is not written
either.

### `cache_state` and `cache_server_state`

A cache's last check (`CacheReading`: status, messages, revision, one `TargetRow` per target, the last Build all) and
what its server's own endpoints answered (`CacheServerReading`: info fields, health, size, byte metrics). The two have
separate statuses, so a down cache server never hides a target that is not built.

### `jobs`

One row per job, whoever owns it. `state` is `running` until it ends, then `succeeded`, `failed`, `stopped` (a person
stopped it, on its page or through a fleet run's Stop, or before it started) or `superseded` (newer work made it stale:
a newer revision, or a person's newer switch taking its place before it started). Only `failed` is a failure;
`error` says why for every ending but `succeeded`. Jobs kept from before `stopped` and `superseded` were states were
moved to them by their `error` when the schema step that added them ran. Its output is in `job_output` (below), and `output_length` is its length in JavaScript
characters. A job holds its output up to `max_job_output_length` (16 MiB); `append_output` cuts the
middle of a longer one at whole lines, counting the cut in `output_cuts`, keeping the first `kept_output_head_length` and the last
`kept_output_tail_length` with `output_cut_line` between, so parsers that read the end still work. `output_offset` says
how many bytes of the run's output file are already copied in, so the next poll asks the agent for the rest; a cut never
changes it. `progress` is the last printed line,
for lists; `live` is the structured build progress (`BuildPlan` counts and tree). `command` is the operation as JSON,
which the job page shows. `parent_job_id` is the job whose end started this one (`LaunchRequest.parent_job_id`), null
for a person, a schedule, a push or a fleet run: a flake update's id reaches the next evaluation and cache check through
`DeploymentCore.eval_cause` and `Cache.check_cause`, a check is the parent of the Build all (`build_pending`) and push
retry it starts, an automatic switch's parent is `Evaluation.target_found_by` (the evaluation, or for a deployment its
cache evaluates the cache job in `CacheReading.checked_by`, that first found its target), a waiting switch is its
build's parent, a cache's Build all is the parent of its one `build-target` job per target, and a flake's update with
`check_update` `build` is the parent of its one `build` per deployment and its `land`. `child_jobs` and
`chain_root` read the chain. A Build all has no run of its own (`run_id` null, `agent` null), as a held Build has
until it starts; its children carry the runs. Such an update starts with a run and loses it once the run left a
candidate (`detach_run`), going on with no run until its Builds and Land end.

Besides `jobs_by_revision` (below), four indexes: `jobs_by_deployment (deployment_id, id)` for each owner's history, `jobs_by_run (run_id)` for a run's
job, a partial index on running jobs, which every cycle asks for, and `jobs_by_parent` on `parent_job_id`.

`target` is the one target of its owner the job acts on, null for a job that acts on its owner as a whole: the
configuration or installable a cache's Build (`build-target`, each Build of a Build all among them) or Push builds or
pushes, or the deployment id a flake's Build of an update's candidate builds, set at its launch (`LaunchRequest.target`). Jobs answered by `GET /api/jobs` and `GET /api/jobs/:id`, and the
children a job lists, carry `for` (`job_for.ts`), which is not stored: the owner's kind (`deployment`, `cache`,
`flake`, `host` or `provision`), its display name as configured now, and for a cache job's target the deployment the
cache serves whose configuration it is, or for a flake's Build the deployment its target names. A fleet run's Build or switch is owned by its deployment, so it needs no target.

`revision_id` is the flake revision (`flake_revisions.id`) the job works on, null when none is known: an evaluation
names the revision its metadata read once it ends (`deployment/evaluation.ts`), and so does a cache's check; a Build,
switch, boot, test, dry activation or closure diff names, at its launch, the revision it is fixed at, the one last
evaluated (`DeploymentCore.evaluated_revision_id`, `launched_revision` in `deployment/jobs.ts`), and a held Build again
when it starts; a cache's Build, Build all (and each of its Builds) and push name the revision the cache's last check read, which they follow
unless the branch moved since; an update names the revision it made once its end, or its pull request's merge, reads
the flake changed; a switch the agent reported from pull mode names the revision it pulled when that is kept. A
rollback, reboot, collection, install or media build names none. `LaunchRequest.revision_id` carries it to
`create_job`, and `set_job_revision` sets it later. Index `jobs_by_revision` on it.

`superseded_by_revision_id` is the newer revision whose arrival stopped the job (`set_superseded_by`, written by
`end_superseded` in `supersede.ts`), null for every job no revision stopped; the job's page links it. It is read apart
from the other columns (`superseded_by`), so `Job` does not carry it.

### `flake_revisions`

Every revision of a declared flake X-Nix has learnt of, one row per `(flake_id, commit)`, written by the
`RevisionRecorder` in `src/server/revisions.ts`:

| Column                 | Holds                                                                                     |
| ---------------------- | ----------------------------------------------------------------------------------------- |
| `commit`               | The locked git commit, or for a flake with none (a `path:` flake, a dirty checkout) its narHash. |
| `nar_hash`, `last_modified_epoch` | From `nix flake metadata`, once a read has given them.                       |
| `committed_epoch`      | When the commit was made: GitHub's `committedDate` from the head watch, else a git flake's `lastModified`. |
| `position`             | Its order on the followed branch, larger being newer; null until a head sighting places it. |
| `parent_commit`        | The commit before it, when GitHub's compare says it is exactly one ahead of the last.    |
| `seen_epoch`, `seen_by`, `seen_by_job_id` | When, by what (`read`, `update`, `head_watch`, `push`) and by which job it was first seen. |
| `abandoned`            | Set once a force push or a reset took it off the branch.                                  |

A revision seen again only fills in the columns still null and keeps who saw it first. A sighting that is the
branch's head (a read of the flake, an update's end, the head watch, a push) places it: with the GitHub App and a
`github:` flake, GitHub's compare (`GithubApp.compare`) of the newest revision on the branch with the new head gives
`ahead_by` and `behind_by`; the head goes `ahead_by` past the merge base, which sits `behind_by` before the newest, and
every revision still on the branch past the merge base is abandoned. Positions count commits relative to the first
revision recorded rather than from the branch's root. Without the App, outside GitHub, or when GitHub cannot answer,
the head goes after the largest position yet, and a commit seen before keeps its place. An evaluation's or check's
sighting never places a revision, since one that started before the branch moved reads an older commit. Index
`flake_revisions_by_position (flake_id, abandoned, position)`.

### `evaluations`

Each deployment's evaluation of each revision, one row per `(revision_id, deployment_id, operation_hash)`, written by
`deployment/evaluation.ts` (see `deployment/targets.ts`):

| Column                  | Holds                                                                                     |
| ----------------------- | ----------------------------------------------------------------------------------------- |
| `revision_id`           | The revision evaluated (`flake_revisions.id`).                                            |
| `deployment_id`         | The deployment it was evaluated for.                                                      |
| `operation_hash`        | The first 16 hex digits of the SHA-256 of `evaluated_operation`: what else shapes the evaluation (attribute, nix, the pin's flake reference, `eval_timeout`), without the commit it is fixed at or a shared pass's `also`. |
| `state`                 | `running`, `succeeded` or `failed`.                                                       |
| `drv_path`, `out_path`  | The toplevel's derivation, when the evaluating host named it, and its store path, once it succeeded. |
| `job_id`                | The job that evaluated it: the deployment's own evaluation, or the check of the cache that evaluates for it. |
| `error`                 | Why it failed.                                                                            |
| `attempts`              | Failed attempts counted towards the retry cap; a failure whose host never answered is not counted. |
| `started_epoch`, `finished_epoch` | When it started and ended.                                                      |

An evaluation of a deployment following a declared remote flake is started at its target revision's commit
(`?rev=`), so a `running` row is written at launch, and its end writes the result under the revision its metadata read.
A deployment naming a `path:` flake gets a row at the end only. A cache's check writes the deployment's row from its
target row, under the revision the check read. A success is final: a later failure or a new start of the same row
leaves it succeeded. A newer revision superseding a running evaluation deletes its `running` row. The deployment's
target is its target revision's `succeeded` row for the current `operation_hash`; `Evaluation.target`,
`target_drv` and `flake_revision` follow it (`align_target`). Pruning a revision deletes its rows, and pruning a job
clears `job_id`. Indexes `evaluations_by_deployment (deployment_id, id)` and `evaluations_by_job (job_id)`.

### `system_builds`

Each system built, being built or failed to build, one row per `(out_path, builder_host)`, written through
`store_paths.ts`, whatever revision or deployment asked for it:

| Column                  | Holds                                                                                     |
| ----------------------- | ----------------------------------------------------------------------------------------- |
| `out_path`              | The system's store path.                                                                  |
| `builder_host`          | The host it was built on, by its agent's name; the server's own for a build the server ran. |
| `drv_path`              | Its derivation, when the evaluation named it.                                             |
| `state`                 | `running`, `succeeded` or `failed`.                                                       |
| `job_id`                | The build job, or the check that found the path in its host's store; null when the job was pruned or the host's probe found it running. |
| `error`                 | Why the last attempt failed.                                                              |
| `attempts`              | Failed attempts since the last success, which the retry back-off counts (`store_path_attempts`, 3). |
| `started_epoch`, `finished_epoch` | When the last attempt started and ended.                                        |

A Build of a deployment, a switch's build and a cache's Build (each of a Build all's among them) write a `running` row for each store path
they start building (a deployment's evaluated system, a cache's targets as its last check named them), and
`record_builds` writes how each ended once the job ends: the reported store paths succeeded or failed, and any row the
job still holds ends as the job did. A cache's check, build or push finding a target in its host's store, and a
deployment whose host runs its target and builds its own system, write a success that leaves an existing one as it is.
A success is final: a later failure or a new start leaves it succeeded. A build a newer revision superseded deletes its
`running` row. Index `system_builds_by_job (job_id)`.

### `cache_entries`

Whether each cache holds each store path's whole closure, one row per `(cache_id, out_path)`:

| Column                  | Holds                                                                                     |
| ----------------------- | ----------------------------------------------------------------------------------------- |
| `cache_id`              | The cache.                                                                                |
| `out_path`              | The store path.                                                                           |
| `state`                 | `present`, `absent`, `pushing`, `failed` (the last push failed) or `unknown` (the cache server's garbage collection ran since it was present or absent). |
| `job_id`                | The check, build or push that learnt it, or the push running now.                        |
| `error`                 | Why the last push failed, while it is `failed`.                                           |
| `attempts`              | Failed pushes since it was last present, which the retry back-off counts.                |
| `checked_epoch`         | When it was learnt.                                                                       |

Every report of a cache's check, Build, Build all or push, and a deployment's Build of its cache's kind, writes the
entry of each target it names (`learn_from_report`): `present` when the cache lacks none of the closure's paths, else
`absent`; a target whose cache could not be asked is left as it was. A push the cache starts writes `pushing`; one that
fails, or ends without a report, writes `failed` or `unknown`. A switch that finds the system in the cache writes
`present` for each cache serving the deployment. Collect now marks every `present` or `absent` entry `unknown` and
starts a check. The cache page's Tracked targets stay the check's `TargetRow` reading, written from the same report.
Index `cache_entries_by_path (out_path)`.

### `host_deployments`

Each switch of a deployment's host to a revision's system that X-Nix ran, learnt of or waits to run, written through
`deployment/host_deployments.ts`, `deployment/switch_absence.ts` and `pull_reports.ts`:

| Column                  | Holds                                                                                     |
| ----------------------- | ----------------------------------------------------------------------------------------- |
| `id`                    | Its number.                                                                               |
| `deployment_id`         | The deployment.                                                                           |
| `revision_id`           | The revision whose system it switches to; null when no kept revision names it.            |
| `out_path`              | The system it switches to; null for a pull-mode switch whose revision no evaluation names. |
| `kind`                  | `switch`, `boot` or `test`; a dry activation is not kept.                                 |
| `trigger`               | What started it: `automatic`, `manual`, a fleet run, `agent pull`.                        |
| `state`                 | `waiting`, `switching`, `activated`, `confirmed`, `rolled_back` or `failed`.              |
| `job_id`                | Its switch job; null while waiting, or once the job was pruned.                           |
| `reason`                | Why a waiting switch is held, or why a switch failed or rolled back.                      |
| `started_epoch`         | When the absence was first found, or the switch started.                                  |
| `available_epoch`       | When its system was first found available, which `auto_switch_after` counts from.         |
| `activated_epoch`, `finished_epoch` | When its marker lines said the new system was active, and when its job ended. |

A deployment has at most one `waiting` row: the automatic switch the switch absence holds, kept while the target stays
the same system and revision, made afresh when it changes, and deleted once nothing is absent. Starting the automatic
switch turns it into the switch's row; every other switch (a person's, a fleet run's) adds a row when its job is made,
`switching`, and each cycle settles the rows whose job moved on: `activated` once the run printed its `activated` marker,
then `confirmed` when the job succeeded, `rolled_back` when its error says the watchdog rolled it back, else `failed`. A
switch an agent ran in pull mode is added `confirmed` or `failed` when it reports. Indexes
`host_deployments_by_deployment (deployment_id, id)` and `host_deployments_by_job (job_id)`.

The automatic switch's attempts at a system are read from these rows, not kept apart: the `automatic` rows to that
`out_path` that ended `failed`, `rolled_back` or `confirmed` after `Evaluation.switch_attempts_from.after_id` and after
the last row a person or a fleet run started (`automatic_switch_attempts`, `last_asked_switch_id`).

### `supersede_chains`

How long newer revisions of each flake have kept stopping each kind of job, one row per `(flake_id, kind)`, written
through `chain_verdict` and `note_stopped` in `supersede.ts`, so a restart of the server neither resets a chain nor
forgets the job it let run to its end:

| Column                  | Holds                                                                                     |
| ----------------------- | ----------------------------------------------------------------------------------------- |
| `flake_id`, `kind`      | The flake and the job kind (`eval`, `check`, `build`, `build-target`, `build-all`, `push`, `switch`, …). |
| `since_epoch`           | When the first job the chain stopped started; null once the chain kept a job, until the next stop. |
| `last_stop_epoch`       | When the chain last stopped a job; a job starting `max_supersede_delay` after it starts a chain afresh. |
| `kept_job_id`           | The job let run to its end once the chain reached `max_supersede_delay`.                  |
| `kept_revision_id`      | That job's revision, which a deployment switching automatically targets until its host runs it (`landing_revision`). |

The chain is shared by every owner of the flake: a deployment's Build and another deployment's Build extend the same
`build` chain, each judged with its own owner's `max_supersede_delay`.

### `job_output`

A job's output as the pieces `append_output` added, each at the character it `start`s at (primary key `(job_id,
start)`), so adding output writes only the new piece. `Store.job` joins them; `job_from` reads from a point on, and
`output_tail` the end, which the overdue note reads. A cut replaces the pieces with one. Pruning a job deletes its pieces.

`JobKind` is one of `eval`, `update`, `build`, `switch`, `boot`, `test`, `dry-activate`, `rollback`, `diff`, `reboot`,
`collect`, `check`, `build-target`, `build-all`, `push`, `next-boot`, `install`, `media`, `land` (a flake's landing of
an update's candidate). Evaluations and checks are
left out of `list_jobs` unless asked for (`evaluations=1`); the page's job lists always ask. With `parents=1` the list
also holds every job a listed job descends from (`parent_job_id`), whatever the filter or limit, marked `context`.

### `events`

The owner's history: status changes, refusals, rollbacks, automatic actions, overdue jobs.

### `builds`

One row per target a build job built or tried, with the Hydra build products read once when it ended. A product with
`size_bytes` set is a regular file inside the store path and may be downloaded. Index `builds_by_owner (owner_id,
target, id)`.

### `fleet_runs`

A whole `FleetRun` as JSON, beside its `state` so running ones are found without parsing. Each `FleetHost` inside holds
its deployment id, stage, state, `job_id` and timing, and `superseded_jobs`: its jobs a newer revision superseded,
each tried again in the run.

### `samples`

Readings kept for charts, one per owner, metric and second, for 180 days (`sample_retention_in_seconds`); each insert
deletes that owner's older rows of the metric. Metrics: `store_used_percent`, `store_used_bytes`, `store_paths`,
`collection_freed_bytes` (hosts) and `cache_size_bytes` (caches). Index `samples_by_metric (metric, epoch)` serves the
fleet-wide charts.

### `sample_hours`

Each hour's `total` and `count` of every owner's metric read on every probe (all but `collection_freed_bytes`), added
to by `add_sample` and kept as long as the samples, so a long period is averaged from a twelfth of the rows.

### `provisioned_agents`

Agent keys X-Nix made during installs. `nix_services` passes them to the hub beside the config's own keys, which win for
the same host.

### `server_state`

The server's own JSON documents that belong to no owner, by `key`: `fleet_freeze` holds the fleet's freeze (`reason`,
`by`, `since_epoch`) while the owner has frozen the fleet, and is deleted when it is thawed.

### Account tables

`account_sessions` and `account_tokens` belong to X-App's `AccountStore`, in `accounts.db` rather
than X-Nix's file; an older X-Nix kept them in its own file, and the base app moves them out once, after a backup.
The owner's password from the password file and tokens declared in the config are not rows; they are merged in at start.
Sessions and tokens store only hashes.

## Reading rows

Every row `store.ts` reads goes through a decoder from `src/server/rows.ts` (`row_decoder`), which names each
column's kind (`integer`, `real`, `text`, `flag`, `nullable(...)`, `one_of(job_kinds)`), so a row that holds something
else fails where it is read, naming the table, the row and the column, rather than as a wrong value later. The JSON
documents the owners keep whole (`evaluation`, `reading`, a fleet run's `run`) are parsed by `stored_document`: one that
does not parse, or is not a JSON object, reads as none with a warning in the server's log, as if it had never been
written, and the owner writes it again on its next cycle; a fleet run that cannot be read is left out of the list. A
build's `products` that do not read as a list of products read as none.

## Retention

`keep_pruning` in `src/server/retention.ts`, started by `nix_services`, runs `prune_history` a minute after the start and every
six hours, in one transaction, with the retention `X_NIX_HISTORY_RETENTION` (default `180d`, `never` turns it off).
Older than the retention it deletes finished fleet runs beyond the newest `kept_fleet_runs`, builds beyond the newest
`kept_per_kind` of each owner's target, finished jobs beyond the newest `kept_per_kind` of each owner's kind, and events
beyond each owner's newest `kept_events_per_owner`. It never deletes a running job, an `install` or `media` job, a job a
remaining build names, or a job any number under a key naming a job (`job_id`, `step_job_id`, `held_build`,
`stopped_jobs`) in a state, a reading, a cache reading, a remaining fleet run or a provisioned agent key points at
(`collect_job_ids`). A pass that deleted jobs then nulls every `parent_job_id` and `flake_revisions.seen_by_job_id`
naming one that is gone. Flake revisions are kept, except abandoned ones first seen before the retention that no kept
job names (`prune_revisions`), after which any `jobs.revision_id` or `jobs.superseded_by_revision_id` naming a revision that is gone is nulled and that
revision's `evaluations` rows are deleted; an `evaluations.job_id` naming a pruned job is nulled. `system_builds`
and `cache_entries` rows learnt before the retention whose store path no kept evaluation names are deleted
(`prune_store_paths`), except a build or push still running; a path still some revision's system stays known, as
forgetting it would build or push it again. Their `job_id` naming a pruned job is nulled. Finished `host_deployments`
before the retention beyond each deployment's newest `kept_per_kind` are deleted (`prune_host_deployments`), never a
waiting or running one; their `job_id` naming a pruned job and `revision_id` naming a pruned revision are nulled.
Samples keep their own retention.

## Migrations

`Store` brings the file up to date with X-App's `migrate` and the steps in `migrations` (`src/server/store.ts`), each run
once, in order and in its own transaction; how far a file got is kept in X-App's `schema_versions` table under the
owner `x-nix`. The first step is the schema as it was before steps were counted, all `IF NOT EXISTS`, so an older file
takes it as a no-op. A change of schema is a new step at the end, never an edit of an old one. JSON documents grow by
adding optional fields: code reading an older document treats a missing field as absent (see
`CacheReading.build_all`).

Space freed by pruning goes back to the disk through X-App's `tidy_database`, which the X-App server runs on the same
file when it opens it and once a day: it vacuums once a tenth of the file is free, then truncates the write-ahead log.

## Files beside the database

| Path beside the database     | Holds                                                                 |
| ---------------------------- | --------------------------------------------------------------------- |
| `x-nix.sqlite` (+ `-wal`, `-shm`) | The database, as the config's `database` names it.               |
| `accounts.db`                | Users, sessions and tokens (X-App's `AccountStore`).                  |
| `backups/`                   | Daily and manual copies, `x-nix-<time>.sqlite`, in the config's `backups_folder`. |
| `agent/`                     | With `localAgent`, the built-in agent's long runs, one folder each (`operation.json`, `out`, `exit`), and `switches/`. |
| `media/`                     | Garbage-collector roots of built install media.                       |
| `github-app.json`, `github-app.pem` | The GitHub App made on the page: its id, slug and address, and its private key, readable only by the server. |

On every agent, `X_NIX_AGENT_STATE_DIR` holds its long-run folders, `pull.json`, the pull-mode switches not yet
reported, `pull.git`, where pull mode fetches a revision to check its signature, and `switches/`, where a guarded
switch's watchdog keeps its folder (`X_NIX_SWITCH_FOLDERS`); one an older agent left in `/tmp` is still found.
