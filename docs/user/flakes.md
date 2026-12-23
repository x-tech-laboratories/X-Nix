---
title: Flakes
sidebar:
  order: 4
---

A flake under `flakes` is read and updated once for every deployment and cache that names it by its id in `flake`.
A deployment can also name a flake reference directly, such as `"flake": "github:you/config"`. That works for
evaluation, build and switch, but the flake gets no page and no Update.

## Upgrading

Defaults that changed, and the line that keeps the earlier behaviour:

- `check_update` is `evaluate`, so an update lands once every system naming the flake evaluates against the new lock,
  and the landed revision is then built per deployment as any new revision is. With `"check_update": "build"` a
  `github:` flake's update lands only once one Build per deployment of its new lock passes (see
  [Building before it lands](#building-before-it-lands)).

![The Flakes page, with a flake's revision and its locked inputs](/assets/screenshots/flake.png)

## Reading

The flake's host reads `nix flake metadata` at once when the head watch or a push says its branch moved, after each
update, and otherwise once `interval` has passed since the last read, which finds a new revision without the GitHub App
or a webhook. The Flakes page shows its revision, when it last
changed, and each locked input with its age. With `max_input_age`, the flake warns once its oldest input is older than
that; a deployment's `auto_switch_max_input_age` also holds its automatic switches at such a lock.

## Revisions

Every commit of a flake X-Nix learns of is kept as a revision: whatever a read finds, what an update made, the head the
[branch-head watch](#branch-heads-on-github) saw, what a push webhook announced, and what an evaluation or a cache's
check read. A flake with no commit, such as a `path:` flake, is kept by the hash of its source instead. The flake's page
lists the newest twenty under **Revisions**:

| Column    | Shows                                                                                                   |
| --------- | ------------------------------------------------------------------------------------------------------- |
| Commit    | The commit, cut short (the whole on hover), marked **Abandoned** once a force push or a reset took it off the branch. |
| Position  | Its order on the branch: larger is newer. A dash for a commit only an evaluation has read so far.       |
| Committed | How long ago it was committed, as GitHub or the flake's `lastModified` says.                           |
| Seen      | How long ago X-Nix first learnt of it.                                                                  |
| Seen by   | What learnt of it first: a read, an update (linking to the update's job), the head watch or a push.     |
| Jobs      | How many kept jobs work on it, linking to the Jobs page showing only those, evaluations and checks among them. |

"Newer" means later on the branch, never "read later". With the [GitHub App](#the-servers-github-app) connected and a
`github:` flake, X-Nix asks GitHub how each new head follows the last one, so a force push or a reset marks the
commits it dropped as abandoned. Without the App, or for a flake outside GitHub, revisions are ordered as they were seen.

Each job's page names the revision it works on: the one an evaluation or check read, the one a build or switch is fixed
at, or the one an update made. Revisions are small and kept for good, except abandoned ones, which go with the
history's retention once no kept job names them. Recording revisions changes nothing yet in what X-Nix does; it is the
first step of [revision-driven reconciliation](/developer/revisions/).

## Update

Update moves every input of the lock to its newest revision, as `nix flake update` does, and runs as a job on the
flake's host:

- **A local checkout**, such as `/etc/nixos`, has its `flake.lock` written in place, under `sudo -n` when
  `require_sudo` is on.
- **A `github:` flake** is cloned, updated, committed with `commit_author` and `commit_message`, and pushed back: over
  HTTPS with a token of the [server's GitHub App](#the-servers-github-app) when it is installed on the repository,
  otherwise over SSH with `push_ssh_key`, github.com's host key then coming from the system's known hosts. If the branch moved while the new
  lock was being checked, the update puts its lock on the branch's new tip and pushes again, up to three times, as long
  as the branch's own `flake.lock` is unchanged; a branch that changed its lock is left to the next update.

With `land_update` set to `pull_request`, a `github:` flake's update pushes its commit to the `x-nix/flake-update` branch
instead and opens a pull request from it to the branch the flake follows, so CI and a reviewer see the new lock before
deployments build it. There is only ever one: a later update replaces that branch and brings the open pull request up to
date, so commit nothing of your own there. The [server's GitHub App](#the-servers-github-app) opens it when it is
installed on the repository; otherwise the flake's own [GitHub App](#a-flakes-own-github-app) does when `github_app_id`
is set, or else the `github.com` token in `access_tokens_file`, which needs permission to write pull requests and contents; the job's
last line links the pull request. With `merge_pull_request` set to `merge`, `squash` or `rebase`, the update also
turns on the pull request's auto-merge with that method, so GitHub merges it once the checks the branch requires pass,
or merges it at once when none are left to wait for. Auto-merge must be allowed in the repository's settings, and the
App or token needs **Contents: Read and write** to merge.

X-Nix then looks after that pull request every cycle until it merges. When the base branch moves past it, as a branch
that must be up to date before merging requires, X-Nix brings its branch up to date, which runs its checks again. Once
its checks fail, or it conflicts with the base branch, X-Nix closes it with a comment saying why, and updates afresh
once `interval` has passed, opening a new one. While a pull request is open, X-Nix looks at least once a minute. Once it
merges, by GitHub's auto-merge or by a person, X-Nix reads the flake at once instead of waiting out `interval`, so every
deployment evaluates and every cache naming the flake checks the merged lock straight away (a cache with
`build_pending` then builds the targets it lacks). Those jobs are [chained](/user/jobs-and-builds/#chains-of-jobs) to the update
that opened the pull request. One closed elsewhere without merging is noted and left alone. Each look asks GitHub's API
a few times, well within an App's or a token's hourly allowance.

Before either writes or pushes the new lock, it is checked: the system of every deployment naming the flake, and every
target of a cache naming the flake, is evaluated against it on the flake's host. A target that fails to evaluate keeps
the lock from landing; the others are still evaluated, so the job names every one that broke. Once the lock lands, its
revision is built as any new revision is: each deployment's system is built on its build host where it is absent and
pushed to the caches serving it (see [Jobs and builds](/user/jobs-and-builds/)). With `check_update` set to `none` the
lock is written unchecked. A check that fails keeps the old lock, pushes nothing, and fails the update with the
attributes that broke. A deployment is checked once its host's name is known, which its first read supplies when it
sets no `configuration`.

### Building before it lands

With `check_update` set to `build`, a `github:` flake's update lands only once the new lock builds for every deployment
naming the flake. The update evaluates the new lock as above, then leaves its commit on the `x-nix/flake-update`
branch as a candidate instead of landing it (with `land_update` set to `pull_request`, that is the pull request's head:
the pull request is opened or brought up to date but not set to merge, and an auto-merge left on it is turned off). The
update job then goes on as the parent of one Build per deployment, each built at the candidate commit the way that
deployment builds: on its build host, by the cache that builds it when one does (which also pushes it), one system build
at a time on each host, so deployments on different hosts build at once. Its page lists every Build under **Led to**,
each named by the deployment it builds and linking to it, and its output says how each ended.

- When every Build passes, the update lands: with `land_update` set to `push`, a **Land** job, also a child of the
  update, puts the candidate's lock on the flake's branch, on its new tip when the branch moved but kept its lock, and
  deletes the candidate branch; with `pull_request`, the pull request is set to merge (with `merge_pull_request`) and
  lands as it merges. What the Builds built counts as built on their hosts, so the landed revision does not build the
  same systems again.
- When a Build fails, only that Build fails; the others go on. The update then fails naming the deployments whose Build
  did not pass, and the lock does not land: it stays on `x-nix/flake-update`, and an open pull request stays open but is
  never set to merge. The next update replaces it.

No other update starts while the Builds run, so nothing supersedes them; stopping the update stops its running Builds
and starts no more. While the fleet is frozen, no further Build starts. A cache's own targets that no deployment builds
are only evaluated. A local checkout has no commit the deployments' build hosts could fetch, so its update builds every
checked system itself, one after another on the flake's host, before it writes the lock.

Any other flake cannot be updated by X-Nix, and the page says so. Once an update ends well, every deployment and cache
naming the flake evaluates afresh, so drift shows at once.

Update runs when you press it, daily at `update_at`, when an input check or the [head watcher](#branch-heads-on-github)
finds an input moved, every `update_every` for the inputs that waited, and on a push to an input's repository through
the [push webhook](/user/integrations/#push-webhook). An update started by an input that moved updates only the inputs
that moved (`nix flake update <input>…`), so an upstream input such as nixpkgs never rides along with a change being
landed; one you start, a daily one and one from the webhook update every input, except an input
[`wait_for_cache`](#waiting-for-caches) has not found ready to move.

The flake warns when updates run by themselves with `check_update` set to `none` while deployments naming it switch
automatically, since nothing then stands between an upstream commit and those hosts. It also notes, without raising its
status, when input checks watch every input and land each update straight on the branch, naming `watch_inputs` and,
for a `github:` flake, `land_update`.

## Input checks

Every `input_check_interval` the flake's host runs `git ls-remote` against each watched input's remote, asking only where
its branch or tag points. That uses Git's own protocol, not a forge's API, so it costs nothing against GitHub's API
rate limit. Once an input's remote points past its locked revision, Update starts at once. The move stays pending
until an update carrying it lands (see [pending moves](#pending-moves)).

Watched: `github:`, `gitlab:`, `sourcehut:`, and `git+https://` or `git+ssh://` inputs. Not watched: `follows`, `path:`,
tarball, registry (`nixpkgs` without a scheme) and commit-pinned inputs.

`watch_inputs` names the inputs to watch, all of them by default. A channel such as `nixos-unstable` moves several times
a day, and each move is an update and a commit; leave it out of `watch_inputs` to move it only with `update_at` or
`update_every`. Set `input_check_interval` to `null` to never check.

## Branch heads on GitHub

With X-Nix's [GitHub App](/user/integrations/#github-app) connected and installed, the server asks GitHub where every
branch it follows points, every `X_NIX_HEAD_POLL` (the module's `headPoll`, 10 seconds by default), in one GraphQL
query: each `github:` flake's own branch and the branch of every GitHub input of every flake's lock. An input locked to
a commit in `flake.nix` is skipped, and one that names no branch follows the repository's default branch. One query
costs about one point of the App token's 5,000 points an hour however many repositories it names, so polling every 10
seconds uses about 360.

When a head moves:

- **The flake's own branch:** the flake is read at once, and every deployment and cache naming it evaluates the new
  revision. This replaces waiting for `interval` or the push webhook.
- **An input taken at once:** one watched by the input check, that is named in `watch_inputs`, or every input when
  `watch_inputs` is not set, as long as `input_check_interval` is not `null`. The flake updates at once, only the
  inputs that moved, with every other move still [pending](#pending-moves). The fleet freeze holds it until the fleet
  thaws.
- **Any other input:** nothing updates now. The page notes that it moved and when, such as "moved 3h ago to
  1a2b3c4d; updates in 9h", and the inputs that waited are updated together, only those, every `update_every` (default
  `1d`), counted from the last such update or from the first move. With `update_at` set, they wait for the daily update
  instead. With `update_every` set to `null` and no `update_at`, they wait for you.

The inputs GitHub answers for are no longer asked with `git ls-remote`. A repository GitHub will not read with the
App's token, such as a public one outside the App's installations, and an input that follows a tag rather than a
branch, are asked anonymously with `git ls-remote` from the flake's host every five minutes instead, never with a
sign-in. Inputs outside GitHub keep the check every `input_check_interval`. A query that fails makes the server wait
twice as long each time, up to 15 minutes, or as long as GitHub's rate limit asks, and after 5 minutes without an
answer the inputs go back to `git ls-remote` until it answers again.

The flake's page shows, for each input, the latest head seen upstream and whether it moved past the locked revision,
and under Details how the branch heads are watched: how often and when last, or why the watcher is off. Without an App
it is off, and flakes check their inputs as described above.


### Pending moves

A move of an input taken at once stays pending until an update carrying it lands: the lock is written or pushed, or
the update's pull request merges. Every update that starts, whatever started it, carries every pending move, so an
update started by one input also takes another whose earlier update never landed. An update that fails, is stopped,
leaves a candidate whose Builds fail (`check_update` `build`), or whose pull request closes without merging leaves its
moves pending:

- After a failure, including X-Nix closing the pull request because its checks failed, the pending moves are tried
  again `interval` later, then after twice that for each failure in a row, at most a day, unless another move starts
  an update sooner. A frozen fleet holds the retry until it thaws.
- After you stop the update or close its pull request, they wait for the next update: another move, the scheduled
  update or one you start.

A move is never tried again just because the head watch or the input check sees it once more, so an update that keeps
failing does not run in a loop. Pending moves are worked out from the last head seen and the lock, and kept with the
retry's count and time in the flake's state, so a restart of the server keeps them.

### Waiting for caches

An input whose repository publishes a Nix binary cache from a GitHub Actions workflow on every push to its branch
takes that workflow 10 to 60 minutes to fill the cache. A move taken at once locks the new commit before then, and the
hosts build its packages themselves, an aarch64 host under emulation for hours. `wait_for_cache` holds such a move
until the cache is published:

```nix
wait_for_cache = {
  workflows = [ "nix-cache.yml" "cross.yml" ];
  max_wait = "6h";
  grace = "10m";
};
```

`workflows` names the workflows whose runs on the input's new commit publish its cache, by file name (or path) or by
the workflow's name. For a move of an input taken at once whose remote is on GitHub, X-Nix asks GitHub for the Actions
runs on the new commit (`GET /repos/{owner}/{repo}/actions/runs?head_sha=`), at most once a minute per input, and
takes the latest run of each named workflow:

- **One is queued or running:** the move is held.
- **All passed** (or were skipped): the move is taken, as without `wait_for_cache`.
- **One failed or was cancelled:** the move stays held, and the flake's history warns once, such as "x-de: cache run
  for 1a2b3c4d5e6f did not pass (cross.yml failure); holding". A later commit that passes is taken.
- **None appeared within `grace`** (default `10m`) of the commit first being seen: the move is taken, as for a
  repository with no such workflow or one whose workflow did not run for that commit. A lookup GitHub refuses counts
  as no run, logged once, so it delays a move by `grace` at most.
- **Held for `max_wait`** (default `6h`) since the input first moved past its lock: the move is taken anyway, with a
  warning.

An input outside GitHub is taken at once. A held move rides along with no other update: an update started by another
input, a retry, the daily update and one you start name every other input and leave the held one at its lock, and
one with nothing else to update is skipped. An update locks each input where its remote points when the update runs,
which may be a newer commit than the one found ready, so a move taken is pinned at that commit
(`nix flake update --override-input <input> <reference at the commit>`, which keeps the lock's `original` as
`flake.nix` declares it; the reference carries the input's `dir` when its flake sits in a directory of the repository), and an input `wait_for_cache` covers that was at its lock when last seen is left out of
every update, the daily one and one you start included, since its remote may have moved since. Such an input is only
ever locked where it was, or at a commit whose cache was found ready; a newer commit is waited for in turn. A push webhook for a held flake's input updates nothing; the head watcher
or the input check takes the move once it is ready. The flake's page shows a held input as "waiting for its cache"
with why and the latest time it is taken, and its messages list each one. What GitHub answered is kept in the flake's
state, so a restart of the server keeps a held move held and a ready one ready. Durations use the
[usual format](/user/configuration/), such as `30m`, `6h` or `1d`.

The server's GitHub App asks with its token where it reaches the repository; an App made before X-Nix asked for the
**Actions: read** permission is refused for a private repository until you grant it on GitHub. A public repository is
asked without a token when the App's is refused.

## The server's GitHub App

When the server holds a [GitHub App](/user/integrations/#github-app), every flake job that reaches GitHub goes through
it, and the settings below are needed only where it does not reach. Right before the flake's host reads the flake,
updates it or looks after its pull request, the server takes an installation token and hands it to that one run:

- **Nix fetches with it.** The agent gives nix `access-tokens = github.com=<token>` through `NIX_CONFIG`, so reading and
  updating `github:` inputs counts against the App's allowance rather than the host's address, and private inputs the
  App is installed on can be fetched. A repository the App is not installed on is fetched with any installation's token,
  as long as Settings → GitHub shows that such a token reads public repositories; where GitHub refuses that, nix is left
  to `access_tokens_file` or to no token, so public inputs such as nixpkgs still fetch.
- **The lock is pushed over HTTPS with it,** when the App is installed on the flake's repository, in place of
  `push_ssh_key`. The commit is still signed with `commit_signing_key`.
- **The update's pull request is opened, set to merge and looked after with it,** in place of `github_app_id` and
  `access_tokens_file`.

The token is a secret and is never kept. It travels to the agent on the run's standard input, never in the operation
that the job keeps and shows. Nix reads it from its environment, and git sends it in a header passed through its
environment, so it is never a program argument anyone on the host can list, never written into the clone's
`.git/config`, and never printed in the job's output. An update's token is taken to last its `update_timeout`, up to the
hour GitHub gives a token at most, so an update whose check runs longer than about 55 minutes may find the token expired
when it pushes; give such a flake a `push_ssh_key` and leave the App off its repository, or shorten the check.

When the server holds no App, or it is not installed on the flake's repository and the flake has a `push_ssh_key`, the
flake's own settings work exactly as before. A `github:` flake with neither cannot be updated, and its update says the
App is not installed there. When the server cannot take a token, the flake's history says so once and its own settings
are used. `access_tokens_file`, `github_app_id` with `github_app_key_file`, and `push_ssh_key` are superseded by the
server's App: keep them only for flakes it is not installed on.

## Access tokens

Superseded by [the server's GitHub App](#the-servers-github-app) where it reaches.

Updating a `github:` input asks GitHub's API, which allows 60 calls an hour per address without a token.
`access_tokens_file` names a file in nix.conf syntax on the flake's host, such as `access-tokens = github.com=<token>`.
nix includes it through `NIX_CONFIG`, and `sudo` keeps that for a local checkout's update, which the module's sudo rules
allow. X-Nix itself reads it only with `land_update` set to `pull_request`, taking the `github.com` token to open the
update's pull request, and never prints it. With sops-nix, a template renders it:

```nix
sops.templates."nix-access-tokens".content = "access-tokens = github.com=${config.sops.placeholder.github-token}";
# The user that runs on the flake's host: x-nix-agent, or x-nix on the server's own host with localAgent on.
sops.templates."nix-access-tokens".owner = "x-nix-agent";
services.x-nix.flakes.fleet.access_tokens_file = config.sops.templates."nix-access-tokens".path;
```

## A flake's own GitHub App

Superseded by [the server's GitHub App](#the-servers-github-app), which opens the pull request where it is installed.
A pull request opened by a GitHub App is the App's, not a person's, and its access is scoped to the repositories it is
installed on rather than to an account's token. Create an App with the **Pull requests: Read and write** repository
permission and no webhook, generate its private key, and install it on the flake's repository. Set `github_app_id` to
the App's id and `github_app_key_file` to the private key's `.pem` file on the flake's host, readable by the user that
runs there. Each update the agent signs a JWT with the key, looks up the App's installation on the repository and
takes an hour's token for that repository alone, and never prints it. The commit is still pushed with `push_ssh_key`.

```nix
sops.secrets.github-app-key.owner = "x-nix-agent";
services.x-nix.flakes.fleet = {
  land_update = "pull_request";
  github_app_id = 1234567;
  github_app_key_file = config.sops.secrets.github-app-key.path;
};
```

## Settings

| Setting                | Default                       | Meaning                                                    |
| ---------------------- | ----------------------------- | ---------------------------------------------------------- |
| `id`                   | required                      | Letters, digits, `-` and `_`, unique among flakes, deployments and caches. |
| `name`                 | the id                        | What the page calls it.                                    |
| `url`                  | required                      | The flake reference, such as `github:owner/config` or `/etc/nixos`. |
| `host`                 | the server's own host         | The host that reads and updates it; a local checkout's own host. |
| `interval`             | `1h`                          | How long after the last read its metadata is read again when nothing announced a move. |
| `timeout`              | `2m`                          | How long one read may take.                                |
| `update_timeout`       | `2h`                          | How long an update may run.                                |
| `job_poll`             | `30s`                         | How often a running update is read. New output and the run's end are read at once.                        |
| `max_input_age`        | none                          | Warn once the oldest locked input is older than this.      |
| `update_at`            | none                          | Update daily at this local time, such as `02:00`.          |
| `update_every`         | `1d`                          | How often the inputs not taken at once that the [head watcher](#branch-heads-on-github) saw move are updated together, when `update_at` is not set; `null` leaves them to you. |
| `input_check_interval` | `1m`                          | How often each watched input's remote is asked whether it moved; `null` never asks, and the head watcher then takes no input at once. |
| `watch_inputs`         | every input                   | The inputs that the check and the push webhook watch, by name. |
| `wait_for_cache`       | none                          | `{ workflows, max_wait, grace }`: hold a move taken at once until the GitHub Actions runs named in `workflows` finished on the new commit; `max_wait` (default `6h`) and `grace` (default `10m`) bound the wait. See [waiting for caches](#waiting-for-caches). |
| `access_tokens_file`   | none                          | A nix.conf file on the flake's host holding `access-tokens`; superseded by the [server's GitHub App](#the-servers-github-app). |
| `github_app_id`        | none                          | The id of a [flake's own GitHub App](#a-flakes-own-github-app) that opens a `pull_request` update's pull request; superseded by the server's App. |
| `github_app_key_file`  | none                          | That App's private key file on the flake's host.           |
| `push_ssh_key`         | none                          | The key a `github:` flake's update pushes with where the server's App is not installed on its repository. |
| `commit_signing_key`   | none                          | An SSH private key file a `github:` flake's update commit is signed with, so an agent's pull mode with `allowedSignersFile` can deploy it. |
| `commit_author`        | `X-Nix <x-nix@localhost>`     | The update commit's author.                                |
| `commit_message`       | `chore(flake): update inputs` | The update commit's message.                               |
| `check_update`         | `evaluate`                    | What an update does to everything naming the flake before it lands: `evaluate`, `build` (one Build per deployment before it lands) or `none`. |
| `land_update`          | `push`                        | How a `github:` flake's update lands: `push` to its branch, or `pull_request`, opened by the server's GitHub App, `github_app_id` or `access_tokens_file`. |
| `merge_pull_request`   | none                          | `merge`, `squash` or `rebase`: how a `pull_request` update's pull request merges itself once its required checks pass. |
| `require_sudo`         | `true`                        | Update a local checkout under `sudo -n`.                   |
| `nix_bin`              | `nix`                         | The nix program.                                           |
| `nix_args`             | the experimental features     | Arguments before nix's subcommand.                         |
