import { card_problem, clean_dashboards, run_card, type ChartCard } from "@x-tech-laboratories/x-app/dashboard";
import { expect, test } from "vitest";

import type { BuildRecord, Cache, Deployment, Flake, Host, Job, Sample } from "../src/web/api.ts";
import {
  agent_name, build_row, builds_set, cache_history_set, cache_row, caches_set, deployment_row, deployments_set, flake_row, flakes_set, history_rows, host_row, hosts_set,
  inputs_state, job_row, jobs_set, status_name, store_history_set, sync_name, worse_status,
} from "../src/web/dashboard_data.ts";
import { default_dashboard } from "../src/web/default_dashboard.ts";

const now = 2_000_000_000;
const day = 86400;

const host = (changes: object = {}) => ({
  name: "orbit", display_name: "Orbit", own: false, agent: { agent_version: "1", connected_epoch: 1 }, system: { version: "26.11", reboot_required: false },
  reading: { status: "online", store: { used_percent: 61, used_bytes: 100, size_bytes: 200, paths: 5, generations: 3 } }, ...changes,
}) as unknown as Host;

const deployment = (changes: object = {}) => ({
  id: "orbit", name: "Orbit", host_name: "orbit", flake: "github:me/infra", flake_id: "infra", pin: null,
  evaluation: { eval_error: null, eval_unreachable: false, drift_since_epoch: null },
  reading: { status: "warning", up_to_date: true, reboot_required: true, generation: 12, switched_epoch: now - day }, ...changes,
}) as unknown as Deployment;

const flake = (changes: object = {}) => ({
  id: "infra", name: "Infra", max_input_age: 7 * day, last_update: { succeeded: true }, deployments: [{}, {}], caches: [{}],
  reading: { status: "online", inputs_last_modified_epoch: now - 10 * day, last_modified_epoch: now - day, inputs: [{}, {}, {}] }, ...changes,
}) as unknown as Flake;

test("a status reads as the Overview names it, and a host takes the worse of its own and its deployment's", () => {
  expect([status_name("online"), status_name("info"), status_name("unavailable"), status_name(null)]).toEqual(["OK", "OK", "Unreachable", "Not read yet"]);
  expect(worse_status(host(), deployment())).toBe("warning");
  expect(worse_status(host({ reading: null }), null)).toBeNull();
});

test("a deployment is in sync, drifting, failed, unreachable or not evaluated yet", () => {
  expect(sync_name(deployment())).toBe("In sync");
  expect(sync_name(deployment({ reading: { up_to_date: false } }))).toBe("Drifting");
  expect(sync_name(deployment({ reading: null }))).toBe("Not evaluated yet");
  expect(sync_name(deployment({ evaluation: { eval_error: "boom", eval_unreachable: false } }))).toBe("Evaluation failed");
  expect(sync_name(deployment({ evaluation: { eval_error: "boom", eval_unreachable: true } }))).toBe("Evaluation unreachable");
});

test("an agent reads as the Agents donut names it", () => {
  expect([agent_name("connected"), agent_name("reconnecting"), agent_name("server")]).toEqual(["Connected", "Reconnecting", "This server"]);
});

test("a host's row carries its status, agent, deployment and store", () => {
  expect(host_row(host(), deployment(), true, "connected")).toEqual({
    name: "Orbit", status: "Warning", agent: "Connected", sync: "In sync", reboot: "Reboot needed", attention: "Needs attention", version: "26.11",
    store_used_percent: 61, store_used_bytes: 100, store_size_bytes: 200, store_paths: 5, generations: 3,
  });
  expect(host_row(host({ own: true, agent: null, reading: null, system: null }), null, false, "server")).toMatchObject({
    status: "Not read yet", agent: "This server", sync: "No deployment", reboot: "Not read yet", attention: "Fine", store_used_percent: null,
  });
  expect(host_row(host({ agent: null }), null, false, "offline").agent).toBe("Offline");
  expect(host_row(host({ agent: null }), null, false, "asleep").agent).toBe("Asleep");
});

test("a deployment's row names its host, flake, pin and last switch", () => {
  expect(deployment_row(deployment({ pin: "abc" }))).toEqual({
    name: "Orbit", host: "orbit", flake: "infra", status: "Warning", sync: "In sync", reboot: "Reboot needed", pin: "Pinned", generation: 12, switched: now - day, drifting_since: null,
  });
  expect(deployment_row(deployment({ reading: null, flake_id: null }))).toMatchObject({ flake: "github:me/infra", status: "Not read yet", reboot: "Not read yet", pin: "Not pinned", generation: null });
});

test("a flake needs an update once its oldest input is older than it allows", () => {
  expect(inputs_state(flake(), now)).toBe("Needs update");
  expect(inputs_state(flake({ max_input_age: 30 * day }), now)).toBe("Up to date");
  expect(inputs_state(flake({ max_input_age: null }), now)).toBe("No age limit");
  expect(inputs_state(flake({ reading: null }), now)).toBe("Not read yet");
  expect(flake_row(flake(), now)).toEqual({
    name: "Infra", status: "OK", inputs_state: "Needs update", last_update: "Succeeded", oldest_input_days: 10, inputs: 3, deployments: 2, caches: 1, changed: now - day,
  });
  expect(flake_row(flake({ reading: null, last_update: null }), now)).toMatchObject({ last_update: "Never", oldest_input_days: null, inputs: null });
  expect(flake_row(flake({ last_update: { succeeded: false } }), now).last_update).toBe("Failed");
});

test("a cache's row counts its targets, those built and the paths missing", () => {
  const cache = { name: "Main", targets: [{}, {}], server: { healthy: true, size_bytes: 500 }, reading: { status: "failed", rows: [{ built: true, missing_count: 2 }, { built: false, missing_count: 3 }] } } as unknown as Cache;

  expect(cache_row(cache)).toEqual({ name: "Main", status: "Failed", server: "Healthy", targets: 2, built: 1, missing_paths: 5, size_bytes: 500 });
  expect(cache_row({ ...cache, reading: null, server: null } as Cache)).toMatchObject({ status: "Not read yet", server: "Not read yet", built: null, missing_paths: null, size_bytes: null });
  expect(cache_row({ ...cache, server: { healthy: false, size_bytes: null } } as Cache).server).toBe("Unhealthy");
});

test("jobs and builds carry how long they took", () => {
  const job = { deployment_id: "orbit", kind: "switch", state: "succeeded", trigger: "manual", agent: "orbit", started_epoch: 100, finished_epoch: 160 } as Job;

  expect(job_row(job)).toEqual({ owner: "orbit", kind: "switch", state: "succeeded", trigger: "manual", agent: "orbit", started: 100, seconds: 60 });
  expect(job_row({ ...job, finished_epoch: null }).seconds).toBeNull();
  expect(build_row({ owner_id: "main", target: "tide", succeeded: false, agent: null, started_epoch: 100, finished_epoch: 130 } as BuildRecord)).toEqual({
    owner: "main", target: "tide", outcome: "failed", agent: null, started: 100, seconds: 30,
  });
  expect(build_row({ succeeded: true, started_epoch: 1, finished_epoch: 2 } as BuildRecord).outcome).toBe("succeeded");
});

test("samples become one row per owner and moment, hosts by their name", () => {
  const samples: Sample[] = [
    { owner_id: "host:orbit", metric: "store_used_percent", epoch: 100, value: 61 },
    { owner_id: "host:orbit", metric: "store_paths", epoch: 100, value: 5 },
    { owner_id: "host:tide", metric: "store_used_percent", epoch: 100, value: 40 },
  ];

  expect(history_rows(samples, "host")).toEqual([{ host: "orbit", time: 100, store_used_percent: 61, store_paths: 5 }, { host: "tide", time: 100, store_used_percent: 40 }]);
  expect(history_rows([{ owner_id: "main", metric: "cache_size_bytes", epoch: 7, value: 9 }], "cache")).toEqual([{ cache: "main", time: 7, cache_size_bytes: 9 }]);
});

test("every card of the default dashboard can be worked out, and the dashboard saves as it is", () => {
  const offered = [hosts_set, deployments_set, flakes_set, caches_set, jobs_set, builds_set, store_history_set, cache_history_set];
  const dashboard = default_dashboard();
  const charts = dashboard.cards.filter((card): card is ChartCard => card.kind === "chart");

  for (const card of charts) expect(card_problem(card, offered.find((found) => found.id === card.data_set)), card.id).toBeNull();
  expect(clean_dashboards(JSON.parse(JSON.stringify([dashboard])))).toEqual([dashboard]);
  expect(dashboard.places.map((place) => place.id)).toEqual(dashboard.cards.map((card) => card.id));
  expect(dashboard.places.every((place) => place.x + place.w <= 12)).toBe(true);
});

test("the flakes that need an update are one count with one filter", () => {
  const rows = [flake_row(flake(), now), flake_row(flake({ name: "Other", max_input_age: 30 * day }), now)];
  const inputs = default_dashboard().cards.find((found) => found.id === "inputs") as ChartCard;
  const card: ChartCard = { ...inputs, group_by: null, view: "number", filter: { op: "and", children: [{ field: "inputs_state", op: "is", value: "Needs update" }] } };

  expect(run_card(flakes_set, rows, card, now * 1000).total).toBe(1);
});
