// The rows of a closure's dependency tree, listed only under the rows that are open, since a closure repeats paths many times over.

import type { ClosurePath, ClosureTree } from "./api.ts";

// What the closure browser shows: the running closure, the flake's, or a generation's.
export function closure_title(generation: string | null, which: "current" | "target"): string {
  return generation !== null ? `Generation ${generation}` : which === "target" ? "The flake's closure" : "The running closure";
}

// One place a path shows in the tree, named by the indexes down to it.
export interface PathRow {
  id: string;
  parent_id: string | null;
  position: number;
  index: number;
}

// The rows shown: the root, and the references of each opened row, largest closure first. Each row's index is a
// position in the tree's paths; a reference to a position the tree does not have is left out.
export function shown_rows(tree: ClosureTree, opened: ReadonlySet<string>): PathRow[] {
  const rows: PathRow[] = [];
  const size = (index: number) => tree.paths[index]?.closure_size ?? 0;
  const add = (row: PathRow) => {
    const path = tree.paths[row.index];
    if (path === undefined) return;
    rows.push(row);
    if (!opened.has(row.id)) return;
    const ordered = [...path.references].sort((first, second) => size(second) - size(first));
    ordered.forEach((child, position) => add({ id: `${row.id}/${child}`, parent_id: row.id, position, index: child }));
  };
  add({ id: "0", parent_id: null, position: 0, index: 0 });
  return rows;
}

// The path a row shown_rows gave shows; it gives rows only for positions the tree has.
export function row_path(tree: ClosureTree, row: PathRow): ClosurePath {
  const path = tree.paths[row.index];
  if (path === undefined) throw new Error(`The closure has no path at ${row.index}`);
  return path;
}

// Which rows are open once the tree reports its folded rows; rows not shown keep how they were.
export function opened_after(opened: ReadonlySet<string>, shown: PathRow[], folded: ReadonlySet<string>, has_references: (row: PathRow) => boolean): Set<string> {
  const next = new Set(opened);
  for (const row of shown.filter(has_references)) {
    if (folded.has(row.id)) next.delete(row.id);
    else next.add(row.id);
  }
  return next;
}
