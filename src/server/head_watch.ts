// The head watcher: finds new revisions within seconds without webhooks, by asking GitHub where the branches X-Nix
// follows point. Every `X_NIX_HEAD_POLL` (10 seconds by default) it sends one GraphQL query to GitHub, with an
// installation token of the server's GitHub App, that asks through one alias per repository for the head commit of
// each flake's own branch and of every input's branch in each flake's lock. One query costs about one point of the
// token's 5,000 points an hour, however many repositories it names. What it finds goes to each flake, which reads
// itself when its own branch moved and updates or notes the inputs that moved (see flake.ts).
//
// A repository or branch GitHub will not answer for, such as a public repository outside the App's installations when
// its token does not reach those, is handed back to the flake, which asks it with anonymous `git ls-remote` every few
// minutes instead. A failed query, or one GitHub turns away for its rate limit, makes the watcher wait longer each time,
// or until the limit resets, and inputs fall back to `git ls-remote` once it has not answered for a while. With no App
// connected, or one installed nowhere, the watcher is off and every flake checks its inputs as it did without it.

// ── Imports ──────────────────────────────────────────────────────────────────

import type { GithubInstallation, HeadWatchView } from "../shared/api_types.ts";
import type { Flake, WatchedHead, WatchedHeads } from "./flake.ts";
import { github_repository } from "./nixos/flake.ts";

export type { HeadWatchView } from "../shared/api_types.ts";

// ── Shapes ───────────────────────────────────────────────────────────────────

// What the watcher needs of the server's GitHub App.
export interface HeadWatchApp {
  // Throws when the App is named but cannot be used, and answers null when none is connected.
  credentials(): unknown;
  installations(): Promise<GithubInstallation[]>;
  installation_token(installation_id: number): Promise<string>;
}

export interface HeadWatchOptions {
  app: HeadWatchApp;
  flakes: () => Iterable<Flake>;
  // How often to ask, in seconds; null never asks.
  interval: number | null;
  fetcher?: typeof fetch;
  now?: () => number;
}

// A branch on GitHub: the repository's owner and name, and the branch, or null for its default branch.
interface Branch {
  owner: string;
  name: string;
  branch: string | null;
}

// What GitHub answered for each branch, by branch key: its head, or null when it would not say.
type Answers = Map<string, WatchedHead | null>;

const graphql_url = "https://api.github.com/graphql";

// The longest the watcher waits after failures, and how long a list of installations is kept.
const longest_back_off_in_seconds = 900;
const installations_lifetime_in_seconds = 600;

// While the watcher is off, it looks again this often whether an App was connected.
const off_interval_in_seconds = 60;

// Inputs go back to `git ls-remote` once the watcher has not answered for this many intervals, and at least this long.
const stale_intervals = 6;
const shortest_stale_in_seconds = 300;

// Below this many points left, the watcher waits for the hour's budget to reset.
const reserve_points = 10;

// ── Branches ─────────────────────────────────────────────────────────────────

function branch_key(branch: Branch): string {
  return `${branch.owner}/${branch.name}#${branch.branch ?? ""}`.toLowerCase();
}

// The GitHub repository and branch an input's remote follows, or null for one outside GitHub or one that follows a
// ref other than a branch, which `git ls-remote` keeps asking.
export function input_branch(remote: { url: string; ref: string | null }): Branch | null {
  const match = /^https:\/\/github\.com\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/.exec(remote.url);
  if (match === null) return null;
  const ref = remote.ref;
  if (ref !== null && ref.startsWith("refs/") && !ref.startsWith("refs/heads/")) return null;
  return { owner: match[1]!, name: match[2]!, branch: ref === null ? null : ref.replace(/^refs\/heads\//, "") };
}

// The branch a github: flake follows, or null for any other flake.
export function own_branch(url: string): Branch | null {
  const repository = github_repository(url);
  if (repository === null) return null;
  const [owner, name] = repository.name.split("/");
  return { owner: owner!, name: name!, branch: repository.branch };
}

// The branches a flake follows: its own, and each of its inputs'.
function flake_branches(flake: Flake): { own: Branch | null; inputs: Map<string, Branch> } {
  const inputs = new Map<string, Branch>();
  for (const input of flake.reading()?.inputs ?? []) {
    const branch = input.remote == null ? null : input_branch(input.remote);
    if (branch !== null) inputs.set(input.name, branch);
  }
  return { own: own_branch(flake.settings.url), inputs };
}

// ── Query ────────────────────────────────────────────────────────────────────

const head_fields = "target { oid ... on Commit { committedDate } }";

// One GraphQL query asking for the head of every branch, one alias per repository and one per branch within it, with
// every owner, name and branch passed as a variable rather than written into the query.
export function heads_query(branches: Branch[]): { query: string; variables: Record<string, string>; aliases: Map<string, string[]> } {
  const repositories = new Map<string, { owner: string; name: string; branches: Branch[] }>();
  for (const branch of branches) {
    const key = `${branch.owner}/${branch.name}`.toLowerCase();
    const entry = repositories.get(key) ?? { owner: branch.owner, name: branch.name, branches: [] };
    if (!entry.branches.some((known) => branch_key(known) === branch_key(branch))) entry.branches.push(branch);
    repositories.set(key, entry);
  }
  const declarations: string[] = [];
  const parts: string[] = [];
  const variables: Record<string, string> = {};
  // Each branch key's path in the answer: the repository's alias, then the branch's.
  const aliases = new Map<string, string[]>();
  [...repositories.values()].forEach((repository, index) => {
    declarations.push(`$o${index}: String!`, `$n${index}: String!`);
    variables[`o${index}`] = repository.owner;
    variables[`n${index}`] = repository.name;
    const fields = repository.branches.map((branch, inner) => {
      if (branch.branch === null) {
        aliases.set(branch_key(branch), [`r${index}`, "d"]);
        return `d: defaultBranchRef { ${head_fields} }`;
      }
      declarations.push(`$q${index}_${inner}: String!`);
      variables[`q${index}_${inner}`] = `refs/heads/${branch.branch}`;
      aliases.set(branch_key(branch), [`r${index}`, `b${inner}`]);
      return `b${inner}: ref(qualifiedName: $q${index}_${inner}) { ${head_fields} }`;
    });
    parts.push(`r${index}: repository(owner: $o${index}, name: $n${index}) { ${fields.join(" ")} }`);
  });
  const query = `query(${declarations.join(", ")}) { rateLimit { cost remaining resetAt } ${parts.join(" ")} }`;
  return { query, variables, aliases };
}

interface GraphqlAnswer {
  data?: Record<string, unknown> | null;
  errors?: { message?: string }[];
}

// Each branch's head from the answer, or null where GitHub gave none.
export function read_heads(answer: GraphqlAnswer, aliases: Map<string, string[]>): Answers {
  const heads: Answers = new Map();
  for (const [key, [repository, branch]] of aliases) {
    const ref = as_object(as_object(answer.data?.[repository!])?.[branch!]);
    const target = as_object(ref?.target);
    const oid = typeof target?.oid === "string" && /^[0-9a-f]{40}$/.test(target.oid) ? target.oid : null;
    const committed = typeof target?.committedDate === "string" ? Date.parse(target.committedDate) : Number.NaN;
    heads.set(key, oid === null ? null : { revision: oid, committed_epoch: Number.isNaN(committed) ? null : Math.floor(committed / 1000) });
  }
  return heads;
}

// ── Watcher ──────────────────────────────────────────────────────────────────

class WatchError extends Error {
  // How long to wait before asking again, when GitHub said.
  readonly wait_in_seconds: number | null;

  constructor(message: string, wait_in_seconds: number | null = null) {
    super(message);
    this.wait_in_seconds = wait_in_seconds;
  }
}

export class HeadWatcher {
  private readonly options: HeadWatchOptions;
  private readonly fetcher: typeof fetch;
  private readonly now: () => number;
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private failures = 0;
  private installations: { found: GithubInstallation[]; epoch: number } | null = null;
  // The flakes whose last poll is still being taken, so a slow flake is not handed a second one meanwhile.
  private readonly taking = new Set<string>();
  private status: HeadWatchView;

  constructor(options: HeadWatchOptions) {
    this.options = options;
    this.fetcher = options.fetcher ?? fetch;
    this.now = options.now ?? (() => Math.floor(Date.now() / 1000));
    this.status = {
      state: "off", detail: options.interval === null ? "X_NIX_HEAD_POLL is off" : "Not started yet", interval: options.interval,
      polled_epoch: null, next_epoch: null, branches: 0, refused: [], rate_remaining: null,
    };
  }

  view(): HeadWatchView {
    return { ...this.status, refused: [...this.status.refused] };
  }

  start(): void {
    if (this.options.interval === null || this.running) return;
    this.running = true;
    this.schedule(0);
  }

  stop(): void {
    this.running = false;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }

  private schedule(seconds: number): void {
    if (!this.running) return;
    this.timer = setTimeout(() => void this.tick(), seconds * 1000);
  }

  private async tick(): Promise<void> {
    const wait = await this.poll();
    this.schedule(wait);
  }

  // Asks GitHub once and hands each flake what it found; answers how many seconds to wait before asking again.
  async poll(): Promise<number> {
    const interval = this.options.interval;
    if (interval === null) return off_interval_in_seconds;
    const off = this.why_off();
    if (off !== null) return this.turn_off(off);
    const flakes = [...this.options.flakes()];
    const followed = flakes.map((flake) => ({ flake, ...flake_branches(flake) }));
    const branches = followed.flatMap(({ own, inputs }) => [...(own === null ? [] : [own]), ...inputs.values()]);
    try {
      const installations = await this.installations_now();
      if (installations.length === 0) return this.turn_off("The GitHub App is not installed on any account, so the inputs are checked with git ls-remote");
      if (branches.length === 0) {
        this.succeeded(0, [], null, interval);
        return interval;
      }
      const token = await this.options.app.installation_token(this.preferred(installations, followed.map(({ own }) => own)).id);
      const { heads, remaining, reset_epoch } = await this.ask(token, branches);
      const refused = new Set<string>();
      for (const { flake, own, inputs } of followed) {
        const found: WatchedHeads = { own: own === null ? null : heads.get(branch_key(own)) ?? null, inputs: new Map(), refused: new Set() };
        for (const [name, branch] of inputs) {
          const head = heads.get(branch_key(branch)) ?? null;
          if (head === null) {
            found.refused.add(name);
            refused.add(`${branch.owner}/${branch.name}`);
          } else {
            found.inputs.set(name, head);
          }
        }
        this.hand(flake, found);
      }
      const wait = remaining !== null && remaining < reserve_points && reset_epoch !== null ? Math.max(interval, reset_epoch - this.now()) : interval;
      this.succeeded(new Set(branches.map(branch_key)).size, [...refused].sort(), remaining, wait);
      return wait;
    } catch (error) {
      return this.failed(error as Error, flakes, interval);
    }
  }

  // Why the watcher cannot ask, or null when it can.
  private why_off(): string | null {
    try {
      if (this.options.app.credentials() === null) return "No GitHub App is connected, so the inputs are checked with git ls-remote";
    } catch (error) {
      return (error as Error).message;
    }
    return null;
  }

  private turn_off(detail: string): number {
    for (const flake of this.options.flakes()) void flake.take_watched_heads(null);
    this.installations = null;
    this.failures = 0;
    this.status = { ...this.status, state: "off", detail, next_epoch: this.now() + off_interval_in_seconds, branches: 0, refused: [] };
    return off_interval_in_seconds;
  }

  private succeeded(branches: number, refused: string[], remaining: number | null, wait: number): void {
    this.failures = 0;
    const detail = wait > this.options.interval! ? `Waiting for GitHub's hourly budget to reset, with ${remaining} points left` : null;
    this.status = { ...this.status, state: "watching", detail, polled_epoch: this.now(), next_epoch: this.now() + wait, branches, refused, rate_remaining: remaining ?? this.status.rate_remaining };
  }

  // Waits twice as long after each failure in a row, or as long as GitHub said, and hands the inputs back to
  // `git ls-remote` once the last good answer is old.
  private failed(error: Error, flakes: Flake[], interval: number): number {
    this.failures += 1;
    // A failed call may have come from a list of installations that changed.
    this.installations = null;
    const said = error instanceof WatchError ? error.wait_in_seconds : null;
    const wait = Math.min(longest_back_off_in_seconds, said ?? interval * 2 ** this.failures);
    const stale = Math.max(shortest_stale_in_seconds, interval * stale_intervals);
    if (this.status.polled_epoch === null || this.now() - this.status.polled_epoch >= stale) {
      for (const flake of flakes) void flake.take_watched_heads(null);
    }
    this.status = { ...this.status, state: "backing_off", detail: error.message.slice(0, 400), next_epoch: this.now() + wait };
    return wait;
  }

  // Hands a flake what the poll found for it, unless it is still taking the last one.
  private hand(flake: Flake, heads: WatchedHeads): void {
    if (this.taking.has(flake.id)) return;
    this.taking.add(flake.id);
    void flake.take_watched_heads(heads).catch((error: Error) => console.error(`Taking the watched heads failed for ${flake.id}:`, error)).finally(() => this.taking.delete(flake.id));
  }

  private async installations_now(): Promise<GithubInstallation[]> {
    const kept = this.installations;
    if (kept !== null && this.now() - kept.epoch < installations_lifetime_in_seconds) return kept.found;
    const found = await this.options.app.installations();
    this.installations = { found, epoch: this.now() };
    return found;
  }

  // The installation on the account owning the most flakes' own repositories, else the first.
  private preferred(installations: GithubInstallation[], owns: (Branch | null)[]): GithubInstallation {
    const counts = new Map<string, number>();
    for (const own of owns) if (own !== null) counts.set(own.owner.toLowerCase(), (counts.get(own.owner.toLowerCase()) ?? 0) + 1);
    const ranked = [...installations].sort((first, second) => (counts.get(second.account.toLowerCase()) ?? 0) - (counts.get(first.account.toLowerCase()) ?? 0));
    return ranked[0]!;
  }

  private async ask(token: string, branches: Branch[]): Promise<{ heads: Answers; remaining: number | null; reset_epoch: number | null }> {
    const { query, variables, aliases } = heads_query(branches);
    const answer = await this.fetcher(graphql_url, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json", "user-agent": "X-Nix" },
      body: JSON.stringify({ query, variables }),
    });
    if (!answer.ok) throw refusal(answer, (await answer.text()).slice(0, 300), this.now());
    const body = (await answer.json()) as GraphqlAnswer;
    if (body.data == null) throw new WatchError(`GitHub answered the query without data: ${body.errors?.map((error) => error.message).join("; ") || "no reason given"}`);
    const rate = as_object(body.data.rateLimit);
    const remaining = typeof rate?.remaining === "number" ? rate.remaining : null;
    const reset = typeof rate?.resetAt === "string" ? Date.parse(rate.resetAt) : Number.NaN;
    return { heads: read_heads(body, aliases), remaining, reset_epoch: Number.isNaN(reset) ? null : Math.floor(reset / 1000) };
  }
}

// Why GitHub turned the query away, with how long it asked to wait when it said: Retry-After, or the reset of a
// spent rate limit.
function refusal(answer: Response, text: string, now: number): WatchError {
  const retry_after = Number(answer.headers.get("retry-after") ?? Number.NaN);
  const reset = Number(answer.headers.get("x-ratelimit-reset") ?? Number.NaN);
  const spent = answer.headers.get("x-ratelimit-remaining") === "0";
  const wait = Number.isFinite(retry_after) ? retry_after : spent && Number.isFinite(reset) ? Math.max(1, reset - now) : null;
  const limited = answer.status === 429 || (answer.status === 403 && (spent || /rate limit/i.test(text)));
  return new WatchError(`${limited ? "GitHub's rate limit turned the query away" : "GitHub refused the query"} (${answer.status}): ${text}`, wait);
}

function as_object(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}
