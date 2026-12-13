// The fleet's freeze: while an admin has frozen the fleet, nothing starts by itself that builds or changes a host. Each
// automatic switch holds and says why, and each scheduled Build, Build all and flake update, input check and push
// webhook update is skipped with a note in its owner's history. A person, a fleet run, and jobs already running carry
// on, as do reads, evaluations and checks. The freeze is kept in the store, so it outlasts a restart.

import type { Store } from "./store.ts";

// Why automatic work holds now, or null while the fleet is not frozen.
export function fleet_frozen(store: Store): string | null {
  const freeze = store.fleet_freeze();
  return freeze === null ? null : `the fleet is frozen by ${freeze.by}${freeze.reason === "" ? "" : `: ${freeze.reason}`}`;
}
