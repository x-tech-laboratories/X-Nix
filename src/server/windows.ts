// Maintenance windows: the days and times of day an automatic switch may start, on the server's clock or in the fleet's
// time zone. A window whose end is before its start runs past midnight into the next day. Times are read on the wall
// clock, so a window keeps its local hours across a change to or from summer time.

// ── Shapes ───────────────────────────────────────────────────────────────────

export const day_names = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] as const;

export type DayName = (typeof day_names)[number];

export interface MaintenanceWindow {
  // The days it opens on, 0 for Sunday to 6 for Saturday.
  days: number[];
  // When it opens and closes, in minutes after midnight; the same for both is the whole day.
  from: number;
  to: number;
}

const minutes_in_day = 1440;
const minutes_in_week = 7 * minutes_in_day;

// ── Clock ────────────────────────────────────────────────────────────────────

// The weekday and minute of the day at a moment, in the time zone, or the server's own when null.
export function wall_clock(epoch: number, time_zone: string | null): { day: number; minute: number } {
  const parts = new Intl.DateTimeFormat("en-US", {
    weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23", ...(time_zone === null ? {} : { timeZone: time_zone }),
  }).formatToParts(new Date(epoch * 1000));
  const part = (type: string) => parts.find((candidate) => candidate.type === type)?.value ?? "";
  return { day: day_names.indexOf(part("weekday").toLowerCase().slice(0, 3) as DayName), minute: Number(part("hour")) * 60 + Number(part("minute")) };
}

// Whether a time zone name is one this system knows, such as "Europe/Berlin".
export function known_time_zone(time_zone: string): boolean {
  try {
    return new Intl.DateTimeFormat("en-US", { timeZone: time_zone }).resolvedOptions().timeZone !== "";
  } catch {
    // An unknown name throws a RangeError.
    return false;
  }
}

// ── Windows ──────────────────────────────────────────────────────────────────

function opens_on(window: MaintenanceWindow, day: number): boolean {
  return window.days.includes(day);
}

// Whether a moment falls inside one of the windows; no windows at all is any time.
export function in_window(windows: MaintenanceWindow[], epoch: number, time_zone: string | null): boolean {
  if (windows.length === 0) return true;
  const { day, minute } = wall_clock(epoch, time_zone);
  const yesterday = (day + 6) % 7;
  return windows.some((window) => {
    if (window.from === window.to) return opens_on(window, day);
    if (window.from < window.to) return opens_on(window, day) && minute >= window.from && minute < window.to;
    return (opens_on(window, day) && minute >= window.from) || (opens_on(window, yesterday) && minute < window.to);
  });
}

// When the next window opens after a moment, on the wall clock; null without windows.
export function next_opening(windows: MaintenanceWindow[], epoch: number, time_zone: string | null): { day: number; minute: number } | null {
  const { day, minute } = wall_clock(epoch, time_zone);
  const now = day * minutes_in_day + minute;
  let best: { wait: number; day: number; minute: number } | null = null;
  for (const window of windows) {
    for (const open_day of window.days) {
      const wait = (open_day * minutes_in_day + window.from - now + minutes_in_week) % minutes_in_week || minutes_in_week;
      if (best === null || wait < best.wait) best = { wait, day: open_day, minute: window.from };
    }
  }
  return best === null ? null : { day: best.day, minute: best.minute };
}

// The moment the next window opens after a moment, to the minute, or null without windows.
export function next_opening_epoch(windows: MaintenanceWindow[], epoch: number, time_zone: string | null): number | null {
  const opening = next_opening(windows, epoch, time_zone);
  if (opening === null) return null;
  const { day, minute } = wall_clock(epoch, time_zone);
  const wait = (opening.day * minutes_in_day + opening.minute - (day * minutes_in_day + minute) + minutes_in_week) % minutes_in_week || minutes_in_week;
  return epoch - (epoch % 60) + wait * 60;
}

function clock_text(minute: number): string {
  return `${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}`;
}

function day_text(day: number): string {
  const name = day_names[day] ?? "sun";
  return name.charAt(0).toUpperCase() + name.slice(1);
}

// One window as people read it, such as "Mon, Tue 02:00–05:00" or "every day 22:00–02:00".
export function window_text(window: MaintenanceWindow): string {
  const days = window.days.length === 7 ? "every day" : window.days.map(day_text).join(", ");
  return window.from === window.to ? `${days} all day` : `${days} ${clock_text(window.from)}–${clock_text(window.to)}`;
}

// Why an automatic switch waits now, or null when the windows let it start.
export function window_wait(windows: MaintenanceWindow[], epoch: number, time_zone: string | null): string | null {
  if (in_window(windows, epoch, time_zone)) return null;
  const zone = time_zone ?? "the server's time";
  const opening = next_opening(windows, epoch, time_zone);
  const next = opening === null ? "" : `; the next opens ${day_text(opening.day)} ${clock_text(opening.minute)}`;
  return `outside its maintenance windows (${windows.map(window_text).join("; ")}, ${zone})${next}`;
}
