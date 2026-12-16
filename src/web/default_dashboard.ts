// The dashboard the Overview starts with, and goes back to on Reset: the fleet by status, the last week of jobs, what
// needs attention, the map, the jobs running now and how full each store is.

import { new_chart_card, type ChartCard, type Dashboard, type DashboardCard, type DashboardPlace, type DataSet } from "@x-tech-laboratories/x-app/dashboard";
import { caches_set, deployments_set, flakes_set, hosts_set, jobs_set, store_history_set } from "./dashboard_data.ts";

const last_week = { count: 7, unit: "day" } as const;

function chart(id: string, title: string, data_set: DataSet, changes: Partial<ChartCard>): ChartCard {
  return { ...new_chart_card(id, data_set), title, ...changes };
}

function donut(id: string, title: string, data_set: DataSet, group_by: string): ChartCard {
  return chart(id, title, data_set, { group_by, view: "donut" });
}

const ready = (name: string): DashboardCard => ({ id: name, kind: "ready", name });

// Each card with its width and height in cells, in reading order; a row holds twelve cells.
const cards: [card: DashboardCard, width: number, height: number][] = [
  [ready("rollouts"), 12, 6],
  [donut("hosts", "Hosts", hosts_set, "status"), 3, 6],
  [donut("flakes", "Flakes", flakes_set, "status"), 3, 6],
  [donut("caches", "Caches", caches_set, "status"), 3, 6],
  [ready("latest_jobs"), 3, 6],
  [donut("sync", "Deployments in sync", deployments_set, "sync"), 3, 6],
  [donut("reboots", "Reboots", deployments_set, "reboot"), 3, 6],
  [donut("agents", "Agents", hosts_set, "agent"), 3, 6],
  [donut("inputs", "Flake inputs", flakes_set, "inputs_state"), 3, 6],
  [chart("outcomes", "Job outcomes, last 7 days", jobs_set, { group_by: "state", period: last_week, filter: { op: "and", children: [{ field: "state", op: "not_is", value: "running" }] }, view: "donut" }), 4, 6],
  [chart("jobs_per_day", "Jobs per day", jobs_set, { group_by: "started", bucket: "day", split_by: "state", period: last_week, view: "stacked_bars" }), 8, 6],
  [ready("timeline"), 12, 8],
  [ready("attention"), 6, 7],
  [ready("running"), 6, 7],
  [ready("map"), 12, 10],
  [chart("store_now", "Store used by host", hosts_set, { group_by: "name", measure: "max", measure_field: "store_used_percent", sort: "value", descending: true, view: "meters" }), 4, 6],
  [chart("store_history", "Store used, last 30 days", store_history_set, {
    group_by: "time", bucket: "day", split_by: "host", period: { count: 30, unit: "day" }, measure: "average", measure_field: "store_used_percent", view: "line",
  }), 8, 6],
];

const columns = 12;

// The cards laid out left to right, a new row starting when the next card does not fit.
function places_of(sized: typeof cards): DashboardPlace[] {
  let x = 0;
  let y = 0;
  let row_height = 0;
  return sized.map(([card, w, h]) => {
    if (x + w > columns) {
      x = 0;
      y += row_height;
      row_height = 0;
    }
    const place = { id: card.id, x, y, w, h };
    x += w;
    row_height = Math.max(row_height, h);
    return place;
  });
}

export function default_dashboard(): Dashboard {
  return { id: "overview", name: "Overview", cards: cards.map(([card]) => card), places: places_of(cards) };
}
