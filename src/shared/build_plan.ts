// What a build plans to build and fetch, as nix lists it before it starts, with how each went; and the tree of those
// paths, each under a derivation that needs it, as the job's page shows it.

// ── Shapes ───────────────────────────────────────────────────────────────────

export type PlannedState = "waiting" | "building" | "built" | "failed" | "dependency-failed" | "fetching" | "fetched" | "stopped";

export interface PlannedPath {
  kind: "build" | "fetch";
  name: string;
  state: PlannedState;
  // The build phase it is in, such as buildPhase, while it builds.
  phase: string | null;
  started_epoch: number | null;
  finished_epoch: number | null;
  // The planned paths it needs directly; null until they are read from the build's host, and empty for a fetch.
  needs: string[] | null;
}

// A row of the tree: one planned path, or the heading over fetched paths no planned derivation needs directly.
export interface PlanRow {
  path: string;
  name: string;
  planned: PlannedPath | null;
  // How many planned derivations need it directly; it shows under only one of them.
  needed_by: number;
  children: PlanRow[];
}

export const other_fetches_path = "other-fetches";

// ── Tree ─────────────────────────────────────────────────────────────────────

// The planned derivations nothing else planned needs, with what each needs beneath it. A path needed by several shows
// once, under the one nearest the top, and fetched paths no planned derivation needs directly, such as what a fetched
// path needs at run time, gather under a heading of their own.
export function plan_tree(planned: Record<string, PlannedPath>): PlanRow[] {
  const needed_by = new Map<string, number>();
  for (const entry of Object.values(planned)) {
    for (const need of entry.needs ?? []) if (planned[need] !== undefined) needed_by.set(need, (needed_by.get(need) ?? 0) + 1);
  }
  // The rows of the planned paths among `paths`, builds first and then by name; a path not planned has none.
  const rows = (paths: string[]): PlanRow[] =>
    paths
      .flatMap((path) => {
        const entry = planned[path];
        return entry === undefined ? [] : [{ path, name: entry.name, planned: entry, needed_by: needed_by.get(path) ?? 0, children: [] }];
      })
      .toSorted((first, second) => kind_order(first.planned) - kind_order(second.planned) || first.name.localeCompare(second.name));

  const placed = new Set<string>();
  const roots = rows(Object.entries(planned).filter(([path, entry]) => entry.kind === "build" && !needed_by.has(path)).map(([path]) => path));
  for (const root of roots) placed.add(root.path);
  // Breadth first, so each path lands at its shallowest place; the loop also visits the rows it adds to the queue.
  const queue = [...roots];
  for (const next of queue) {
    const children = rows((next.planned?.needs ?? []).filter((path) => !placed.has(path)));
    for (const child of children) placed.add(child.path);
    next.children = children;
    queue.push(...children);
  }

  const left = rows(Object.keys(planned).filter((path) => !placed.has(path)));
  if (left.length === 0) return roots;
  if (roots.length === 0) return left;
  return [...roots, { path: other_fetches_path, name: "Other fetched paths", planned: null, needed_by: 0, children: left }];
}

function kind_order(entry: PlannedPath | null): number {
  return entry?.kind === "build" ? 0 : 1;
}
