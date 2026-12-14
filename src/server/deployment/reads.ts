// What the page reads from the host on demand: the package diff between the running and the flake's closure, which runs
// as a job and is kept with the evaluation, the system profile's generations and their sizes, rolling back to one of
// them, and any closure's dependency graph.

import {
  closure_operation, closure_size_operation, closure_sizes, diff_operation, is_store_path, parse_closure, parse_diff, type ClosureTree,
} from "../nixos/closure.ts";
import { generations_operation, parse_generations, rollback_operation, type Generation } from "../nixos/switch.ts";
import type { ActionOutcome, DiffOutcome, GenerationSize } from "../../shared/api_types.ts";
import { marker_token_of, with_marker_token } from "../../shared/operations.ts";
import { clip } from "../../shared/text.ts";
import type { DeploymentCore } from "./core.ts";
import { launch, launched_revision, record_failed_launch } from "./jobs.ts";
import { probe_timeout_in_seconds } from "./reading.ts";

const diff_timeout_in_seconds = 300;
const closure_timeout_in_seconds = 120;

// Compares the running closure with the flake's, running the diff unless the last one compared the same two.
export async function compute_diff(d: DeploymentCore, force: boolean, trigger: string): Promise<DiffOutcome> {
  const from = d.reading()?.current ?? null;
  const evaluation = d.evaluation();
  const to = evaluation.target;
  if (from === null) return { diff: null, message: "The running system has not been read yet" };
  if (to === null) return { diff: null, message: "The flake has not been evaluated yet" };
  if (from === to) return { diff: null, message: "The running system is already the flake's" };
  if (!is_store_path(from) || !is_store_path(to)) return { diff: null, message: "The running or the flake's closure is not a store path" };
  const last = evaluation.last_diff;
  if (!force && last !== null && last.from === from && last.to === to && last.built && last.error === null) return { diff: last, message: null };
  const operation = with_marker_token(diff_operation(d.settings, from, to));
  const result = await d.agents.get(d.settings.host).run(operation, { timeout_in_seconds: diff_timeout_in_seconds });
  if (result.exit_code === -1) return { diff: null, message: `Could not compare the closures: ${clip(result.stderr || result.stdout, 200)}` };
  const job_id = d.store.create_job({ deployment_id: d.id, kind: "diff", command: JSON.stringify(operation), agent: d.settings.host, run_id: null, trigger, started_epoch: d.now(),
    revision_id: launched_revision(d, "diff"),
  });
  d.store.append_output(job_id, [result.stdout, result.stderr].filter(Boolean).join("\n"));
  const diff = parse_diff(result.stdout, from, to, d.now(), job_id, marker_token_of(operation));
  const ok = result.exit_code === 0 && diff.error === null;
  d.store.finish_job(job_id, ok ? "succeeded" : "failed", result.exit_code, ok ? null : diff.error ?? `Exited with status ${result.exit_code}`, d.now());
  const saved = d.evaluation();
  saved.last_diff = diff;
  d.store.save_evaluation(d.id, saved);
  return { diff, message: diff.built ? null : "The flake's closure is not in the host's store yet; Build it first, or the switch builds it" };
}

// Reads every generation of the host's system profile.
export async function generations(d: DeploymentCore): Promise<{ generations: Generation[]; error: string | null }> {
  const result = await d.agents.get(d.settings.host).run(generations_operation(), { timeout_in_seconds: probe_timeout_in_seconds });
  const found = parse_generations(result.stdout);
  if (found.length === 0) return { generations: found, error: `Could not read the system profile's generations: ${clip(result.stderr || result.stdout, 200) || "none found"}` };
  return { generations: found, error: null };
}

// The closure size of each system generation, newest first, leaving out any nix could not size.
export async function generation_sizes(d: DeploymentCore): Promise<{ sizes: GenerationSize[]; error: string | null }> {
  const { generations: found, error } = await generations(d);
  if (error !== null) return { sizes: [], error };
  const paths = found.map((generation) => generation.path).filter(is_store_path);
  const result = await d.agents.get(d.settings.host).run(closure_size_operation(d.settings, paths), { timeout_in_seconds: closure_timeout_in_seconds });
  const sized = closure_sizes(result.stdout);
  if (sized.size === 0) return { sizes: [], error: `Could not size the system generations: ${clip(result.stderr || result.stdout, 200) || `status ${result.exit_code}`}` };
  const sizes = found.flatMap((generation) => {
    const size = sized.get(generation.path);
    return size === undefined ? [] : [{ generation: generation.generation, closure_size_bytes: size }];
  });
  return { sizes, error: null };
}

// Activates an earlier generation of the system profile, recording why; the caller has checked nothing else runs.
export async function start_roll_back(d: DeploymentCore, generation: number, reason: string, trigger: string): Promise<ActionOutcome> {
  const { generations: found, error } = await generations(d);
  if (error !== null) return { ok: false, message: error, job_id: null };
  const chosen = found.find((candidate) => candidate.generation === generation);
  if (chosen === undefined) return { ok: false, message: `Generation ${generation} is not one of the host's system generations`, job_id: null };
  if (chosen.current && chosen.profile) return { ok: false, message: `Generation ${generation} is already running`, job_id: null };
  const operation = rollback_operation(d.settings, generation, reason);
  const launched = await launch(d, "rollback", operation, trigger, false);
  if (launched.job_id === null) {
    const job_id = record_failed_launch(d, "rollback", operation, trigger, launched.error);
    return { ok: false, message: `Could not start the rollback: ${launched.error}`, job_id };
  }
  d.store.add_event(d.id, d.now(), "warning", `Rolling back to generation ${generation}: ${reason}`);
  return { ok: true, message: `Rollback to generation ${generation} started`, job_id: launched.job_id };
}

// Reads the dependency graph of the running closure, the flake's, or a generation's.
export async function closure(d: DeploymentCore, selector: { which?: "current" | "target"; generation?: number }): Promise<{ tree: ClosureTree | null; error: string | null }> {
  let path: string | null;
  if (selector.generation !== undefined) {
    const { generations: found, error } = await generations(d);
    if (error !== null) return { tree: null, error };
    path = found.find((candidate) => candidate.generation === selector.generation)?.path ?? null;
    if (path === null) return { tree: null, error: `Generation ${selector.generation} is not one of the host's system generations` };
  } else {
    path = selector.which === "target" ? d.evaluation().target : d.reading()?.current ?? null;
    if (path === null) return { tree: null, error: selector.which === "target" ? "The flake has not been evaluated yet" : "The running system has not been read yet" };
  }
  if (!is_store_path(path)) return { tree: null, error: `${path} is not a store path` };
  const result = await d.agents.get(d.settings.host).run(closure_operation(d.settings, path), { timeout_in_seconds: closure_timeout_in_seconds });
  if (result.exit_code !== 0) {
    const missing = selector.which === "target" ? "; the flake's closure may not be built on the host yet" : "";
    return { tree: null, error: `Could not read the closure of ${path}: ${clip(result.stderr || result.stdout, 300)}${missing}` };
  }
  const tree = parse_closure(result.stdout, path);
  return tree.paths.length === 0 ? { tree: null, error: `nix path-info printed nothing readable for ${path}` } : { tree, error: null };
}
