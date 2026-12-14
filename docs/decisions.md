---
title: Decisions
sidebar:
  order: 5
---

What has been decided about X-Nix, why, and what was ruled out. A decision changes only by a new entry that says what
replaced it and why.

## Drive everything from flake revisions

Decided 2026-12-14 (the user's choice). Replaces per-owner polling: each flake, deployment and cache running its own
cycle on its own timer, a deployment evaluating every `eval_interval`, a cache finding unbuilt targets with its own
check, and superseding as a step each owner takes with its own exceptions.

A flake revision is the root of all work. Every revision seen is kept, ordered by the branch's Git history. From the
newest one X-Nix derives the ideal state of the fleet (an evaluation per deployment, a build per system, an entry per
cache, a host at that revision or newer) and starts a job for each thing absent, as soon as an event changes either
side. A newer revision supersedes every job of an older one up to a switch's activation. Each job records its revision,
so the job tree reads revision → evaluation → build → cache entry → host deployment. A running build of an older
revision is not stopped at once: it runs until the new revision's evaluation for the same deployment ends, and is
stopped only if that evaluation names a different system (the user's choice, 2026-12-14). Every commit on the followed
branch is a revision, with no filtering by which files it touches; a commit that builds the same system as the one
before costs one evaluation and nothing more, because builds, cache entries and deployments are keyed by store path
(the user's choice, 2026-12-14). See
[Revision-driven reconciliation](/developer/revisions/).

**Why.** The flakes, caches and hosts each moved on their own clock, so a new revision reached the fleet only as fast
as the slowest timer, and what belonged to which revision had to be pieced together from separate readings. With the
revision as the one input, everything else can be checked for absence against it, and the system becomes event driven.

New revisions are found by polling GitHub rather than by webhooks: one batched GraphQL query every 10 seconds asks for
the head of each flake's branch and each watched input's branch; a moved flake branch is read at once, and a moved
input named in `watch_inputs` updates the flake at once, updating only the inputs that moved. Every other input is
still queried, so its move is shown, but is updated with the rest every `update_every` (default one day), so a
fast-moving upstream such as nixpkgs does not rebuild and switch the fleet all day (the user's choice, 2026-12-14).

**Ruled out.** Push webhooks, which need the server reachable from the internet or a third-party relay. REST
requests with `If-None-Match`, which cost nothing while idle but take one request per repository. Events with no timer at all, which leaves an unannounced fact stale until something else touches it. Counting only commits that touch Nix files or `flake.lock`, since a flake can read any file it holds and a wrong guess misses a deploy. Stopping every older build the moment a revision lands, which throws away builds of unchanged systems. Shortening the owners' intervals, which keeps the disconnect and adds load. Keying work by time
(the last read, the last cycle) rather than by revision.

## One GitHub App, created and connected from the page, instead of tokens

Decided 2026-12-14 (the user's choice). Replaces asking for a personal access token (`access_tokens_file`) and a
GitHub App set by hand on each flake (`github_app_id`, `github_app_key_file`).

X-Nix talks to GitHub as one GitHub App of its own. The page creates it with GitHub's App manifest flow (a button that
sends the person to GitHub to confirm, then back to X-Nix, which keeps the App's id and private key) and then sends
them to install it on their repositories; an App that already exists can be connected instead. X-Nix mints a
short-lived installation token from the App whenever it needs one: for the branch-head query, for Nix's fetches of
GitHub inputs, and for opening and merging update pull requests.

Upstream repositories the App cannot be installed on, such as nixpkgs, are read with the installation token first.
If GitHub refuses, X-Nix falls back to anonymous reads with `git ls-remote`, which needs no sign-in and counts against
no API limit, every few minutes rather than every 10 seconds; that is enough, since such inputs are only taken every
`update_every` (the user's choice, 2026-12-14). GraphQL itself has no anonymous access, and the anonymous REST API
allows only 60 requests an hour.

An App that already exists is adopted rather than made again: the server's environment names its id and private key
file (`githubApp.id`, `githubApp.keyFile`), so the key stays in the deployment's own secrets, and the page shows it as
connected; the page's button makes one only where none is named (the user's choice, 2026-12-14).

The App also pushes an update's new lock, over HTTPS with its installation token, in place of the SSH deploy key
(`push_ssh_key`); the commit signing key stays, as pull mode trusts what it signs (the user's choice, 2026-12-14).

**Why.** A personal token is tied to a person, never expires or must be renewed by hand, and has to be written into a
secret file on the right host. An App is scoped to the repositories it is installed on, its tokens last an hour, and
its private key stays with X-Nix.
