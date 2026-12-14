import { describe, expect, it } from "vitest";

import { job_for, with_job_for, type JobOwners } from "../src/server/job_for.ts";
import type { JobLink } from "../src/shared/api_types.ts";
import { job } from "./helpers/web_fixtures.ts";

// Owners as the poller keeps them, with only what job_for reads.
function owners(): JobOwners {
  const cache = { id: "main", settings: { name: "Main", configurations: ["web-1"], cache_url: "https://cache.example/main" } };
  const deployment = (id: string, attribute: string, cache_id: string | null) => ({
    id, attribute: () => attribute, caches: [cache], settings: { name: id.toUpperCase(), cache_id, cache_url: null },
  });
  return {
    deployments: new Map([["web-1", deployment("web-1", "web-1", "main")], ["tide", deployment("tide", "tide", null)]]),
    caches: new Map([["main", cache]]),
    flakes: new Map([["infra", { settings: { name: "Infra" } }]]),
    hosts: new Map([["tide", { settings: { name: "Tide" } }]]),
  } as unknown as JobOwners;
}

describe("what a job is for", () => {
  it("names each kind of owner by the name its page shows", () => {
    const all = owners();
    expect(job_for(all, job(1, { deployment_id: "tide", kind: "switch" }))).toEqual({ kind: "deployment", name: "TIDE", target_deployment: null });
    expect(job_for(all, job(2, { deployment_id: "infra", kind: "update" }))).toEqual({ kind: "flake", name: "Infra", target_deployment: null });
    expect(job_for(all, job(3, { deployment_id: "host:tide", kind: "reboot" }))).toEqual({ kind: "host", name: "Tide", target_deployment: null });
    expect(job_for(all, job(4, { deployment_id: "host:gone", kind: "collect" }))).toEqual({ kind: "host", name: "gone", target_deployment: null });
    expect(job_for(all, job(5, { deployment_id: "tide", kind: "media" }))).toEqual({ kind: "provision", name: "tide", target_deployment: null });
  });

  it("links a cache job's target to the deployment the cache serves whose configuration it is", () => {
    const all = owners();
    expect(job_for(all, job(1, { deployment_id: "main", kind: "build-target", target: "web-1" }))).toEqual({
      kind: "cache", name: "Main", target_deployment: { id: "web-1", name: "WEB-1" },
    });
    expect(job_for(all, job(2, { deployment_id: "main", kind: "push", target: "kernel" })).target_deployment).toBeNull();
    expect(job_for(all, job(3, { deployment_id: "main", kind: "check" })).target_deployment).toBeNull();
  });

  it("links a flake's Build of an update's candidate to the deployment it builds", () => {
    const all = owners();
    expect(job_for(all, job(1, { deployment_id: "infra", kind: "build", target: "tide" }))).toEqual({ kind: "flake", name: "Infra", target_deployment: { id: "tide", name: "TIDE" } });
    expect(job_for(all, job(2, { deployment_id: "infra", kind: "build", target: "gone" })).target_deployment).toBeNull();
    expect(job_for(all, job(3, { deployment_id: "old", kind: "land" })).kind).toBe("flake");
  });

  it("names an owner the server no longer holds by its id, as its job's kind says", () => {
    const all = owners();
    expect(job_for(all, job(1, { deployment_id: "old", kind: "update" })).kind).toBe("flake");
    expect(job_for(all, job(2, { deployment_id: "old", kind: "push" })).kind).toBe("cache");
    expect(job_for(all, job(3, { deployment_id: "old", kind: "build" }))).toEqual({ kind: "deployment", name: "old", target_deployment: null });
  });

  it("adds it to a job and to each job it led to", () => {
    const child: JobLink = { id: 2, deployment_id: "main", kind: "build-target", state: "running", trigger: "manual", started_epoch: 0, finished_epoch: null, target: "web-1" };
    const answered = with_job_for(owners(), { ...job(1, { deployment_id: "main", kind: "build-all" }), children: [child] });
    expect(answered.for?.name).toBe("Main");
    expect(answered.children[0]?.for?.target_deployment?.id).toBe("web-1");
    expect(with_job_for(owners(), job(3)).for?.kind).toBe("deployment");
  });
});
