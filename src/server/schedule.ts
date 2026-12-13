// Daily schedules: the deployment's Build, the flake's update, the cache's Build all and the host's collection each run
// at a local time of day, once per day, and remember the slot they last handled.

import type { TimeOfDay } from "./config.ts";

// The epoch of the latest local time of day no later than now.
export function latest_slot(at: TimeOfDay, now: number): number {
  const slot = new Date(now * 1000);
  slot.setHours(at.hour, at.minute, 0, 0);
  if (slot.getTime() > now * 1000) slot.setDate(slot.getDate() - 1);
  return Math.floor(slot.getTime() / 1000);
}

// The latest slot when it is newer than the one last handled, or null. A schedule seen for the first time, with no slot
// handled yet, starts at its next slot: its latest one is handed to note as handled, and nothing is due at once.
export function due_slot(at: TimeOfDay, now: number, handled: number | undefined, note: (slot: number) => void): number | null {
  const slot = latest_slot(at, now);
  if (handled === undefined) {
    note(slot);
    return null;
  }
  return slot > handled ? slot : null;
}
