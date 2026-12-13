import { describe, expect, it } from "vitest";

import { ConfigError, deployment_settings, fleet_settings, parse_config } from "../src/server/config.ts";
import { in_window, next_opening, wall_clock, window_text, window_wait, type MaintenanceWindow } from "../src/server/windows.ts";

// ── Maintenance windows ──────────────────────────────────────────────────────

// Friday 15 January 2027, 08:00 UTC, which is 09:00 in Berlin.
const friday_morning = 1_800_000_000;
const hour = 3600;

const weekend_nights: MaintenanceWindow = { days: [5, 6], from: 22 * 60, to: 2 * 60 };
const weekday_mornings: MaintenanceWindow = { days: [1, 2, 3, 4, 5], from: 7 * 60, to: 9 * 60 };

describe("wall_clock", () => {
  it("reads the weekday and minute in the time zone", () => {
    expect(wall_clock(friday_morning, "UTC")).toEqual({ day: 5, minute: 8 * 60 });
    expect(wall_clock(friday_morning, "Europe/Berlin")).toEqual({ day: 5, minute: 9 * 60 });
    expect(wall_clock(friday_morning + 17 * hour, "UTC")).toEqual({ day: 6, minute: 60 });
  });
});

describe("in_window", () => {
  it("is any time without windows", () => {
    expect(in_window([], friday_morning, "UTC")).toBe(true);
  });

  it("holds from the start up to the end of a window on its days", () => {
    expect(in_window([weekday_mornings], friday_morning, "UTC")).toBe(true);
    expect(in_window([weekday_mornings], friday_morning + hour, "UTC")).toBe(false);
    expect(in_window([weekday_mornings], friday_morning, "Europe/Berlin")).toBe(false);
    expect(in_window([weekday_mornings], friday_morning + 24 * hour, "UTC")).toBe(false);
  });

  it("runs a window that ends before it starts into the next day", () => {
    expect(in_window([weekend_nights], friday_morning + 14 * hour, "UTC")).toBe(true);
    expect(in_window([weekend_nights], friday_morning + 17 * hour, "UTC")).toBe(true);
    expect(in_window([weekend_nights], friday_morning + 18 * hour, "UTC")).toBe(false);
    // Sunday 01:00 closes Saturday's night window, but Thursday night opens none.
    expect(in_window([weekend_nights], friday_morning + 41 * hour, "UTC")).toBe(true);
    expect(in_window([weekend_nights], friday_morning - 7 * hour, "UTC")).toBe(false);
  });

  it("takes a window opening and closing at the same time as the whole day", () => {
    expect(in_window([{ days: [5], from: 0, to: 0 }], friday_morning, "UTC")).toBe(true);
    expect(in_window([{ days: [6], from: 0, to: 0 }], friday_morning, "UTC")).toBe(false);
  });
});

describe("next_opening", () => {
  it("finds the nearest opening, a week on when it just opened", () => {
    expect(next_opening([weekend_nights, weekday_mornings], friday_morning + hour, "UTC")).toEqual({ day: 5, minute: 22 * 60 });
    expect(next_opening([weekday_mornings], friday_morning - hour, "UTC")).toEqual({ day: 1, minute: 7 * 60 });
    expect(next_opening([], friday_morning, "UTC")).toBeNull();
  });
});

describe("window_wait", () => {
  it("says nothing inside a window, and why and until when outside", () => {
    expect(window_wait([weekday_mornings], friday_morning, "UTC")).toBeNull();
    expect(window_wait([weekday_mornings, weekend_nights], friday_morning + hour, "UTC")).toBe(
      "outside its maintenance windows (Mon, Tue, Wed, Thu, Fri 07:00–09:00; Fri, Sat 22:00–02:00, UTC); the next opens Fri 22:00",
    );
    expect(window_wait([{ days: [6], from: 0, to: 0 }], friday_morning, null)).toMatch(/^outside its maintenance windows \(Sat all day, the server's time\); the next opens Sat 00:00$/);
  });

  it("names every day as every day", () => {
    expect(window_text({ days: [0, 1, 2, 3, 4, 5, 6], from: 120, to: 300 })).toBe("every day 02:00–05:00");
  });
});

describe("the config's windows", () => {
  it("are read from days and times of day, every day when no days are named", () => {
    const fleet = fleet_settings({ auto_switch_windows: [{ days: ["Sat", "sunday"], from: "02:00", to: "05:30" }, { from: "23:00", to: "01:00" }], time_zone: "Europe/Berlin" });

    expect(fleet.auto_switch_windows).toEqual([{ days: [0, 6], from: 120, to: 330 }, { days: [0, 1, 2, 3, 4, 5, 6], from: 23 * 60, to: 60 }]);
    expect(fleet.time_zone).toBe("Europe/Berlin");
    expect(fleet_settings(undefined)).toMatchObject({ auto_switch_windows: [], time_zone: null });
  });

  it("are the fleet's for a deployment naming none, and its own otherwise, an empty list being any time", () => {
    const config = parse_config({
      fleet: { auto_switch_windows: [{ days: ["sat"], from: "02:00", to: "05:00" }], time_zone: "UTC" },
      deployments: [{ id: "a", host: "a" }, { id: "b", host: "b", auto_switch_windows: [{ from: "12:00", to: "13:00" }] }, { id: "c", host: "c", auto_switch_windows: [] }],
    }, "odin");

    expect(config.deployments.map((deployment) => [deployment.auto_switch_windows, deployment.time_zone])).toEqual([
      [[{ days: [6], from: 120, to: 300 }], "UTC"],
      [[{ days: [0, 1, 2, 3, 4, 5, 6], from: 720, to: 780 }], "UTC"],
      [[], "UTC"],
    ]);
    expect(deployment_settings({ id: "d" }).auto_switch_windows).toEqual([]);
  });

  it("refuse what is not a window or a time zone", () => {
    expect(() => fleet_settings({ auto_switch_windows: { from: "02:00" } })).toThrow(ConfigError);
    expect(() => fleet_settings({ auto_switch_windows: ["02:00-05:00"] })).toThrow(/must be an object/);
    expect(() => fleet_settings({ auto_switch_windows: [{ days: ["someday"], from: "02:00", to: "05:00" }] })).toThrow(/must list days/);
    expect(() => fleet_settings({ auto_switch_windows: [{ days: [], from: "02:00", to: "05:00" }] })).toThrow(/must list days/);
    expect(() => fleet_settings({ auto_switch_windows: [{ from: "02:00" }] })).toThrow(/needs `from` and `to`/);
    expect(() => fleet_settings({ time_zone: "Mars/Olympus" })).toThrow(/must be a time zone/);
  });
});
