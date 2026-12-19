---
title: Integrations
sidebar:
  order: 13
---

## Push webhook

With `webhookSecretFile` (`X_NIX_WEBHOOK_SECRET_FILE`) set, `POST /api/webhook` takes push deliveries from a forge.
A push:

- evaluates at once every deployment whose flake follows the pushed repository and branch, instead of waiting for
  `eval_interval` (a deployment of a declared flake evaluates the new revision once the read below records it);
- reads every such flake again;
- updates at once every flake with a watched input following the pushed branch, so a webhook on an input's own
  repository skips even the input check's wait.

A `github:`, `gitlab:` or `sourcehut:` flake, or a `git+https://` or `git+ssh://` one, follows its repository. A flake
naming no branch follows the default branch, and a pinned one follows nothing. Pushes to one deployment within
`webhookDebounce` start one evaluation, and an address sending ten unsigned deliveries is turned away for five minutes. A
signed delivery sent again within a day, by the forge retrying or by anyone who caught it, is taken only once.

- **GitHub**: Settings → Webhooks → Add webhook, payload URL `https://nix.example.org/api/webhook`, content type
  `application/json`, the secret file's contents as the secret, just the push event.
- **Forgejo or Gitea**: Settings → Webhooks → Add webhook → Forgejo (or Gitea), the same URL, `POST` with
  `application/json`, the secret as the secret, push events. Forgejo's "Authorization header" may instead hold
  `Bearer <secret>`.
- **GitLab**: the secret goes in the secret token, which GitLab sends as `X-Gitlab-Token`.

## GitHub App

X-Nix reaches GitHub as a GitHub App of its own rather than with a personal token: the App's private key signs a
short request for an installation token, which lasts an hour and reaches only the accounts the App is installed on.
Settings → GitHub shows the App, where it is installed, and whether its token reads public repositories it is not
installed on, such as nixpkgs, which X-Nix tries on nixpkgs itself; where GitHub refuses, X-Nix reads them anonymously
with `git ls-remote` instead.

- **Make one on the page.** Settings → GitHub → **Make GitHub App** opens GitHub in your browser to make
  a private App with no webhook, allowed to read and write contents and pull requests and to read checks and Actions (for
  [`wait_for_cache`](/user/flakes/#waiting-for-caches)). Give an
  organisation to make it under one you administer. GitHub sends your browser back to X-Nix, which keeps the App's id
  and private key in the state folder (`github-app.json`, `github-app.pem`, readable only by the server), then sends
  you on to install it on your repositories. Only your browser makes those trips, so this works on a server GitHub
  cannot reach. Disconnect forgets the App here; delete it on GitHub too.
- **Use one that exists.** Set `githubApp.id` and `githubApp.keyFile` (`X_NIX_GITHUB_APP_ID`,
  `X_NIX_GITHUB_APP_KEY_FILE`) to the App's id and private key. The page then shows that App and cannot make or
  disconnect another.

```nix
services.x-nix.githubApp = {
  id = 1234567;
  keyFile = config.sops.secrets.x_nix_github_app_key.path;
};
```

Once the App is installed, the server watches the branches its flakes follow through it: every `headPoll`
(`X_NIX_HEAD_POLL`, 10 seconds by default) one GraphQL query asks for the head of each `github:` flake's branch and of
every GitHub input's branch, with the token of the installation on the account owning most of the flakes. A flake
whose branch moved is read at once, and an input that moved is updated at once or on its schedule, as
[Branch heads on GitHub](/user/flakes/#branch-heads-on-github) describes. That needs no webhook, so it works on a
server GitHub cannot reach.

Once the App is connected, every flake job that reaches GitHub goes through it: the server takes an installation token
right before each read, update or pull request upkeep and hands it to that run alone, on the run's standard input,
never in the job's stored command or output. Nix fetches with it, the update pushes its lock over HTTPS with it in
place of the deploy key, and the update's pull request is opened and merged with it. Install the App on each flake's
repository with **Contents** and **Pull requests** set to read and write. Where it is not installed, a flake's own
`push_ssh_key`, `github_app_id` and `access_tokens_file` still apply; see
[the server's GitHub App](/user/flakes/#the-servers-github-app) for the details.

## Monitoring

A monitoring app reads what X-Nix already knows rather than evaluating the flake again, with a read-only token
(`Authorization: Bearer xn_…`), such as one [declared in the config](/user/users-and-access/#tokens):

- `GET /api/drift` answers, for each deployment, whether its host runs the system its flake evaluates to. `state` is
  `in_sync`, `drifted`, `evaluating` (a fresh evaluation runs or is due first), `eval_failed`, `unavailable` (the host,
  or the host evaluating for it, could not be reached) or `unknown` (nothing read yet), with the running and target
  store paths, whether a reboot is needed, and `drift_since_epoch` or `in_sync_since_epoch`.
- `GET /api/coverage` answers, for each cache, whether it holds every target built from the flake's latest revision:
  each target's `state` is `pushed`, `partly_pushed` (built, but the cache lacks `missing_count` of its paths),
  `not_built`, `eval_failed` or `unchecked`, and `counts` gives how many targets are in each.

Both answer from the last cycle; neither starts an evaluation or a check. MCP offers them as `get_drift` and
`get_coverage`.

## Notifications

X-Nix sends a notification when a job runs [overdue](/user/jobs-and-builds/#overdue-jobs), to every channel in the
config's `notifications` list:

```json
"notifications": [{ "type": "ntfy", "topic": "x-nix", "token_file": "/var/lib/x-nix/ntfy-token" }]
```

| Type      | Settings                                                                                       |
|-----------|------------------------------------------------------------------------------------------------|
| `ntfy`    | `topic` or `topic_file`, `url` (default `https://ntfy.sh`), `token` or `token_file`, or `username` with `password` or `password_file`, `priority` (1-5 or a name; by default by the notification's level), `tags`. |
| `webhook` | `url` or `url_file`, `method`, `headers`, `bearer_token` or `bearer_token_file`, and a `payload` template whose `{title}`, `{body}` and `{level}` are filled in; JSON of those three by default. |
| `mail`    | `host`, `security` (`starttls`, `tls` or `none`; default `starttls`), `port` (by default the security's), `username` with `password` or `password_file`, `from` (default the username), `to` (one address or a list), `subject_prefix`; the title is the subject and the body the text. |
| `apprise` | `urls`, or `urls_file` with one per line; needs the `apprise` program on the service's PATH (add it with `path`). |

Prefer the `_file` form of each secret, so the secret stays out of the config.

## Monitoring X-Nix

`GET /api/health` answers without a sign-in with the server's name, version and start time, for any HTTP check such as
X-Monitor's.

`GET /api/ready` also answers without a sign-in: 200 `{ ready: true }` once the services have started, the database
answers and the poller has begun a cycle within three of its shortest intervals plus five minutes; otherwise 503 with
the `problems` it found. Point a load balancer's or orchestrator's readiness probe at it.

### Prometheus

`GET /api/metrics` serves X-Nix's state in Prometheus' text format to any signed-in user or token; make a read-only
token for the scraper under your account's tokens and keep it in a file only Prometheus reads:

```yaml
scrape_configs:
  - job_name: x-nix
    scheme: https
    metrics_path: /api/metrics
    authorization:
      type: Bearer
      credentials_file: /etc/prometheus/x-nix-bearer
    static_configs:
      - targets: ["x-nix.example.org"]
```

| Metric | Labels | What |
|--------|--------|------|
| `x_nix_deployment_drift` | `deployment`, `host`, `state` | 1 for the deployment's [drift state](#monitoring), 0 for the others. |
| `x_nix_deployment_drift_since_timestamp_seconds` | `deployment`, `host` | Since when a drifting deployment's host has run another system. |
| `x_nix_deployment_reboot_required` | `deployment`, `host` | 1 when the host needs a reboot. |
| `x_nix_cache_targets` | `cache`, `state` | How many of the cache's targets are in each [coverage state](#monitoring). |
| `x_nix_agent_connected` | `host` | 1 while the host's agent is connected. |
| `x_nix_agent_gone_since_timestamp_seconds` | `host` | Since when an absent agent has been gone. |
| `x_nix_agents` | `state` (`connected`, `gone`) | How many declared agents are in each state. |
| `x_nix_jobs_running` | `kind` | Running jobs of each kind. |
| `x_nix_job_duration_seconds` (summary: `_count`, `_sum`) | `kind`, `outcome` (`succeeded`, `failed`, `stopped`, `superseded`) | Finished jobs and the seconds they took together. |
| `x_nix_rollbacks` | `deployment`, `how` (`manual`, `automatic`), `outcome` | Rollbacks someone started that ended (one stopped is not counted), and guarded switches that rolled themselves back. |
| `x_nix_fleet_runs` | `state` | Fleet runs in each state (`running`, `succeeded`, `failed`, `stopped`). |
| `x_nix_fleet_frozen` | | 1 while the owner has [frozen the fleet](/user/fleet/#freezing-the-fleet), else 0. |
| `x_nix_last_successful_poll_timestamp_seconds` | `owner`, `kind` | When each host's, flake's, deployment's and cache's last cycle ended without an error. |
| `x_nix_poller_last_tick_timestamp_seconds` | | When the poller last began a cycle. |

Job and rollback counts cover the history X-Nix keeps (`X_NIX_HISTORY_RETENTION`), so they fall when old history is
pruned, which `rate()` and `increase()` take as a reset. An alert on a deployment drifting for a day:

```yaml
- alert: DeploymentDrifting
  expr: x_nix_deployment_drift{state="drifted"} == 1 and time() - x_nix_deployment_drift_since_timestamp_seconds > 86400
```

## Backups

X-Nix's database holds the owner's sessions and tokens, and every job, event, build and
reading. It is backed up once a day into `<state dir>/backups`, keeping the last 14 daily copies. Under **Backups** on
the Settings page, the owner changes that schedule, backs up by hand, restores, or deletes a backup.

![Backups on the Settings page](/assets/screenshots/backups.png)

A restore first backs up the current data, then restarts the server, which comes back with the backup in place of the
database.

Your flakes, hosts, deployments and caches come from the config file, not the database, so keep the config in your
flake as you would any other.
