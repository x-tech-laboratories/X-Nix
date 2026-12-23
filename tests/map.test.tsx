import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";

import type { Cache, Deployment, Flake, Host } from "../src/web/api.ts";
import { fleet_map, MapList } from "../src/web/views/map.tsx";
import { defined } from "./helpers/defined.ts";

const flake = { id: "infra", name: "Infra", url: "github:me/infra", reading: { status: "online", last_modified_epoch: null }, running_job: null } as unknown as Flake;
const cache = {
  id: "main", name: "Main", flake: "github:me/infra", flake_id: "infra", cache_url: "https://cache.example", hosts: ["orbit"], running_job: null,
  reading: { status: "online", rows: [{ name: "tide-config", built: true, pushed_ok: false, status: "warning", summary: "Built, not pushed" }] },
} as unknown as Cache;
const host = (name: string) => ({ name, display_name: name.toUpperCase(), running_job: null, reading: null, system: null }) as unknown as Host;
const deployment = (name: string, cache_id: string | null) => ({
  id: name, name: name.charAt(0).toUpperCase() + name.slice(1), host_name: name, configuration: `${name}-config`, flake: "github:me/infra", flake_id: "infra", cache_id,
  evaluation: { eval_error: null }, evaluating: false, reading: { status: "online", up_to_date: true, version: "26.11" }, running_job: null,
}) as unknown as Deployment;

test("a deployment with a cache is reached through it, one without straight from its flake", () => {
  const { columns, links } = fleet_map({ flakes: [flake], caches: [cache], hosts: [host("tide"), host("orbit"), host("loki")], deployments: [deployment("tide", "main"), deployment("orbit", null)] });

  expect(columns.map((column) => column.title)).toEqual(["Flakes", "Caches", "Hosts"]);
  expect(links.map((link) => `${link.from}>${link.to}:${link.tone}`)).toEqual([
    "flake:infra>cache:main:ok",
    "cache:main>host:tide:warning",
    "flake:infra>host:orbit:ok",
  ]);
  const hosts = defined(columns[2]?.nodes);
  expect(hosts.find((node) => node.id === "host:tide")!.details!.map((detail) => detail.text)).toEqual(["In sync", "NixOS 26.11"]);
  expect(hosts.find((node) => node.id === "host:loki")!.details![0]?.text).toBe("no deployment");
  expect(columns[1]?.nodes?.[0]?.details?.[1]?.text).toBe("1 of 1 built, 0 pushed · on orbit");
});

test("a deployment with no configuration of its own finds its cache target by its host's hostname", () => {
  const unnamed = { ...deployment("tide", "main"), configuration: null, reading: { status: "online", up_to_date: true, version: "26.11", hostname: "tide-config" } } as unknown as Deployment;

  const { links } = fleet_map({ flakes: [flake], caches: [cache], hosts: [host("tide")], deployments: [unnamed] });

  expect(links.map((link) => `${link.from}>${link.to}:${link.tone}`)).toContain("cache:main>host:tide:warning");
});

test("the map as a list names each box's state and details, linking to its page, and what each line joins", () => {
  const map = fleet_map({ flakes: [flake], caches: [cache], hosts: [host("tide"), host("loki")], deployments: [deployment("tide", "main")] });

  const text = renderToStaticMarkup(<MapList {...map} />).replaceAll(/<[^>]+>/g, " ").replaceAll(/\s+/g, " ");

  expect(text).toContain("The map as a list");
  expect(text).toContain("Infra : OK; github:me/infra; not read yet");
  expect(text).toContain("TIDE : OK; In sync; NixOS 26.11");
  expect(text).toContain("LOKI : not read yet; no deployment");
  expect(text).toContain("Main → Tide: Built, not pushed: warning");
  expect(renderToStaticMarkup(<MapList {...map} />)).toContain('href="#/hosts/tide"');
  expect(renderToStaticMarkup(<MapList {...map} />)).toContain(`href="#/cache/${cache.id}"`);
});
