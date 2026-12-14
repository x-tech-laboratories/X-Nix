// Records every revision of a declared flake X-Nix learns of, from whichever place learnt it: a read of the flake's
// metadata, an update's end, the head watcher seeing the flake's branch move, a push webhook, or an evaluation or cache
// check that read the flake itself. Each is one row of `flake_revisions` per commit, or per narHash for a flake with no
// commit, such as a path: flake; seeing it again only fills in what was not known of it.
//
// A revision that is the new head of the branch is placed on it. Its `position` orders it, larger being newer, by Git
// history rather than by when X-Nix read it: with the server's GitHub App connected and a github: flake, GitHub's
// compare of the last revision on the branch with the new head says how far ahead it is (`ahead_by`), and a head that
// is behind or has diverged (a reset or a force push) takes every revision past the merge base off the branch as
// abandoned, placing the new head after the merge base. Positions count commits relative to the first revision
// recorded, not from the branch's root, which keeps them small and needs no extra query; comparing them is all they
// are for. Without the App, or for a flake outside GitHub, or when GitHub cannot answer, the head is placed after the
// largest position yet (the order it was seen in), and a commit seen before keeps its place, since a reset cannot be
// told from a stale read without Git's history.

// ── Imports ──────────────────────────────────────────────────────────────────

import type { FlakeMetadata } from "./nixos/flake.ts";
import type { FlakeRevision, RevisionSource, SeenRevision, Store } from "./store.ts";

// ── Shapes ───────────────────────────────────────────────────────────────────

// How GitHub's compare of a base commit with a head commit answered, as far as ordering needs it.
export interface Comparison {
  status: "ahead" | "behind" | "identical" | "diverged";
  ahead_by: number;
  behind_by: number;
}

// What the recorder asks of the server's GitHub App: the comparison of two commits of a repository, or null when it
// holds no App or none of its tokens reaches the repository.
export interface RevisionCompare {
  compare(repository: string, base: string, head: string): Promise<Comparison | null>;
}

export interface RevisionOptions {
  store: Store;
  // The server's GitHub App, or null without one.
  github?: RevisionCompare | null;
  // The GitHub repository a declared flake follows, such as "x-tech-laboratories/X-Nix", or null for one outside GitHub.
  repository?: (flake_id: string) => string | null;
  // Called with each failure to ask GitHub, so it can be logged; the revision is then placed in the order seen.
  warn?: (message: string) => void;
  now?: () => number;
}

// A revision as a writer saw it, and whether it is the head of the flake's branch now, which places it there; a commit
// only a pinned deployment evaluated is not.
export interface Sighting {
  flake_id: string;
  commit: string;
  nar_hash?: string | null;
  last_modified_epoch?: number | null;
  committed_epoch?: number | null;
  seen_by: RevisionSource;
  seen_by_job_id?: number | null;
  head: boolean;
}

// ── Identity ─────────────────────────────────────────────────────────────────

// The identity of the revision a read of the flake's metadata found: its commit when it has a clean one, else its
// narHash, as for a path: flake or a checkout with uncommitted changes, whose dirty revision stays the same while its
// content changes; null when the read found neither.
export function revision_identity(metadata: Pick<FlakeMetadata, "revision" | "nar_hash">): string | null {
  const revision = metadata.revision;
  if (revision !== null && /^[0-9a-f]{40}$/.test(revision)) return revision;
  return metadata.nar_hash ?? revision;
}

// The sighting of the revision a read of the flake's metadata found, or null when it found none.
export function sighting_of(
  flake_id: string, metadata: Pick<FlakeMetadata, "revision" | "nar_hash" | "last_modified_epoch">, seen_by: RevisionSource, seen_by_job_id: number | null, head: boolean,
): Sighting | null {
  const commit = revision_identity(metadata);
  if (commit === null) return null;
  // A git flake's lastModified is its commit's time; a flake with no commit has no commit time.
  const committed_epoch = commit === metadata.revision ? metadata.last_modified_epoch : null;
  return { flake_id, commit, nar_hash: metadata.nar_hash, last_modified_epoch: metadata.last_modified_epoch, committed_epoch, seen_by, seen_by_job_id, head };
}

// ── Recorder ─────────────────────────────────────────────────────────────────

export class RevisionRecorder {
  private readonly store: Store;
  private readonly github: RevisionCompare | null;
  private readonly repository: (flake_id: string) => string | null;
  private readonly warn: (message: string) => void;
  private readonly now: () => number;
  // Each flake's revisions are recorded one at a time, so two writers seeing the same head never place it twice.
  private readonly queues = new Map<string, Promise<unknown>>();

  constructor(options: RevisionOptions) {
    this.store = options.store;
    this.github = options.github ?? null;
    this.repository = options.repository ?? (() => null);
    this.warn = options.warn ?? (() => {});
    this.now = options.now ?? (() => Math.floor(Date.now() / 1000));
  }

  // Keeps the revision, placing it on its branch when it is the branch's head, and answers it as kept.
  record(sighting: Sighting): Promise<FlakeRevision> {
    const previous = this.queues.get(sighting.flake_id) ?? Promise.resolve();
    const next = previous.then(() => this.keep(sighting), () => this.keep(sighting));
    const settled = next.catch(() => {});
    this.queues.set(sighting.flake_id, settled);
    // The last of a flake's queue forgets it once nothing follows, so the map holds only flakes being recorded.
    void settled.then(() => {
      if (this.queues.get(sighting.flake_id) === settled) this.queues.delete(sighting.flake_id);
    });
    return next;
  }

  private async keep(sighting: Sighting): Promise<FlakeRevision> {
    const latest = this.store.latest_revision(sighting.flake_id);
    const seen: SeenRevision = {
      flake_id: sighting.flake_id, commit: sighting.commit, nar_hash: sighting.nar_hash ?? null, last_modified_epoch: sighting.last_modified_epoch ?? null,
      committed_epoch: sighting.committed_epoch ?? null, parent_commit: null, seen_by: sighting.seen_by, seen_by_job_id: sighting.seen_by_job_id ?? null,
    };
    const known = this.store.revision_by_commit(sighting.flake_id, sighting.commit);
    // A revision not at the head, or the head already placed as the newest on the branch, keeps its place.
    if (!sighting.head || (known !== null && latest !== null && known.id === latest.id)) return this.store.upsert_revision(seen, this.now());
    const comparison = latest === null ? null : await this.compare(sighting.flake_id, latest.commit, sighting.commit);
    // A commit seen before cannot be placed again without Git's history, which only GitHub's compare gives here.
    if (known !== null && comparison === null && !known.abandoned && known.position !== null) return this.store.upsert_revision(seen, this.now());
    if (comparison !== null && comparison.status === "ahead" && comparison.ahead_by === 1) seen.parent_commit = latest!.commit;
    const kept = this.store.upsert_revision(seen, this.now());
    const position = this.place(sighting.flake_id, latest, comparison);
    this.store.place_revision(kept.id, position);
    return this.store.revision(kept.id)!;
  }

  // The position of a new head of the branch, taking the revisions a reset or force push dropped off the branch.
  private place(flake_id: string, latest: FlakeRevision | null, comparison: Comparison | null): number {
    if (latest === null || comparison === null) return (this.store.highest_position(flake_id) ?? 0) + 1;
    const base = latest.position! - comparison.behind_by;
    if (comparison.behind_by > 0) this.store.abandon_revisions_after(flake_id, base);
    return base + comparison.ahead_by;
  }

  // GitHub's comparison of the last revision on the branch with the new head, or null when it cannot be asked; a
  // failure to ask is passed to warn.
  private async compare(flake_id: string, base: string, head: string): Promise<Comparison | null> {
    const repository = this.repository(flake_id);
    if (this.github === null || repository === null || !is_commit(base) || !is_commit(head)) return null;
    try {
      return await this.github.compare(repository, base, head);
    } catch (error) {
      this.warn(`Could not ask GitHub how ${head.slice(0, 12)} follows ${base.slice(0, 12)} in ${repository}, so it is placed in the order seen: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  }
}

function is_commit(text: string): boolean {
  return /^[0-9a-f]{40}$/.test(text);
}
