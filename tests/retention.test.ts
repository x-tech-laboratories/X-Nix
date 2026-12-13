import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { keep_pruning } from "../src/server/retention.ts";
import { Store } from "../src/server/store.ts";

const day = 86400;
const now = 1_800_000_000;
const hour = 3600 * 1000;

// A store holding events past a day's retention, more than an owner keeps whatever their age.
function store_with_old_events(count: number): Store {
  const store = new Store(":memory:");
  for (let index = 0; index < count; index++) store.add_event("web", now - 10 * day, "info", `event ${index}`);
  return store;
}

describe("keep_pruning", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("prunes a minute after the start and every six hours after, saying how much went", () => {
    const store = store_with_old_events(103);
    const log: string[] = [];

    const stop = keep_pruning(store, day, (message) => log.push(message), () => now);
    vi.advanceTimersByTime(59_000);
    expect(log).toEqual([]);
    vi.advanceTimersByTime(1000);

    expect(log).toEqual(["Pruned 0 jobs, 0 builds, 3 events and 0 fleet runs past the retention"]);
    expect(store.events("web", 1000)).toHaveLength(100);

    // A pass that prunes nothing says nothing.
    vi.advanceTimersByTime(6 * hour);
    expect(log).toHaveLength(1);
    for (let index = 0; index < 2; index++) store.add_event("web", now - 10 * day, "info", "late");
    vi.advanceTimersByTime(6 * hour);
    expect(log.at(-1)).toBe("Pruned 0 jobs, 0 builds, 2 events and 0 fleet runs past the retention");
    stop();
  });

  it("stops both timers when asked", () => {
    const store = store_with_old_events(105);
    const log: string[] = [];

    keep_pruning(store, day, (message) => log.push(message), () => now)();
    vi.advanceTimersByTime(12 * hour);

    expect(log).toEqual([]);
    expect(store.events("web", 1000)).toHaveLength(105);
  });

  it("keeps everything, with no timer, for a retention of null", () => {
    const store = store_with_old_events(105);
    const log: string[] = [];

    const stop = keep_pruning(store, null, (message) => log.push(message), () => now);
    vi.advanceTimersByTime(12 * hour);

    expect(vi.getTimerCount()).toBe(0);
    expect(store.events("web", 1000)).toHaveLength(105);
    stop();
  });

  it("logs a pass that fails and goes on to the next", () => {
    const store = store_with_old_events(101);
    const log: string[] = [];
    const prune = vi.spyOn(store, "prune_events").mockImplementationOnce(() => {
      throw new Error("database is locked");
    });

    const stop = keep_pruning(store, day, (message) => log.push(message), () => now);
    vi.advanceTimersByTime(60_000);
    expect(log).toEqual(["Could not prune the history: database is locked"]);
    vi.advanceTimersByTime(6 * hour);

    expect(prune).toHaveBeenCalledTimes(2);
    expect(log.at(-1)).toBe("Pruned 0 jobs, 0 builds, 1 events and 0 fleet runs past the retention");
    stop();
  });
});
