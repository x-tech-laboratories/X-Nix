---
title: Agent protocol
sidebar:
  order: 5
---

X-Nix's server and agents speak X-App' agent protocol over one WebSocket, which each agent dials to `/api/agent`.
X-Nix adds two things on top: the **task** every request carries is an `Operation` (plain data, never a command line),
and agents back from pull mode send **pull reports**. The app description is `x_nix_app` in
`src/shared/agent_protocol.ts`:

```ts
export const x_nix_app: AgentApp<Operation> = { name: "x-nix", protocol_version: 2, task_field: "operation", is_task: is_operation };
```

Raise `protocol_version` when an agent and a server of different versions could no longer understand each other.

## Logging in

1. The agent opens the WebSocket with its host's name in the `x-nix-agent-host` header.
2. The hub admits the upgrade only for a host with a key: declared in the config's `hosts[].agent_key`, or made by an
   install (`provisioned_agents`). Config keys win. Every refusal answers 401 with the same text, and the reason goes
   to the server's log; too many sockets still logging in, from everywhere or from one address, answer 503.
3. The server sends `challenge {nonce}`. With a server key (`X_NIX_SERVER_KEY_FILE`, read by `read_server_key` in
   `agents/hub.ts` and given to X-App' hub as `server_key`) the challenge also carries the key's fingerprint and the
   server's signature over the app, host, nonce and fingerprint.
4. An agent with `server_keys` checks that signature against its list before signing anything, and hangs up with
   close code 4009 on a missing or unknown key. It answers `hello {protocol, host, agent_version, runs, signature,
   agent_nonce}`, signing both nonces and the server key's fingerprint, so the login fits only this connection and this
   server. An agent without `server_keys` signs the plain nonce and leaves out `agent_nonce`, as before.
5. The hub checks the signature against the public key line. On success the agent joins the `AgentPool` under its host
   name; on failure the socket closes with one of X-App' `close_codes`. A hello is at most 256 KiB before login.
6. For an agent that sent `agent_nonce`, the hub wraps every later message in an envelope signed over both nonces, a
   counter and the message, and the agent refuses anything unsigned, out of order or replayed. `AgentStatus` says so as
   `signed_messages`, which the host view shows as **Server check**.

The sequence is drawn in [Flows](/developer/flows/#agent-connection-and-login). The server's own host connects the same
way over `ws://127.0.0.1`, unless `localAgent` has the in-process `LocalAgent` serve it, which implements the same
`Agent` interface.

## Requests

After login the server sends requests and the agent answers each with `reply` or `failed`:

| Request  | Body                              | Answer          | Used for                                              |
| -------- | --------------------------------- | --------------- | ----------------------------------------------------- |
| `run`    | `operation`, `stdin`, timeout     | `RunResult`: exit code, stdout, stderr | Quick reads and signals, performed in the agent process (`agent/run.ts`). |
| `start`  | `run_id`, `operation`, `stdin`    | `LongRun`       | Anything slow: starts a runner process (`agent/runner.ts`). |
| `poll`   | `run_id`, `offset`                | `LongRunPoll`: state, exit code, new output from `offset`, next offset | Following a long run. |
| `stop`   | `run_id`                          | `LongRun`       | Stopping a long run.                                  |
| `forget` | `run_id`                          | nothing         | Removing a finished run's folder.                     |
| `runs`   | nothing                           | `LongRun[]`     | Listing what the agent has.                           |

A long run's state is `running`, `exited`, `stopped`, or `lost` (its process is gone without writing an exit status).

A read answers JSON on its stdout, which the server reads with `read_facts(stdout, decode)` (`shared/facts.ts`): each
shape has a decoder (`decode_probe`, `decode_gc`, `decode_boot`, `decode_generations`, `decode_build_products`,
`decode_located_file`) built from the guards in `shared/guards.ts`, which reads every field it expects and falls back
to none, empty or false for one that is missing or of another type, and leaves out list items it cannot read. So an
agent a version older or newer than the server, or a broken one, answers what it can, and nothing of the wrong type
reaches an owner. The pull reports an agent pushes are checked the same way (`pull_reports.ts`).
`stdin` is how secrets travel, such as a new host's private key for an install or the GitHub App's token for a flake
job: the runner reads it from a pipe and it is never written to the run's folder, nor into the job's stored command.

Both sides also exchange `ping` and `pong`, and X-App' stream messages (`stream`, `attach`, `credit`, `cancel`,
`stream_end`), which X-Nix does not use.

## Operations

Every operation is a JSON object with a `kind`; the types are in `src/shared/operations.ts` and the agent dispatches
on `kind` in `src/agent/operations/index.ts`. An operation names *what* to do; the agent decides how, and runs only
programs with argument vectors through `src/agent/programs.ts`.

### Wrappers

| Kind          | Wraps an operation to…                                                                   |
| ------------- | ---------------------------------------------------------------------------------------- |
| `kept_awake`  | Hold `systemd-inhibit --what=sleep` for as long as the inner operation runs.          |
| `timed`       | Stop the inner operation after a time limit, such as `eval_timeout`.                       |
| `nix_config`  | Run the inner operation with `NIX_CONFIG` including a file, for `access_tokens_file`.       |
| `github_token` | Read a GitHub token from the run's `stdin` and hand it on: with `nix`, as `access-tokens = github.com=…` in `NIX_CONFIG`; always to a `github_update` with `https_url` and a pull request with `run_token`. The inner operation gets no `stdin`. Fails when `stdin` holds no token. |

`innermost()` unwraps them, which the server and tests use to see what an operation really does.

### Reads (requests that answer at once)

| Kind           | Answers                                                                    | Sent by            |
| -------------- | -------------------------------------------------------------------------- | ------------------ |
| `probe`        | `ProbeFields`: running and booted system, generation, version, boot parts. | Deployment cycle   |
| `store_probe`  | `GcFields`: filesystem, paths, roots, collection unit and timer, journal summary, profiles. | Host cycle |
| `boot_probe`   | `Boot`: loader, entries, default, next.                                    | Host cycle         |
| `generations`  | `Generation[]` of the system profile.                                      | Generations panel  |
| `products`     | A built path's Hydra build products.                                       | Build history      |
| `locate`       | A product's real path and size, checked to be inside its store path.      | Product download   |
| `piece`        | One base64 piece of a product file.                                        | Product download   |
| `derivations`  | Which planned paths each planned derivation needs, read from `.drv` files. | Live build tree    |
| `cache_holds`  | Whether a cache holds a store path.                                        | Switch from cache  |
| `freeze_runs`  | Freezes or thaws runs, with the Nix daemon processes building for them.    | Force start        |
| `closure_diff` | `nix store diff-closures`, closure sizes, and `nix-diff` when no package changed, between marker lines. | Switch preview |
| `remote_heads` | Where each Git remote's refs point, via `git ls-remote`.                   | Flake input check  |
| `cache_storage` | `CacheStorageFacts`: a cache server's collection unit's last run (`systemctl show`: state, result, start and exit times, exit status) and the used and total bytes of the filesystem a path is on. | Cache cycle |
| `tend_pull_request` | Brings an update's open pull request up to date with its base, sets it to merge, or closes it once its checks fail or it conflicts; with none open, says whether the one it last saw (`watched`) merged or closed. | Flake cycle |
| `programs`     | Runs a list of programs, stopping at the first failure.                    | Many: metadata, reboot, next boot, closure sizes, collection |
| `wake`         | Sends a magic packet with `wakeonlan`.                                     | Wake via another host |
| `confirm_switch`  | Touches the confirmation file in a guarded switch's watch folder.        | Guarded switch     |
| `signal_rollback` | Writes the rollback file with a reason.                                  | Guarded switch     |
| `stop_switch`     | Takes a switch's gate before the switch does, by its run's marker token, so it never begins to change the host; status 1 once the switch has taken it. | Superseding a switch in its build phase |

### Jobs (long runs)

| Kind              | Does                                                                                  |
| ----------------- | ------------------------------------------------------------------------------------- |
| `evaluate`        | `nix flake metadata` (with `--refresh` for a remote flake), then, with `also`, one `nix path-info --derivation` of every named system (its error output under `shared`), then the toplevel from the locked `url` it printed, without `--refresh`: `nix path-info --derivation`, which reads nix's evaluation cache (`nix eval` never does), and `nix-store --query --binding out` of that derivation. Printed between `@@x-nix-eval` markers as `metadata`, `eval` (the store path) and `drv`, which older agents leave out. Usually inside `timed`. |
| `build`           | `nix build` with `--log-format internal-json`, so the server can show live progress.    |
| `switch`          | Pre-switch checks, fetch or build, the pre-switch checks again, watchdog, activation, `post_switch`, health commands; `@@x-nix-switch` markers. See [Flows](/developer/flows/#a-guarded-switch). |
| `github_update`   | Clones a `github:` flake, updates its lock, checks it, commits and pushes: over SSH with `ssh_key`, or, with `https_url`, over HTTPS with the `github_token` wrapper's token, which git gets as an `http.extraheader` through `GIT_CONFIG_*` variables rather than its arguments. A pull request with `run_token` is opened with that token too. With `candidate` (a branch), the check only evaluates, the commit is force-pushed to that branch and named on a line `Candidate <commit> on <branch>`, and a pull request is opened or updated from it but not set to merge, turning off an auto-merge left on it first; an older agent ignores `candidate`. |
| `github_land`     | Lands a candidate an update left on a branch: clones the flake's branch, fetches the candidate branch two commits deep, refuses when it no longer holds `candidate.commit`, then pushes the candidate, or, when the branch moved but kept the lock the candidate started from, commits its `flake.lock` onto the new tip as `github_update` does; refused when that lock changed. Deletes the candidate branch once it landed. Reaches GitHub as `github_update` does. |
| `local_update`    | Updates a local checkout's lock into a spare file, checks it, and copies it over the checkout's. |
| `cache_check`     | Reads the flake's metadata once, evaluates every target from its locked `url` (a toplevel as `evaluate` does) and checks it; `@@x-nix-cache` lines. |
| `cache_build`     | Builds one target, pushes it, checks it.                                              |
| `cache_push`      | Pushes one target, checks it.                                                         |
| `cache_build_all` | `nix-eval-jobs` over every target, builds and pushes each as it is ready, checks all. Kept for servers from before Build all became one `cache_build` per target; today's server never sends it. |
| `install`         | nixos-anywhere, with the agent key placed through `--extra-files`. With `host_key` it puts an `ssh` pinned to that key first on nixos-anywhere's PATH; without it, it runs only when `trust_unknown_host` is true. |
| `media`           | Builds an ISO, netboot files or a kexec tarball and links it under `media_root_dir`.  |

Collections, unchecked local flake updates and rollbacks are `programs` long runs.

### Marker lines

Long runs talk back to the server through lines in their output, which the parsers in `src/server/nixos/` read:

| Marker                    | Written by         | Read by                       |
| ------------------------- | ------------------ | ----------------------------- |
| `@@x-nix-markers`         | the runner and `run.ts`, first | `accepted_prefix()` in `operations.ts` |
| `@@x-nix-eval`            | `evaluate`         | `split_eval_output()`         |
| `@@x-nix-switch`          | `switch`           | `switch_verdict()`            |
| `@@x-nix-cache`           | cache operations   | `parse_report()`              |
| `@@x-nix-diff`            | `closure_diff`     | `parse_diff()`                |
| `@@x-nix-stall`           | the runner (`stalls.ts`), `close_nix_lock_holders` | `stall_note()` in `overdue.ts`, which names what an overdue job waits for |
| `@@x-nix-hardware-config` | `install`          | `parse_hardware_config()`     |
| `@@x-nix-media`           | `media`            | `parse_media_path()`          |

The same output carries text the run does not control: nix's evaluation messages, such as `builtins.trace` from any
flake input, build logs, activation scripts, `post_switch`, Git and SSH. So that none of it can pass for a marker line,
each run gets a marker token:

- The server puts a fresh token of 128 random bits, as hex, in `marker_token` on the operation inside any wrappers,
  with `with_marker_token()`, wherever it starts a long run (`Deployment.launch`, `start_switch`, the held build,
  `Cache.launch`, `Provisioner.launch`, the flake update, the host's collection) and for the closure diff. The job's
  `command` keeps the operation, so `command_marker_token()` gives every parser the token of the job whose output it
  reads.
- An agent that knows tokens prints `@@x-nix-markers <token>` before anything else the run prints, then writes every
  marker line as `<mark> <token> <words…>` (`marker()` in `programs.ts`; report lines keep their tabs after
  `<mark> <token>`). Free text in a marker line, such as a rollback's reason, is kept to one line with `one_line()`.
- A parser reads only lines starting with `<mark> <token>` once the job's output holds the `@@x-nix-markers` line
  with its token. Without that line the run's agent is one too old to know tokens, which ignores the field and prints
  bare `<mark> <words…>` lines, so the parser reads those instead, for that job only. A new agent prints the line
  before anything else, so its run can never be read the old way once it has printed anything at all.
- A switch built on another host shows the build's output in its own job: the build's report is read with the build
  job's token first, and the copied lines that look like marker lines are quoted with `> ` (`quote_markers()`).
- Pull reports are stored as finished jobs that no parser reads.

The token is no secret from the host running the job, which holds the operation; it only has to be unknown to what
the run's programs print. A program running as the agent's user, such as an impure evaluation, or as root, such as an
activation script, can read the run's folder and so the token; such code can do anything the agent can anyway.

Old and new agents and servers mix without a new `protocol_version`, which would make the server refuse every agent not
yet upgraded:

| Agent | Server | What happens |
| ----- | ------ | ------------ |
| old   | old    | Bare marker lines, read as before. |
| new   | old    | No token in the operation, so the agent prints bare marker lines, read as before. |
| old   | new    | The agent ignores the token and prints bare lines without `@@x-nix-markers`; the server reads them the old way for that job. |
| new   | new    | Tokened lines after `@@x-nix-markers`; bare and wrongly tokened lines are ignored. |

A run in flight across an upgrade keeps the runner it started with: a switch that installs a new agent is still
printed by the old runner, without `@@x-nix-markers`, and is read the old way; a job started by an older server has
no token and is read the old way.

## Pull reports

After its `hello`, an agent that switched on its own while the server was away sends
`pulls {pulls: PullReport[]}`. Each report names the run id, the Git remote, branch and revision, the operation, its
times, exit code and the end of its output. A report of a revision the agent refused, because it does not descend from
the deployed revision or lacks an allowed signature, also carries `refused`, the reason, and an empty operation. The
server records each switch as a job and each refusal as an error event on every deployment of that host
(`pull_reports.ts`) and answers `pulls_received {run_ids}`; the agent then drops those from `pull.json`. A server that
does not know `refused` records a refusal as a failed switch whose output is the reason.

## Adding an operation

1. Add its type to the `Operation` union in `src/shared/operations.ts`, and its `kind` to the list `is_operation`
   accepts.
2. Perform it in `src/agent/operations/`, running programs only through `programs.ts`, and add the `case` in
   `operations/index.ts`.
3. Build it on the server in the matching `src/server/nixos/` module, with a parser for what it prints.
4. Add a sudo rule in `nix/sudo-rules.nix` if it needs root, matching the narrowest command line that works.
5. Test the agent side (see `tests/reads.test.ts`, `tests/switch_operation.test.ts`) and the server side against
   `FakeAgent`.
6. Raise `protocol_version` if an older agent would misread it.
