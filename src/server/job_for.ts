// What each job is for, as the pages name it: the kind and display name of its owner (a deployment, cache, flake or
// host, or the Provision page for an install or media build), and for a job that acts on one target of a cache, the
// deployment that target is the configuration of, when one the cache serves names it; a flake's Build of an update's
// candidate names the deployment it builds as its target. Jobs keep only their owner's id
// and the target's name; this is added where the server answers jobs, so a renamed owner shows its new name.

import type { Cache } from "./cache.ts";
import type { Deployment } from "./deployment.ts";
import { serving_caches } from "./deployment/absences.ts";
import type { Flake } from "./flake.ts";
import type { Host } from "./host.ts";
import type { Job, JobFor, JobLink } from "../shared/api_types.ts";

// The owners a server holds, each by its id (hosts by name), as the poller keeps them.
export interface JobOwners {
  deployments: Map<string, Deployment>;
  caches: Map<string, Cache>;
  flakes: Map<string, Flake>;
  hosts: Map<string, Host>;
}

// The jobs the Provision page starts, whose owner is a host being installed or a configuration's media.
const provision_kinds = new Set<Job["kind"]>(["install", "media"]);

// What one job is for; an owner the server no longer holds is named by its id, as the kind its id and job say.
export function job_for(owners: JobOwners, job: Pick<Job, "deployment_id" | "kind" | "target">): JobFor {
  const id = job.deployment_id;
  if (provision_kinds.has(job.kind)) return { kind: "provision", name: id, target_deployment: null };
  if (id.startsWith("host:")) {
    const name = id.slice("host:".length);
    return { kind: "host", name: owners.hosts.get(name)?.settings.name ?? name, target_deployment: null };
  }
  const deployment = owners.deployments.get(id);
  if (deployment !== undefined) return { kind: "deployment", name: deployment.settings.name, target_deployment: null };
  const cache = owners.caches.get(id);
  if (cache !== undefined) return { kind: "cache", name: cache.settings.name, target_deployment: target_deployment(owners, cache, job.target) };
  const flake = owners.flakes.get(id);
  if (flake !== undefined) {
    const built = job.target === null ? undefined : owners.deployments.get(job.target);
    return { kind: "flake", name: flake.settings.name, target_deployment: built === undefined ? null : { id: built.id, name: built.settings.name } };
  }
  return { kind: flake_kinds.has(job.kind) ? "flake" : cache_kinds.has(job.kind) ? "cache" : "deployment", name: id, target_deployment: null };
}

// The jobs only a flake runs.
const flake_kinds = new Set<Job["kind"]>(["update", "land"]);

// The jobs a cache runs, by which a job whose owner is gone is told to have been a cache's.
const cache_kinds = new Set<Job["kind"]>(["check", "build-target", "build-all", "push", "collect"]);

// The first deployment the cache serves whose configuration is the target, or null.
function target_deployment(owners: JobOwners, cache: Cache, target: string | null): JobFor["target_deployment"] {
  if (target === null) return null;
  for (const deployment of owners.deployments.values()) {
    if (deployment.attribute() === target && serving_caches(deployment).includes(cache)) return { id: deployment.id, name: deployment.settings.name };
  }
  return null;
}

// The job with what it is for, and the jobs it led to with theirs.
export function with_job_for<Answer extends Job & { children?: JobLink[] }>(owners: JobOwners, job: Answer): Answer {
  const children = job.children?.map((child) => ({ ...child, for: job_for(owners, child) }));
  return { ...job, for: job_for(owners, job), ...(children === undefined ? {} : { children }) };
}
