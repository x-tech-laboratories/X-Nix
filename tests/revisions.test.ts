import { describe, expect, it } from "vitest";

import { prune_history } from "../src/server/retention.ts";
import { revision_identity, RevisionRecorder, sighting_of, type Comparison, type RevisionCompare, type Sighting } from "../src/server/revisions.ts";
import { Store } from "../src/server/store.ts";
import { older, revision_of, stale } from "../src/server/supersede.ts";

// ── Setup ────────────────────────────────────────────────────────────────────

const now = 1_800_000_000;
const commit = (letter: string) => letter.repeat(40);

// A head of the flake "config" seen by a read.
function head(letter: string, values: Partial<Sighting> = {}): Sighting {
  return { flake_id: "config", commit: commit(letter), seen_by: "read", head: true, ...values };
}

// A GitHub whose compare answers from a table of "base...head" letters, recording each question.
function fake_compare(answers: Record<string, Comparison | Error | null>) {
  const asked: string[] = [];
  const github: RevisionCompare = {
    compare: async (repository, base, head_commit) => {
      const key = `${base[0]}...${head_commit[0]}`;
      asked.push(`${repository} ${key}`);
      const answer = answers[key];
      if (answer instanceof Error) throw answer;
      return answer ?? null;
    },
  };
  return { github, asked };
}

function recorder(github: RevisionCompare | null = null, repository: string | null = "owner/config") {
  const store = new Store(":memory:");
  const warnings: string[] = [];
  const revisions = new RevisionRecorder({ store, github, repository: () => repository, warn: (message) => warnings.push(message), now: () => now });
  // Each revision of config as [first letter of its commit, position, abandoned], newest first.
  const listed = () => store.revisions("config").map((revision) => [revision.commit[0], revision.position, revision.abandoned]);
  return { store, revisions, warnings, listed };
}

const ahead = (by: number): Comparison => ({ status: "ahead", ahead_by: by, behind_by: 0 });

// ── Identity ─────────────────────────────────────────────────────────────────

describe("a revision's identity", () => {
  it("is its clean commit, else its narHash, as for a path: flake or a dirty checkout", () => {
    expect(revision_identity({ revision: commit("a"), nar_hash: "sha256-x" })).toBe(commit("a"));
    expect(revision_identity({ revision: `${commit("a")}-dirty`, nar_hash: "sha256-x" })).toBe("sha256-x");
    expect(revision_identity({ revision: null, nar_hash: "sha256-x" })).toBe("sha256-x");
    expect(revision_identity({ revision: "abc-dirty", nar_hash: null })).toBe("abc-dirty");
    expect(revision_identity({ revision: null, nar_hash: null })).toBeNull();
  });

  it("gives a git flake's lastModified as its commit time, and none to a flake named by its narHash", () => {
    expect(sighting_of("config", { revision: commit("a"), nar_hash: "sha256-x", last_modified_epoch: 5 }, "update", 9, true)).toEqual({
      flake_id: "config", commit: commit("a"), nar_hash: "sha256-x", last_modified_epoch: 5, committed_epoch: 5, seen_by: "update", seen_by_job_id: 9, head: true,
    });
    expect(sighting_of("config", { revision: null, nar_hash: "sha256-x", last_modified_epoch: 5 }, "read", null, true)?.committed_epoch).toBeNull();
    expect(sighting_of("config", { revision: null, nar_hash: null, last_modified_epoch: 5 }, "read", null, true)).toBeNull();
  });
});

// ── Store ────────────────────────────────────────────────────────────────────

describe("the kept revisions", () => {
  it("keep one row per flake and commit, filling in only what was not known and keeping who saw it first", () => {
    const store = new Store(":memory:");
    const seen = { flake_id: "config", commit: commit("a"), nar_hash: null, last_modified_epoch: null, committed_epoch: 7, parent_commit: null, seen_by: "head_watch", seen_by_job_id: null } as const;
    const first = store.upsert_revision(seen, now);
    const again = store.upsert_revision({ ...seen, nar_hash: "sha256-x", last_modified_epoch: 6, committed_epoch: 8, seen_by: "read", seen_by_job_id: 4 }, now + 60);

    expect(again).toEqual({ ...first, nar_hash: "sha256-x", last_modified_epoch: 6 });
    expect(again).toMatchObject({ committed_epoch: 7, seen_by: "head_watch", seen_by_job_id: null, seen_epoch: now, position: null, abandoned: false });
    store.upsert_revision({ ...seen, flake_id: "other" }, now);
    expect(store.revisions("config")).toHaveLength(1);
  });

  it("list newest on the branch first, then those not placed, each with how many jobs work on it, which the jobs list filters by", () => {
    const store = new Store(":memory:");
    const kept = (letter: string, position: number | null) => {
      const revision = store.upsert_revision({ flake_id: "config", commit: commit(letter), nar_hash: null, last_modified_epoch: null, committed_epoch: null, parent_commit: null, seen_by: "read", seen_by_job_id: null }, now);
      if (position !== null) store.place_revision(revision.id, position);
      return revision.id;
    };
    const a = kept("a", 1);
    kept("b", 2);
    const c = kept("c", null);
    const job = (kind: "eval" | "build", revision_id: number | null) => store.create_job({ deployment_id: "web", kind, command: "{}", agent: null, run_id: null, trigger: "t", started_epoch: now, revision_id });
    const evaluation = job("eval", a);
    const build = job("build", null);
    store.set_job_revision(build, a);

    expect(store.revisions("config").map((revision) => [revision.commit[0], revision.job_count])).toEqual([["b", 0], ["a", 2], ["c", 0]]);
    expect(store.latest_revision("config")?.commit).toBe(commit("b"));
    expect(store.highest_position("config")).toBe(2);
    expect(store.highest_position("other")).toBeNull();
    expect(store.jobs({ revision_id: a }).map((found) => found.id)).toEqual([build, evaluation]);
    expect(store.job_from(build, 0, 0)?.revision).toMatchObject({ id: a, commit: commit("a") });
    expect(store.job_from(job("build", null), 0, 0)?.revision).toBeNull();

    expect(store.abandon_revisions_after("config", 1)).toBe(1);
    expect(store.latest_revision("config")?.id).toBe(a);
    store.place_revision(c, 3);
    expect(store.latest_revision("config")?.id).toBe(c);
  });
});

// ── Ordering ─────────────────────────────────────────────────────────────────

describe("ordering revisions", () => {
  it("places each new head after the largest position yet without the App, and keeps a commit seen before where it is", async () => {
    const { revisions, listed, store } = recorder(null);
    await revisions.record(head("a"));
    await revisions.record(head("b"));
    await revisions.record(head("a"));
    await revisions.record(head("b"));

    expect(listed()).toEqual([["b", 2, false], ["a", 1, false]]);
    expect(store.latest_revision("config")?.commit).toBe(commit("b"));
  });

  it("leaves a revision that is not the branch's head unplaced until a head sighting places it", async () => {
    const { revisions, listed } = recorder(null);
    await revisions.record(head("a"));
    await revisions.record(head("b", { head: false, seen_by_job_id: 4 }));
    expect(listed()).toEqual([["a", 1, false], ["b", null, false]]);

    const placed = await revisions.record(head("b"));
    expect(placed).toMatchObject({ position: 2, seen_by_job_id: 4 });
  });

  it("places a fast-forward by how far GitHub says it is ahead, noting the parent of a single commit", async () => {
    const { github, asked } = fake_compare({ "a...b": ahead(1), "b...c": ahead(5) });
    const { revisions, listed, store } = recorder(github);
    await revisions.record(head("a"));
    await revisions.record(head("b"));
    await revisions.record(head("c"));

    expect(asked).toEqual(["owner/config a...b", "owner/config b...c"]);
    expect(listed()).toEqual([["c", 7, false], ["b", 2, false], ["a", 1, false]]);
    expect(store.revision_by_commit("config", commit("b"))?.parent_commit).toBe(commit("a"));
    expect(store.revision_by_commit("config", commit("c"))?.parent_commit).toBeNull();
  });

  it("abandons what a force push dropped and places the new head after the merge base", async () => {
    const { github } = fake_compare({ "a...b": ahead(2), "b...c": ahead(3), "c...d": { status: "diverged", ahead_by: 2, behind_by: 4 } });
    const { revisions, listed, store } = recorder(github);
    for (const letter of ["a", "b", "c", "d"]) await revisions.record(head(letter));

    // a at 1, b at 3, c at 6; the merge base is 4 behind c, at 2, so b and c are dropped and d sits 2 past it.
    expect(listed()).toEqual([["c", 6, true], ["d", 4, false], ["b", 3, true], ["a", 1, false]]);
    expect(store.latest_revision("config")?.commit).toBe(commit("d"));
  });

  it("abandons the newer revisions when the branch is reset to an older commit it already knew", async () => {
    const { github } = fake_compare({ "a...b": ahead(1), "b...c": ahead(1), "c...b": { status: "behind", ahead_by: 0, behind_by: 1 } });
    const { revisions, listed } = recorder(github);
    for (const letter of ["a", "b", "c", "b"]) await revisions.record(head(letter));
    expect(listed()).toEqual([["c", 3, true], ["b", 2, false], ["a", 1, false]]);
  });

  it("takes an abandoned revision back onto the branch once it is the head again", async () => {
    const { github } = fake_compare({ "a...b": ahead(1), "b...a": { status: "behind", ahead_by: 0, behind_by: 1 } });
    const { revisions, listed } = recorder(github);
    await revisions.record(head("a"));
    await revisions.record(head("b"));
    await revisions.record(head("a"));
    expect(listed()).toEqual([["b", 2, true], ["a", 1, false]]);

    // GitHub is asked by the commits' first letters, so "a...b" answers again: b is one ahead of a.
    await revisions.record(head("b"));
    expect(listed()).toEqual([["b", 2, false], ["a", 1, false]]);
  });

  it("places in the order seen, and says why, when GitHub cannot answer, and asks nothing for a flake outside GitHub", async () => {
    const failing = fake_compare({ "a...b": new Error("GitHub answered 502") });
    const { revisions, listed, warnings } = recorder(failing.github);
    await revisions.record(head("a"));
    await revisions.record(head("b"));
    expect(listed()).toEqual([["b", 2, false], ["a", 1, false]]);
    expect(warnings).toEqual([`Could not ask GitHub how ${"b".repeat(12)} follows ${"a".repeat(12)} in owner/config, so it is placed in the order seen: GitHub answered 502`]);

    const elsewhere = fake_compare({});
    const local = recorder(elsewhere.github, null);
    await local.revisions.record(head("a"));
    await local.revisions.record(head("b"));
    await local.revisions.record({ ...head("a"), commit: "sha256-x" });
    expect(elsewhere.asked).toEqual([]);
    expect(local.listed()).toEqual([["s", 3, false], ["b", 2, false], ["a", 1, false]]);
  });

  it("records one flake's sightings one at a time, so two writers seeing the same head place it once", async () => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    const github: RevisionCompare = { compare: async () => (await gate, ahead(1)) };
    const { revisions, listed } = recorder(github);
    await revisions.record(head("a"));

    const first = revisions.record(head("b", { seen_by: "head_watch" }));
    const second = revisions.record(head("b"));
    release();
    const [one, two] = await Promise.all([first, second]);

    expect(one.id).toBe(two.id);
    expect(two.seen_by).toBe("head_watch");
    expect(listed()).toEqual([["b", 2, false], ["a", 1, false]]);
  });

  it("goes on with the next sighting after one fails", async () => {
    const { revisions, store } = recorder(null);
    store.close();
    await expect(revisions.record(head("a"))).rejects.toThrow("database is not open");
    await expect(revisions.record(head("b"))).rejects.toThrow("database is not open");
  });
});

// ── Superseding ──────────────────────────────────────────────────────────────

describe("a job's revision", () => {
  it("is the kept revision it names, else the one its command is pinned at", () => {
    const store = new Store(":memory:");
    const kept = (letter: string) => store.upsert_revision({ flake_id: "config", commit: commit(letter), nar_hash: null, last_modified_epoch: null, committed_epoch: null, parent_commit: null, seen_by: "read", seen_by_job_id: null }, now);
    const a = kept("a");
    const b = kept("b");
    const job = (command: string, revision_id: number | null) => store.job(store.create_job({ deployment_id: "web", kind: "build", command, agent: null, run_id: null, trigger: "t", started_epoch: now - 60, revision_id }))!;

    expect(revision_of(store, "config", job(`github:o/r?rev=${commit("b")}`, a.id))?.id).toBe(a.id);
    expect(revision_of(store, "config", job(`github:o/r?rev=${commit("b")}`, null))?.id).toBe(b.id);
    expect(revision_of(store, "config", job("github:o/r", null))).toBeNull();
    // A revision of another flake is not this flake's.
    expect(revision_of(store, "other", job("github:o/r", a.id))).toBeNull();
  });

  it("is older than a revision placed later on the branch, or abandoned; one following the head is older when it started before the target was seen", () => {
    const store = new Store(":memory:");
    const placed = (letter: string, position: number) => {
      const revision = store.upsert_revision({ flake_id: "config", commit: commit(letter), nar_hash: null, last_modified_epoch: null, committed_epoch: null, parent_commit: null, seen_by: "read", seen_by_job_id: null }, now);
      store.place_revision(revision.id, position);
      return store.revision(revision.id)!;
    };
    const a = placed("a", 1);
    const b = placed("b", 2);
    const job = (revision_id: number | null, started_epoch = now - 60) => store.job(store.create_job({ deployment_id: "cache", kind: "build-all", command: "{}", agent: null, run_id: null, trigger: "t", started_epoch, revision_id }))!;

    expect(older(a, b)).toBe(true);
    expect(older(b, b)).toBe(false);
    expect(older(b, a)).toBe(false);
    expect(stale(store, "config", job(a.id), b)).toBe(true);
    expect(stale(store, "config", job(b.id), b)).toBe(false);
    // A job following the branch head that started the second the target was seen may have read it.
    expect(stale(store, "config", job(null, now - 60), b)).toBe(true);
    expect(stale(store, "config", job(null, now), b)).toBe(false);
    store.abandon_revisions_after("config", 1);
    const c = placed("c", 3);
    expect(older(store.revision(b.id)!, c)).toBe(true);
    // A revision not placed on the branch cannot be ordered, so nothing stops its jobs.
    const loose = store.upsert_revision({ flake_id: "config", commit: commit("d"), nar_hash: null, last_modified_epoch: null, committed_epoch: null, parent_commit: null, seen_by: "read", seen_by_job_id: null }, now);
    expect(older(loose, c)).toBe(false);
  });
});

// ── Retention ────────────────────────────────────────────────────────────────

describe("pruning revisions", () => {
  it("deletes only old abandoned revisions no kept job works on, and forgets a pruned job that found one", () => {
    const store = new Store(":memory:");
    const old = now - 400 * 86400;
    const job = (started: number) => {
      const id = store.create_job({ deployment_id: "web", kind: "build", command: "{}", agent: null, run_id: null, trigger: "t", started_epoch: started });
      store.finish_job(id, "succeeded", 0, null, started);
      return id;
    };
    // Enough newer builds that the old one is past the newest kept.
    const pruned_job = job(old);
    for (let index = 0; index < 25; index++) job(now);
    const kept_job = job(now);
    const add = (letter: string, seen_epoch: number, abandoned: boolean, seen_by_job_id: number | null = null) => {
      const revision = store.upsert_revision({ flake_id: "config", commit: commit(letter), nar_hash: null, last_modified_epoch: null, committed_epoch: null, parent_commit: null, seen_by: "update", seen_by_job_id }, seen_epoch);
      store.place_revision(revision.id, letter.charCodeAt(0));
      if (abandoned) store.abandon_revisions_after("config", letter.charCodeAt(0) - 1);
      return revision.id;
    };
    add("a", old, false, pruned_job);
    const named = add("b", old, true);
    store.set_job_revision(kept_job, named);
    add("c", old, true);
    add("d", now, true);

    const counts = prune_history(store, 180 * 86400, now);

    expect(counts).toMatchObject({ jobs: 1, revisions: 1 });
    expect(store.revisions("config").map((revision) => [revision.commit[0], revision.seen_by_job_id])).toEqual([["d", null], ["b", null], ["a", null]]);
    expect(store.job(kept_job)?.revision_id).toBe(named);
  });
});
