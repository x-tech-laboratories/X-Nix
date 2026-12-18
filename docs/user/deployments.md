---
title: Deployments
sidebar:
  order: 5
---

A deployment is one NixOS configuration on one host: the host, the flake that describes it, and the
`nixosConfigurations` attribute to build. Its page is the host's System tab.

## Upgrading

Defaults that changed, and the line that keeps the earlier behaviour:

- `magic_rollback` is on unless the deployment has a `target_host`, so a switch X-Nix cannot confirm reaching the host
  afterwards is rolled back. Keep switches unwatched with `"magic_rollback": false`.
- On the server's own host, a switch whose `magic_rollback` comes from that default has `confirm_timeout` `2m`, as the
  server and its agent restart first. Set `"confirm_timeout": "30s"` to keep the shorter wait.

![A deployment's System tab, showing drift and the actions](/assets/screenshots/system.png)

## Drift

X-Nix reads the host's running system, booted system, generation and NixOS version whenever anything happens to the
deployment (a new revision, one of its jobs ending, its agent connecting), and every `interval` besides, which finds a
system switched by hand. It evaluates
`<flake>#nixosConfigurations.<configuration>.config.system.build.toplevel` once per revision of the flake (below) and
compares the two store paths:

- **In sync**: the running system is the flake's.
- **Drift**: they differ, which raises `drift_status` (a warning by default) and notes how long it has lasted.
- **Reboot required**: the booted kernel, initrd or systemd is not the running system's, which raises `reboot_status`.

### When it evaluates

A deployment whose flake is one of the config's `flakes` (and not a local path) is evaluated **once per revision**: its
target is the newest revision on the flake's branch, or the commit its pin names, and it evaluates exactly that commit
as soon as the revision is recorded, which a read of the flake, an update, the branch-head watch or a push does. The
evaluation is kept per revision, so a revision evaluated once is never evaluated again on a timer, and when a force push
takes the newest revision off the branch, the deployment goes back to the older revision's system without evaluating.
It evaluates the same revision again only when what it evaluates changes (the configuration, the pin, nix or
`eval_timeout`), when someone asks (**Read now**), or after a job ends or the running system changes. The host system
tab lists the target revision and the evaluations of each revision with their state and system; the flake's page counts
them per revision.

A failed evaluation of a revision is tried again after `retry_interval`, then after twice that, and after three failed
attempts it is shown as failed until a newer revision arrives or someone asks again. An evaluation whose host never
answered is retried every `retry_interval` without counting towards the three.

A deployment naming a plain flake reference rather than one of the `flakes`, or a `path:` flake, finds its revisions
only by evaluating, so it still evaluates every `eval_interval`, as a slow resync, and a failed evaluation every
`retry_interval`. A declared flake none of whose revisions has been read yet does the same until one is.

When the running system changes between evaluations, X-Nix evaluates again before judging drift, so a switch made by
hand does not read as drift.

### What an evaluation costs

Nix cannot evaluate only what a commit changed: any commit is a new flake, and its systems are evaluated afresh. What
X-Nix avoids is fetching and evaluating the same thing twice. An evaluation of a remote flake reads `nix flake metadata`
with `--refresh` once, which fetches the branch's newest commit, and then evaluates the locked reference that read names
(the exact commit and its hash) without fetching again. So the commit the page reports is always the one evaluated, and
evaluating a commit the host evaluated before is answered from nix's evaluation cache in about a second instead of
evaluating the whole system again. Builds and switches use the commit last evaluated, which nix already holds, so they
fetch nothing either. A local path flake is read from disk each time, as before.

Deployments that evaluate the same flake, at the same pin, on the same host (an `eval_agent` they share, or the server)
share one pass when several are due at once, as after a push or an update: the first to start evaluates all of their
systems together, which costs little more than one of them, as they share nixpkgs and most of NixOS, and the others wait
for it. Each then runs its own evaluation, with its own job and errors, which reads what the pass left in nix's cache.

### Automatic switch

With `auto_switch`, a deployment switches by itself once its host is **behind** its target revision, the newest
revision on the flake's branch (or its pin's), and that revision's system is **available**: built on a host the
deployment builds on, or held by a cache serving it. X-Nix builds and pushes it as soon as the revision is evaluated,
so the switch follows on its own.

Where the host stands is read from its running system. Each revision's evaluation names a system, so the running
system names the revision the host is at, the newest one whose system it is:

- **At the target**: it runs the target revision's system; nothing to do.
- **Behind**: it is at a revision earlier on the branch. It switches.
- **Ahead**: it is at a revision later on the branch than the target, as after a force push took the newest commits
  off the branch, or a switch by hand to a later commit. It is **never switched back**, and it **counts as in sync**:
  the page says it is ahead rather than drifting, no `drift_status` is raised, and later
  [fleet stages](/user/fleet/#staged-automatic-switches) do not wait for it.
- **Unknown**: no revision of the flake names its system and X-Nix never saw the flake build it, such as a system
  switched by hand from an unpushed checkout. By default it is left alone, and the page says so until it is switched
  once by hand; with the server's [`X_NIX_UNKNOWN_SYSTEM=replace`](/user/installing/#without-the-module) (the module's
  `unknownSystem`) it is switched like a host behind.

A pinned deployment switches to its pin whichever side of it the host is, as a pin is a person's choice. A deployment
whose flake has no revisions (a `path:` flake or a plain flake reference) switches as before revisions were kept:
whenever its running system, one X-Nix saw the flake build, differs from what the flake evaluates to.

An automatic switch to a system that failed or rolled back (its health checks or magic rollback undid it) is tried
again, and so is one a person undid by switching or rolling the host back to another system by hand. Each retry waits
`retry_interval` (15 minutes by default), doubled after each attempt, so the second waits twice as long and the third
four times. After the third attempt the switch **locks**: X-Nix does not switch the host to that system by itself
again until a newer revision names another system, a person or a fleet run switches the host, or the owner presses
**Clear** on the host's System tab. A switch a newer revision superseded is not an attempt. Under **Target system** the
page shows the attempts so far, how the last one ended and why, and when the next is due or that the switch is locked.
A locked switch counts as a failed switch for later [fleet stages](/user/fleet/#staged-automatic-switches). While the agent that builds or switches the system is not connected
and its host cannot be woken, it waits and says so, and switches once the agent is back. It never starts while another
job of the deployment runs.

`auto_switch_after` (30 minutes by default) is how long the target's system must have been available before the host
switches to it by itself; a deployment whose flake has no revisions counts it from when it first saw the drift. Raise
it to give a bad commit more time to be noticed before anything switches to it; a person, a fleet run or a manual
switch never waits for it.

A held switch shows on the host's **System** tab, under **Target system**, with what holds it: the deployment line
says where the host stands, and **Deployments** lists every switch of the host (automatic, by a person, by a fleet run
or by the agent in pull mode) with its revision, state (waiting, switching, activated, confirmed, rolled back or
failed), job and why.

A deployment that switches automatically with `magic_rollback` off and no health checks warns that nothing would roll
a bad switch back.

With the fleet's `stages`, an automatic switch of a later stage waits for the earlier stages, as
[staged automatic switches](/user/fleet/#staged-automatic-switches) describes.

With `auto_switch_max_input_age`, a deployment does not switch by itself while the oldest locked input changed longer
ago than that, and says so on its page; a person can still switch it.

### Maintenance windows

With `auto_switch_windows`, a deployment switches by itself only inside those windows; outside them a switch that is
due waits for the next one, and the page says "Waiting to switch automatically: outside its maintenance windows" with
the windows and when the next opens. A deployment that names no windows takes the fleet's
[`auto_switch_windows`](/user/fleet/#settings), and `"auto_switch_windows": []` lets it switch at any time whatever the
fleet's say. Each window is an object of `days`, every day when left out, and the times of day it opens and closes:

```json
"auto_switch_windows": [
  { "days": ["sat", "sun"], "from": "02:00", "to": "06:00" },
  { "days": ["mon", "tue", "wed", "thu", "fri"], "from": "22:00", "to": "01:00" }
]
```

A window whose `to` is before its `from` runs past midnight, belonging to the day it opens, and one whose `to` is its
`from` lasts the whole day. Times are read on the server's clock, or in the fleet's `time_zone`, and keep their local
hours across summer time. A deployment waiting for its window wakes when it opens, so the switch starts then. The windows limit only switches a deployment makes by itself: a person, a fleet run and the host's own pull
switches are not held. A switch that began building inside a window runs on if the window closes while it builds.

## Superseded jobs

With `cancel_superseded`, on by default, a deployment whose declared flake moves to a newer revision stops what is
still running at an older one, so the new revision lands without waiting for it:

- a running evaluation is stopped at once, and the new revision evaluated in its place;
- a Build is kept until the new revision has been evaluated for every deployment that builds the same system, which
  happens beside it. It is stopped only once none of the systems it builds is still any deployment's target: a build
  of a system that did not change, or one another deployment still targets, runs on to its end, and so does one whose
  new evaluation failed. Nothing starts the stopped Build again; the deployment builds the new revision's system as
  soon as that revision is evaluated, as it always does.
- a switch an automatic switch or a fleet run started, while it is still building elsewhere, waiting for its system
  to reach the cache, or, on the host itself, still in its build phase (its policy and pre-switch checks, its fetch
  or build, and the pre-switch checks again after it), is stopped once the new revision's evaluation names another
  system. A fleet run tries its host again at the new revision, as [fleet runs](/user/fleet/#running) describe.

A switch on the host is stopped through the host's agent: before it changes anything on the host (sets the next boot,
starts its watchdog or activates), the switch takes a gate the agent keeps for it, and a stop that takes the gate first
keeps it from going on, while a stop that comes after is refused. So a stopped switch never leaves the host halfway
between two systems. A switch past its build phase (it may already be activating), one run by an agent too old to have
the gate, and any switch someone asked for always run to their end; the host is then simply behind the new revision. A pinned deployment is never superseded. A stopped
job ends as Superseded, in grey, with "Superseded by revision …" as why: it did not fail, and its page links the
revision that stopped it. With
`cancel_superseded` off nothing is stopped, but a new revision is still evaluated beside a running Build.

When newer revisions keep stopping one kind of job for `max_supersede_delay`, counted from when the first stopped job
started, the job judged then runs to its end, so a flake that changes faster than it builds still lands: a deployment
that switches automatically and needs that build's system switches to its revision first, then catches up with the
newest. How far each chain has got is kept in the database, so a restart of the server does not reset it.

## Build

Build builds the deployment's system without activating it. With `build_at` it also runs daily. Build, and any switch,
builds where `direct_on` says:

| `direct_on`        | Builds on                                                                         |
| ------------------ | --------------------------------------------------------------------------------- |
| `ranked` (default) | The first connected host of the deployment's `cache`, else of its `build_agent` list. |
| `server`           | The X-Nix server's own machine.                                                   |
| `host`             | The machine that switches.                                                        |

A deployment following a declared flake builds each new revision's system by itself, as soon as that revision is
evaluated, unless one of its build hosts has built that system already or a cache serving it holds it: the Build is
**Started by** `revision`. Two revisions, or two deployments, with the same system build it once. It waits while the
same system builds anywhere, while another system builds on its host, while the deployment runs another job, and while
the fleet is frozen; maintenance windows hold only switches. A failed build is tried again after `retry_interval`, then
twice that, and after three attempts waits for a revision with another system or a Build by hand. The system tab's **Target system**
shows where it is built and which caches hold it. `build_at` and Build by hand still run as before. A switch building
elsewhere skips its build when a cache serving the deployment already holds the system.

Only one whole system builds on a machine at a time, or as many as its host's `max_concurrent_builds` (see
[Hosts](/user/hosts/#settings)), since a fleet's systems change together and building them all at once runs the
machine out of memory. A Build, daily or by hand, a switch's build or the build of a target system no cache holds waits
while the machine has no slot free, showing "Waiting to build on …" in its job, and starts once a build there ends;
Stop ends a waiting Build before it starts. When a slot frees, the waiting build of the deployment with the highest
`build_priority` takes it first, so a slow build of a small device can be kept from holding back the servers: a
lower-priority one waits with "a higher-priority build (…) is waiting there" until it has started. Builds of equal
priority start in no set order. A running build is never stopped for a higher-priority one, and a waiting build that
stops asking for longer than twice its deployment's `job_poll` (`interval` for a build absence), plus a minute, no
longer holds the slot back. A cache's own builds and Build all take the `build_priority` of the deployment whose
configuration they build, else 0, and Build all and an update's build check start their highest-priority Builds first.

**Force start**, on a waiting job's page, starts it now instead. Every other evaluation, update, check, build, push or
media build running on that host is frozen first, with the Nix daemon's processes building for it, and resumes where it
stopped once the forced job ends; each frozen job says so in its output and shows which job it waits for. Switches,
rollbacks and reboots are never frozen. A frozen build still holds its memory, so this frees the host's CPU, not its
RAM; and the time a job spends frozen counts toward its own timeout. Stopping a frozen job ends it at once. A host needs
`sudoAllow.freezeRuns`, on by default, for this.

`build_agent`, like a cache's `host`, may list several hosts, most preferred first: each job runs on the first whose
agent is connected, else on the first that can be woken, so a build moves to a faster machine whenever it is up. A
deployment whose host, `eval_agent`, `build_agent` or `switch_agent` names a host whose agent is not connected reads as
unavailable.

Build, daily or by hand, builds the commit X-Nix last evaluated for a remote flake, so it builds the system the page
names as the target even after the branch moved on; before any evaluation it builds the pin, or else the branch head.
For a remote flake whose last evaluation succeeded, the build host is handed the system and the derivation that
evaluation named: when it holds that derivation (as the host that evaluated does) it builds it without evaluating the
flake again, and with `cache_url` it asks the cache for that system without evaluating it first.
With a `cache`, Build runs that cache's build of the system at that commit, and pushes what it built. No action ever waits on a cache being healthy: a cache only speeds things up.

## Switch, boot, test, dry-activate

The System tab offers nixos-rebuild's four modes:

| Action           | Does                                                                   |
| ---------------- | ---------------------------------------------------------------------- |
| **Switch**       | Activates the new system now and makes it the default boot.            |
| **Boot**         | Makes it the default boot, without activating it now.                  |
| **Test**         | Activates it now, without changing the default boot.                   |
| **Dry activate** | Shows what activating it would change, and changes nothing.            |

Before a switch, boot or test, the page shows what would change: the packages added, removed and changed, and the
closure's size before and after. When no package changed but the store paths still differ, it shows `nix-diff`'s account
of the derivations (a host without `nix-diff` says so). When the new system is not on the host yet, the page says so and the switch builds it.

![What a switch would change](/assets/screenshots/diff.png)

### Where a switch builds

A switch built on the switching host itself first looks for the system X-Nix last evaluated: when the host's store
already holds it, or `cache_url` holds it and the host can fetch all of it (as once a cache's Build all built and pushed
it), the switch fetches and activates that store path without evaluating the flake again, and its output says so. When
the host holds only the derivation the evaluation named, as the host that evaluated its own remote flake does, the
switch builds that derivation and activates the result, again without evaluating the flake. Otherwise, and always with `target_host` or `build_host`, or while a fresh evaluation runs or is due, it runs
`nixos-rebuild` straight away. For a
remote flake it builds and switches the commit X-Nix last evaluated, not whatever the branch holds by then, so a push
between the build and the activation cannot make the activation build a newer system against `activation_timeout`. A
local checkout switches as it is on disk. A switch built anywhere else goes in two steps:

1. Its job builds on the build host first, at the commit X-Nix last evaluated, showing the build's output as it prints.
   A failed build fails the switch without touching the host.
2. X-Nix checks that the build made exactly the store path the evaluation named. When it made anything else, or named
   something that is not a store path, the switch fails without touching the host, saying which path the build made and
   which one the evaluation named, and the deployment evaluates again; switch once the new evaluation is in.
3. Once the system reaches `cache_url`, the switch fetches it with `nix build`, so the host's Nix daemon downloads it,
   and activates it. A cache's build pushes the system there; without a cache, something else must, such as
   `attic watch-store`, within 15 minutes.

So a host too small to evaluate or build never has to. For this to work, `cache_url` must be one of the host's
substituters and the system signed by a key the host trusts. Without a `cache_url` to carry the system, or before the
flake has been evaluated once, such a switch is refused.

### Checking the evaluated commit

The host that evaluates also reports which commit it evaluated, and switches use that commit. Before a switch starts, by
hand, from a fleet run or automatically, X-Nix compares it with what it knows independently:

- With a pin that is a full commit hash, the evaluated commit must be that commit.
- When the deployment names a flake from `flakes` whose own `host` is not the host that evaluated, the evaluated commit
  and its date must be the ones the flake's last read found.

When they disagree, the switch is refused with both commits named, the deployment evaluates again and the flake reads
its metadata again, and an automatic switch waits until they agree. A tag pin, a local checkout, or a flake read on the
same host that evaluates is not compared. The hosts named as `eval_agent`, `build_agent` or a cache's `host` are trusted as
much as the machines they build for: when one host both evaluates and builds, the two agreeing proves nothing.

A new switch takes over one still building, and a Build asked for meanwhile answers with that build.

## Pins

A pin fixes a deployment at one commit or tag, so a rollback names a fixed version. X-Nix then evaluates, builds and
switches `github:owner/repo?rev=<commit>` (or `?ref=<tag>`), or for a git flake `git+https://…?rev=<commit>&allRefs=1`
(or `?ref=refs/tags/<tag>`); a plain checkout such as `/etc/nixos` is read as `git+file://`. A `path:` or tarball flake
cannot be pinned.

The deployment's page shows the pin and sets another once its field is left or Enter is pressed; emptying the field follows
the branch head again, as does its button, and another button goes back to the settings' `pin`.
The flake's Update still moves the branch, and a pinned deployment ignores pushes.

## Generations and rollback

The Generations panel lists every generation of the system profile. Roll back to any of them as a job that records why.
![The Generations panel](/assets/screenshots/generations.png)

Each generation opens the closure browser: its dependency tree with each path's own and closure size, and its largest
paths.

![The closure browser](/assets/screenshots/closure.png)

## Safer switches

A switch is **guarded** when any of `host_pre_switch_checks`, `host_health_commands`, `pre_switch_checks`,
`health_commands`, `health_urls` or `magic_rollback` is set.
A guarded switch runs on the switching host itself, so it takes no `target_host`.

1. **Pre-switch checks** run first. The first to fail refuses the switch before anything changes. Once the system is
   fetched or built, they run again right before the activation, so a check that fails only after a long build (a
   `/boot` that filled up meanwhile) still refuses the switch, its reason saying `failed after the build`. A
   `nixos-rebuild` switch with pre-switch checks builds the system first for this; one that builds on a `build_host`
   or names no `configuration` builds and activates in one command, so its checks run once, before it.
2. For `switch` and `test`, a **watchdog** starts on the host in a systemd unit of its own (`x-nix-watchdog-<token>.service`,
   or a session of its own when `runUnits` is off), so it outlives the job, a stop of the job, the agent and a lost
   connection. When the running system could not be read as the switch began, the watchdog has nothing to roll back
   to and says so rather than guess.
3. The system **activates**, then `post_switch` runs.
4. The **health commands** run every `health_period` until they pass. Then X-Nix fetches the **health URLs**.
5. Once they pass, X-Nix **confirms** the switch to the watchdog.

The watchdog rolls back to the previous system when:

- the activation fails, or takes longer than `activation_timeout`;
- a health check keeps failing for `health_timeout`;
- with `magic_rollback`, no confirmation arrives within `confirm_timeout` (plus `health_timeout` when there are health
  checks). Without `magic_rollback` an unconfirmed switch is kept.

`magic_rollback` is on by default, so every switch and test runs guarded, except for a deployment with a `target_host`,
which a guarded switch cannot reach. Boot and dry activate never run a watchdog, since they activate nothing. A host
that sleeps must stay awake until the switch is confirmed, which `keep_awake` sees to. On the server's own host the
confirmation comes only once the server and its agent are back from any restart the switch caused, so there the default
`confirm_timeout` is `2m` when `magic_rollback` is left to its default.

A switch whose checks failed, or that nothing confirmed with `magic_rollback`, while the system had not changed, has
nothing to roll back; it still fails, saying so, and a fleet run counts that host as failed.

An activation that only failed to start some units (switch-to-configuration's status 4) counts as activated: the health
checks decide, and a switch they pass is kept. Its job succeeds, and the history and the host's status warn with the
units that failed until the host runs another system.

Every refusal and rollback lands in the job and the history with its reason. On the server's own host, a confirmation
means the X-Nix server is still running after the switch, or came back if the switch restarted it; on another host it
means X-Nix still reaches that host's agent. Keep `confirm_timeout` well above `health_period`.

A guarded switch whose activation hangs ends as soon as its watchdog gives an outcome. The watchdog changes nothing while
another switch still holds the system's switch lock, and names the process holding it.

`post_switch` runs after the activation as root, so it can restart a service such as a display manager. Its exit
status never changes the switch's.

### The host's own commands

The checks and commands a switch runs belong in the host's own NixOS config, under the agent module's
`switchCommands`, each by name. The deployment then only names which to run, so the server never sends a command's text:

```nix
# On the host
services.x-nix-agent.switchCommands = {
  preSwitchChecks.boot-space = "test $(df --output=pcent /boot | tail -1 | tr -dc 0-9) -lt 90";
  healthCommands.sshd = "systemctl is-active --quiet sshd.service";
  postSwitch.display = "systemctl is-active -q display-manager.service || systemctl restart display-manager.service";
};

# In the server's deployment
host_pre_switch_checks = [ "boot-space" ];
host_health_commands = [ "sshd" ];
host_post_switch = [ "display" ];
```

Each `postSwitch` command becomes a script whose store path alone the sudo rules allow, and a host that declares its
commands loses the `/bin/sh -c` rule. Such a host never runs the text in `pre_switch_checks`, `health_commands` or
`post_switch`: given text and no names, it runs every command of that kind it declares. A name the host does not
declare refuses the switch as a pre-switch check, fails it as a health check, and is shown and skipped as a
`post_switch`. The text settings still work on a host that declares nothing, with a warning on the deployment and in
each switch's job; they will be removed.

### Keeping the host awake

When the host sets `keep_awake`, a switch or rollback holds off sleep on the host from its first step,
download included, until the job ends however it ends.

### The Nix store lock

A switch that moves to a newer Nix must upgrade the store database, which needs it to itself. A long-lived Nix client,
such as an editor's language server, keeps it open and the switch waiting. A job that prints nothing for five minutes
notes what it is waiting for and who holds the lock. With `close_nix_lock_holders`, the switch stops those holders
after a minute; their work ends, so it is off by default.

### Switching at the next boot

Some parts of a system cannot be swapped while it runs. With `defer_switch_on` naming any of `kernel`, `systemd` and
`dbus`, a switch compares those parts of the new system with the running one before it activates anything. When one
differs, it sets the new system for the next boot instead, as Boot does, and the deployment shows it waiting on a
reboot until the host runs another system. A staged fleet run counts such a host as done. It needs the new system's
path on the switching host before the activation: one fetched from the cache, or one nixos-rebuild builds there for a
named `configuration`; a switch to a `target_host` always switches.

## Settings

| Setting             | Default                           | Meaning                                                              |
| ------------------- | --------------------------------- | -------------------------------------------------------------------- |
| `id`                | required                          | Letters, digits, `-` and `_`.                                        |
| `name`              | the id                            | What the page calls it.                                              |
| `host`              | the server's own host             | The host that is read, rebooted, and by default runs every job.      |
| `flake`             | `/etc/nixos`                      | The id of a flake under `flakes`, or a flake reference of its own.   |
| `configuration`     | the host's hostname               | The `nixosConfigurations` attribute.                                 |
| `interval`          | `5m`                              | How often the host is read when nothing else happens: the slow resync that finds a system switched by hand. |
| `eval_interval`     | `1h`                              | How often a deployment with no declared flake, or a `path:` flake, evaluates as a slow resync; a declared flake's deployments evaluate once per revision instead. |
| `retry_interval`    | `15m`                             | How soon a failed evaluation is tried again; a revision's evaluation doubles it after each failure and stops after three. |
| `eval_timeout`      | `10m`                             | How long an evaluation may run.                                      |
| `job_poll`          | `30s`                             | How often a running job is read. New output and the run's end are read at once.                                     |
| `drift_status`      | `warning`                         | The status drift raises.                                             |
| `reboot_status`     | `warning`                         | The status a needed reboot raises.                                   |
| `nix_bin`           | `nix`                             | The nix program.                                                     |
| `rebuild_bin`       | `nixos-rebuild`                   | The nixos-rebuild program.                                           |
| `nix_args`          | flakes enabled                    | Arguments before every nix command.                                  |
| `rebuild_args`      | none                              | Arguments after the switch.                                          |
| `eval_agent`        | the host                          | The host that evaluates, for a host too small to evaluate itself.    |
| `build_host`        | none                              | `--build-host` for the switch.                                       |
| `build_agent`       | the switch agent                  | The host that runs Build, or a list of them most preferred first.    |
| `build_args`        | `--keep-going --print-build-logs` | Arguments for Build.                                                 |
| `build_root_dir`    | none                              | Keep each build as one garbage-collector root here.                  |
| `build_priority`    | `0`                               | A whole number: which waiting build takes a free build slot on its host first, the higher the sooner. |
| `cache`             | none                              | The id of the cache that builds this host's system; it gives the `cache_url`, and takes the place of `build_at`, `build_agent` and `build_root_dir`. |
| `cache_url`         | none                              | Without `cache`, the cache a build skips what it holds of, and a switch built on another host fetches from. |
| `switch_agent`      | the host                          | The host that runs switch.                                           |
| `direct_on`         | `ranked`                          | Where Build and a switch build: `ranked`, `server` or `host`.        |
| `target_host`       | none                              | `--target-host` for a plain switch; not with a guarded switch.       |
| `auto_switch`       | `false`                           | Switch by itself to the target revision once the host is behind it and its system is available. |
| `auto_switch_after` | `30m`                             | How long the target's system must have been available before an automatic switch. |
| `auto_switch_max_input_age` | none                      | Do not switch by itself while the oldest locked input is older than this. |
| `auto_switch_windows` | the fleet's                     | When an automatic switch may start; see [maintenance windows](#maintenance-windows). |
| `cancel_superseded` | `true`                            | Stop an evaluation, Build, or automatic or fleet switch still building, that a newer revision made stale ([Superseded jobs](#superseded-jobs)). |
| `max_supersede_delay` | `30m`                           | How long jobs of one kind may keep being superseded before one runs to its end and its system is deployed first. |
| `build_at`          | none                              | Build daily at this local time.                                      |
| `switch_wrapper`    | none                              | A command each program of the switch runs inside, outside sudo.      |
| `host_post_switch`  | none                              | The host's own `switchCommands.postSwitch` run after the switch, by name. |
| `host_pre_switch_checks` | none                         | The host's own `switchCommands.preSwitchChecks` run before a switch, by name. |
| `post_switch`       | none                              | Deprecated: a command's text, run after the switch as root with `require_sudo`. |
| `pre_switch_checks` | none                              | Deprecated: commands' text run before a switch; the first to fail refuses it. |
| `magic_rollback`    | `true`, or `false` with `target_host` | Roll a switch back unless X-Nix confirms it still reaches the host.  |
| `close_nix_lock_holders` | `false`                      | Stop what holds the Nix store database once the activation has waited a minute for it. Not with `target_host`. |
| `defer_switch_on`   | none                              | Set a switch for the next boot instead when the new system changes any of `kernel`, `systemd` or `dbus`. |
| `activation_timeout`| `4m`                              | How long the activation may take before it is rolled back; fetching or building the system comes before and is not counted. |
| `confirm_timeout`   | `30s`, or `2m` on the server's own host with the default `magic_rollback` | How long after the activation X-Nix has to confirm. |
| `host_health_commands` | none                           | The host's own `switchCommands.healthCommands` run after a switch, by name; a failure rolls it back. |
| `health_commands`   | none                              | Deprecated: commands' text run on the host after a switch; a failure rolls it back. |
| `health_urls`       | none                              | URLs X-Nix fetches after a switch; a non-2xx answer rolls it back.   |
| `health_period`     | `5s`                              | How often failing health checks are tried again.                     |
| `health_timeout`    | `2m`                              | How long health checks may keep failing before the rollback.         |
| `build_progress`    | `true`                            | Show what builds and downloads as a build or switch runs.            |
| `tags`              | none                              | Names a fleet selector picks the deployment by, as `@tag`.           |
| `pin`               | none                              | A commit hash or tag that evaluation, build and switch use instead of the branch head. |
