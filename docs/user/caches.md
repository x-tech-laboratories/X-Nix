---
title: Caches
sidebar:
  order: 8
---

A cache is a machine that builds the fleet's systems ahead of time and pushes them to an Attic binary cache, so every
other machine fetches its system instead of building it. X-Nix tells you, per target, whether it is built from the
flake's latest revision and fully pushed.

![A cache's page, with its targets and the cache server's health](/assets/screenshots/cache.png)

## The check

The cache's host runs one check when a new revision of the flake is recorded, when someone asks (Check now), after a
collection, and otherwise once `interval` has passed since the last, which finds what a garbage collection behind
X-Nix's back removed. Pushes and builds do not wait for it: a deployment's build ending, or its evaluation naming a
system one of the cache's hosts built, has the cache push at once. A check evaluates every tracked target from the flake, sees whether that
store path is built, and asks the cache which of the closure's own paths it lacks, leaving out paths an upstream cache
such as cache.nixos.org signed, which Attic never stores. The previous reading stands until the check ends. The check
fetches a remote flake once and evaluates every target from that one commit, so a check of a commit it has checked
before reads each system from nix's evaluation cache instead of evaluating it again (see
[What an evaluation costs](/user/deployments/#what-an-evaluation-costs)).

Up to `eval_workers` targets are evaluated and checked at once, each with nix itself rather than nix-eval-jobs, so a
commit checked before is still read from nix's evaluation cache.

The check works on what changed. Each host remembers, for every target, the closure the cache last held all of. A
target whose system is unchanged since then is not walked or asked about again, and of a changed system only the paths
the remembered closure lacked are asked about, so a one-line change costs a query of the few paths it made. Once a day
since the cache was last asked about a whole closure, the next check asks about all of it again, which catches paths
the cache has since collected. The memory lives in the agent's state folder, under `pushed`.

Each target is:

- **built and pushed**, when the cache holds its whole closure;
- **pending** (`pending_status`, a warning by default), when it is not built yet or not fully pushed, with up to
  `missing_limit` missing paths listed;
- **failed**, when its evaluation fails.

Every check, build and push also keeps, per store path, whether the cache holds it (its **Store paths**: present,
absent, pushing, failed or unknown, with the revisions whose evaluations name each) and which of its hosts has it built.

**What builds and pushes now.** Every new revision of the flake is evaluated for each deployment, and each
deployment's system is built at once where the deployment builds, unless a cache serving it already holds it (see
[Deployments](/user/deployments/#build)). The cache then pushes what it lacks: the system of every deployment it serves
(one naming it as its `cache`, or whose `cache_url` it serves) and each of its own targets, once one of its hosts has
built it, one push at a time, as soon as the build ends and after every check. `retry_push`, on by default, turns
this pushing off when set to `false`. A failed push is tried again after 15 minutes, then 30, then an hour, and then
waits for the path to change or someone to push it.

With `build_pending`, off by default, the cache also builds its own targets no deployment builds (an installable, or a
configuration no deployment names) when they are built nowhere it pushes from, one target at a time, each as its own
job **Started by** `revision`, with the same back-off; not while the fleet is frozen. It no longer starts Build all.

Build all and the daily `build_at` still run, as extras: what they build is kept in the same table, so it is not
built again.

With `cancel_superseded`, on by default, a cache whose declared flake moves to a newer revision stops a check still
running at an older one at once, and checks again. A Build (each Build of a Build all on its own) or a push runs on until the new revision is
evaluated for every deployment needing what it makes, and is stopped only when none of its store paths is still a
deployment's target; one building an installable, or a configuration no deployment evaluates, runs to its end, and so
does one whose new evaluation failed. A stopped one is not started again: the deployments build the new revision's
systems and the cache pushes them, as its absences say. A deployment whose system the cache's own check evaluates
(`cache` set on it) evaluates the new revision itself while the cache builds, so the two never wait on each other. A
collection always runs to its end.

After Collect now, every store path the cache held is unknown until the check it starts at once. When jobs keep being superseded for `max_supersede_delay`, the next one runs to its end so
a flake that changes faster than it builds still gets built, and a deployment switching automatically takes that
build's system before catching up ([deployments](/user/deployments/#superseded-jobs)).

## Build, Push and Build all

Each target can be built or pushed by hand; the job checks that target again once it ends. Pushing a target not built
from the latest flake builds it instead, and the build pushes it.

**Build all** builds every target, each as a Build of its own: the Build all job has no run of its own, and every
target's Build is a job of its own that names it as the job it came from, so the job's page lists them under **Led
to**. A target the cache already holds, as its last check or a deployment's evaluation names it, is skipped and noted
in the Build all's output. The others are built one at a time on each of the cache's hosts that is up (on the first it
can wake when none is), since building many systems at once runs a host out of memory: the same rule that lets one
system build run on a host at a time holds a target's Build while a deployment's Build runs there, and a target whose
store path another job is already building waits for that job. Each Build pushes what it built with a `push_command`
and checks its target again, as a Build started by hand does.

A target that fails fails only its own Build; the others are built all the same. Build all ends once every target is
built, skipped or failed: succeeded when none failed, else failed, naming in its error the targets that failed, and in
its output and the cache's history which were built, which were in the cache already and which were superseded. The
cache's page lists how each target ended, how long its Build took, and links each to its Build. Stopping Build all
stops its running Builds and starts no more; stopping one of its Builds fails only that target. A newer revision
judges each Build on its own (see above), never the Build all: a Build whose system did not change builds on, and one
superseded counts as superseded, not failed. With `build_at`, Build all runs daily in place of that cycle's check; it
is skipped while the fleet is frozen, though one already running goes on. While it runs, the cache starts no check,
push or other Build of its own.

## Pushing every path as it is built

Build, Push and Build all push a target only once its whole build ends, so the dependencies a failed or stopped build
already realized never reach the cache, and the next attempt builds them again. To push every path the moment it lands
in the store, enable `services.x-nix-watch-store` on each host that builds for the cache, in either the server or the
agent module. It runs `attic watch-store` there as a service; it has to run on the building host, since it only sees
that host's own store:

```nix
services.x-nix-watch-store = {
  enable = true;
  endpoint = "https://attic.example/";
  cache = "fleet";
  tokenFile = "/run/secrets/attic-push-token";
};
```

It pushes everything built on that host, not only the cache's targets, and holds a push token for as long as it runs.
Paths signed by an upstream cache are left out, as with `push_command`. Uploads run at low priority so builds come first.

## Deployments built by a cache

A deployment naming a cache in `cache` is built by it: the deployment's Build runs the cache's build of its
configuration on the cache's hosts, at the deployment's pin, and a switch built there fetches from the cache's
`cache_url`.

Such a deployment is also evaluated by the cache: its target, the flake's revision and when the flake last changed come
from the cache's last check of its configuration, so the whole fleet is evaluated once per check. Check now, a push and
a fleet run's sync ask the cache to check at once. A pinned deployment evaluates on its own, as its pin is not what the
cache builds.

## Keeping the store small

With `build_root_dir`, each build is linked there, so it stays out of garbage collection until the next replaces it.
Targets in `drop_pushed` are kept only in the cache: once fully pushed, the link is removed and the closure's path list
kept beside it as `<link>.closure`, so the store can be collected and later checks still know the target.

## The cache server

Every cycle the X-Nix server also fetches the cache server's own `info_url`, `health_url` and `metrics_url`, and the page
shows what they answered with a status of their own: the store directory and priority, whether it reports itself
healthy, its size from `size_metric`, and every metric ending in `_bytes`. A cache that needs a token to read is not
read with one, so it shows the status it answered with.

## Storage and garbage collection

A cache server without metrics, such as atticd, which answers `/metrics` with 400, still shows its size and its
garbage collection when the cache names them. All three settings are optional, and the page's **Storage** section shows
only what is set:

- `storage_path`: a path on the cache's first host (the first of `host`, or the server's own host) whose filesystem
  holds the server's data. Every cycle that host's agent reads how much of that filesystem is used, out of its size;
  the used bytes are the cache's size, charted over time, unless `size_metric` gives one. Give the data its own
  filesystem, such as a ZFS dataset, so the size is the cache's alone.
- `gc_unit`: the server's garbage collection unit on that host, such as `attic-gc.service`. Every cycle the agent reads
  with `systemctl show` whether it is running, and when its last run started and ended and how it ended. A last run
  whose `Result` is not `success` raises the cache server's status to warning with **Garbage collection last failed**.
  **Collect now** starts the unit as a job of the cache, waiting for it to end and showing what it logged; the storage
  is read again once it ends. The unit must be listed in the host's agent module, which gives it a sudo rule:

  ```nix
  services.x-nix-agent.hostUnits = [ "attic-gc.service" ];
  ```

  Without it the job runs `sudo -n systemctl start <unit>`, which sudo refuses. Set `require_sudo = false` for an agent
  that runs as root.
- `retention`: how long the server keeps paths, such as `30 days`, shown as written. X-Nix does not read it from the
  server's config, so keep it in step, for example by setting both from one Nix value.

A read that fails is noted once in the cache's events and once more when it works again; the page keeps the last
values read meanwhile.

## Settings

| Setting          | Default                           | Meaning                                                                 |
| ---------------- | --------------------------------- | ----------------------------------------------------------------------- |
| `id`             | required                          | Letters, digits, `-` and `_`; shares one space with deployments and flakes. |
| `name`           | the id                            | What the page calls it.                                                 |
| `host`           | the server's own host             | The host that evaluates, builds and pushes, or a list of them most preferred first. |
| `flake`          | `/etc/nixos`                      | The flake's id, or a flake reference.                                   |
| `configurations` | none                              | `nixosConfigurations` names, tracked by their system toplevel.          |
| `installables`   | none                              | Any other derivation, as a name and its flake attribute.                |
| `cache_url`      | required                          | The cache, as `nix path-info --store` takes it.                         |
| `upstream_keys`  | `cache.nixos.org-1`               | Signing keys of upstream caches, whose paths Attic never stores.        |
| `missing_limit`  | `50`                              | How many missing paths each target lists.                               |
| `pending_status` | `warning`                         | The status of a target not built, or not fully pushed.                  |
| `interval`       | `1h`                              | How long after the last check the next one runs when nothing asked for one. |
| `job_poll`       | `30s`                             | How often a running job is read. New output and the run's end are read at once.                                        |
| `timeout`        | `30m`                             | How long a check may run.                                               |
| `build_timeout`  | `8h`                              | How long a build or push may run, each Build of a Build all on its own. |
| `nix_bin`        | `nix`                             | The nix program.                                                        |
| `nix_args`       | flakes enabled                    | Arguments before every nix command.                                     |
| `build_args`     | `--keep-going --print-build-logs` | Arguments for Build.                                                    |
| `build_progress` | `true`                            | Show what builds and downloads as Build and Build all run.              |
| `build_root_dir` | none                              | Link each build here, so it stays rooted until the next replaces it.    |
| `build_links`    | `<cache id>-<target>`             | Each target's link name under `build_root_dir`.                         |
| `build_at`       | none                              | Run Build all daily at this local time, such as `04:00`.                |
| `push_command`   | none                              | Run with a store path appended to push it; Build also pushes with it.   |
| `retry_push`     | `true`                            | Push every system the cache lacks that one of its hosts built.          |
| `build_pending`  | `false`                           | Build the cache's own targets no deployment builds when they are built nowhere. |
| `cancel_superseded` | `true`                         | Stop a check a newer revision made stale, and a Build (each of a Build all's) or push once none of its systems is a target. |
| `max_supersede_delay` | `30m`                        | How long jobs may keep being superseded before one runs to its end.     |
| `drop_pushed`    | none                              | Targets kept only in the cache once fully pushed.                       |
| `eval_jobs_bin`  | `nix-eval-jobs`                   | Unused since Build all builds each target as a Build of its own; still read, so a config naming it stays valid. |
| `eval_workers`   | `4`                               | How many targets each check evaluates at once.                          |
| `info_url`       | `<cache_url>/nix-cache-info` for an http cache | The cache server's nix-cache-info, or `false` to not read it. |
| `health_url`     | none                              | The cache server's health check; any 2xx answer is healthy.             |
| `metrics_url`    | none                              | The cache server's Prometheus metrics, such as `/metrics`.              |
| `size_metric`    | none                              | The metric whose samples add up to the cache's size in bytes.           |
| `server_status`  | `warning`                         | The status an unreachable or unhealthy cache server raises.             |
| `storage_path`   | none                              | An absolute path on the cache's first host whose filesystem holds the cache server's data; its usage is the cache's size. |
| `gc_unit`        | none                              | The cache server's garbage collection unit on the cache's first host, such as `attic-gc.service`, which Collect now starts. |
| `retention`      | none                              | How long the cache server keeps paths, such as `30 days`, shown as written. |
| `require_sudo`   | `true`                            | Start `gc_unit` with `sudo -n`.                                         |
