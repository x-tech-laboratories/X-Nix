// A cache's operations on its building host. A check evaluates every tracked target, sees whether that store path is in
// the local store, and asks the cache which of the closure's own paths it lacks, leaving out paths signed by an upstream
// cache, which Attic never stores. A target with a closure list is kept only in the cache: once a check finds it fully
// pushed, its closure's paths are written to that list and its build root is removed, so garbage collection frees the
// store, and later checks judge it by the list. Build and Push run one target and end by checking it again. Build all
// fetches the flake and its inputs once, then evaluates every target in one parallel pass of nix-eval-jobs, builds each as soon as its own evaluation ends, pushes it
// once built, and ends by checking every target. Each fact is printed as one tab-separated line after a marker.

// ── Imports ──────────────────────────────────────────────────────────────────

import { mkdirSync, mkdtempSync, readFileSync, readlinkSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { spawn } from "node:child_process";

import { whole_lines } from "@x-tech-laboratories/x-app-agent/programs";

import {
  flake_report_name, fresh_lookup, is_derivation, missing_tool_exit_code, nix_string, pushed_folder_variable, report_mark, type CacheBuildAllOperation, type CacheBuildOperation, type CacheCheckOperation,
  type CachePushOperation, type CacheSettings, type CacheTarget,
} from "../../shared/operations.ts";
import { checked_derivation, flake_refusal, is_active, no_policy, policy_refused_exit_code, record_system } from "../policy.ts";
import { marker, on_path, person_command, type Context } from "../programs.ts";
import { evaluate_toplevel, locked_url, nix_store_of } from "./deploy.ts";

// ── Reporting ────────────────────────────────────────────────────────────────

function report(context: Context, name: string, key: string, value: string): void {
  context.out.write(`${marker(context, report_mark)}\t${name}\t${key}\t${value.replace(/[\t\r\n]/g, " ")}\n`);
}

// The end of a program's error output, as short as a row can show.
function tail(text: string, length = 400): string {
  return text.trim().slice(-length);
}

// ── Checking ─────────────────────────────────────────────────────────────────

// Evaluates a target, answering its store path (and derivation for a system toplevel), or null after reporting why it could not.
// A system's toplevel is evaluated as a deployment's is, answered from nix's evaluation cache for a revision checked
// before; any other installable with `nix eval`, whose outPath names its first output.
async function evaluate_target(context: Context, cache: CacheSettings, target: CacheTarget, refresh: boolean): Promise<{ out: string; drv: string | null } | null> {
  const args = refresh ? ["--refresh"] : [];
  // nix's stderr reaches the run's output as it evaluates, and is kept for the error report.
  if (is_toplevel(target.attribute)) {
    const result = await evaluate_toplevel(context, cache.nix, target.installable, args, "both");
    if (result.exit_code !== 0) {
      report(context, target.name, "error", tail(result.stderr));
      return null;
    }
    return { out: result.stdout.trim(), drv: result.drv };
  }
  const result = await context.program(context, [...cache.nix, "eval", "--raw", "--no-write-lock-file", ...args, target.installable], { stdout: "keep", stderr: "both" });
  if (result.exit_code !== 0) {
    report(context, target.name, "error", tail(result.stderr));
    return null;
  }
  return { out: result.stdout.trim(), drv: null };
}

// ── Memory of what the cache holds ───────────────────────────────────────────

// How long a check may go on trusting what it remembers before asking the cache about a whole closure again, which
// catches paths the cache has since collected.
const full_check_seconds = 24 * 60 * 60;

// The closure the cache last held all of: its store path, when the cache was last asked about all of it, and its paths.
interface Pushed {
  out: string;
  checked_at: number;
  own: string[];
}

function pushed_file(target: CacheTarget): string | null {
  const folder = process.env[pushed_folder_variable];
  return folder ? join(folder, target.memo) : null;
}

// What is remembered for the target, when a whole check of it is recent enough to trust.
function read_pushed(target: CacheTarget, now: number): Pushed | null {
  const file = pushed_file(target);
  if (file === null) return null;
  const [out, checked_at, ...own] = read_lines(file);
  const at = Number(checked_at);
  if (out === undefined || !Number.isFinite(at) || now - at > full_check_seconds) return null;
  return { out, checked_at: at, own };
}

function write_pushed(target: CacheTarget, pushed: Pushed): void {
  const file = pushed_file(target);
  if (file === null) return;
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(`${file}.tmp`, [pushed.out, String(pushed.checked_at), ...pushed.own].map((line) => `${line}\n`).join(""));
  renameSync(`${file}.tmp`, file);
}

// ── Inspecting ───────────────────────────────────────────────────────────────

// Reports what the cache holds of the closure at `out`, dropping the build root of a target kept only in the cache.
// A closure the cache held all of at the last check is not asked about again, and of a changed one only the paths that
// closure lacked are, until a day has passed since the cache was last asked about a whole closure.
async function inspect(context: Context, cache: CacheSettings, target: CacheTarget, out: string): Promise<void> {
  const now = Math.floor(Date.now() / 1000);
  const pushed = read_pushed(target, now);
  const local = await context.program(context, [...cache.nix, "path-info", out], { stdout: "drop", stderr: "drop" });
  let own: string[];
  let built = true;
  const listed = target.list === null ? [] : read_lines(target.list);
  if (pushed !== null && pushed.out === out && (local.exit_code === 0 || listed[0] === out)) {
    // Unchanged since the cache held all of it: nothing to walk or ask.
    report(context, target.name, "built", "1");
    if (local.exit_code !== 0) report(context, target.name, "local", "0");
    report(context, target.name, "own", String(pushed.own.length));
    return;
  }
  if (local.exit_code === 0) {
    report(context, target.name, "built", "1");
    own = await own_paths(context, cache, out);
  } else if (listed[0] === out) {
    // A target dropped from the store is judged by the closure list written when it was dropped.
    report(context, target.name, "built", "1");
    report(context, target.name, "local", "0");
    own = listed.slice(1);
  } else {
    report(context, target.name, "built", "0");
    built = false;
    own = [out];
  }
  report(context, target.name, "own", String(own.length));

  const held = new Set(pushed?.own ?? []);
  const asking = own.filter((path) => !held.has(path));
  let missing: string[] = [];
  if (asking.length > 0) {
    // nix path-info fails outright on a path a binary cache lacks since Nix 2.35, where nix-store lists it.
    const asked = await context.program(context, [nix_store(cache), ...cache.nix.slice(1), ...fresh_lookup, "--store", cache.cache_url, "--check-validity", "--print-invalid", ...asking], {
      stdout: "keep", stderr: "keep",
    });
    if (asked.exit_code !== 0) {
      report(context, target.name, "cache_error", tail(asked.stderr));
      return;
    }
    missing = lines(asked.stdout);
  }
  for (const path of missing) report(context, target.name, "missing", path);
  // A whole closure asked about restarts the day; one asked about only in part keeps the last whole check's time.
  if (missing.length === 0 && built) write_pushed(target, { out, checked_at: pushed === null ? now : pushed.checked_at, own });

  // Only a root still pointing at this closure is dropped, and its list is in place before the root goes.
  if (missing.length === 0 && target.link !== null && target.list !== null && link_of(target.link) === out) {
    writeFileSync(`${target.list}.tmp`, [out, ...own].map((path) => `${path}\n`).join(""));
    renameSync(`${target.list}.tmp`, target.list);
    rmSync(target.link, { force: true });
    report(context, target.name, "dropped", "1");
  }
}

// The closure's paths the cache must hold itself, leaving out those an upstream cache has signed.
async function own_paths(context: Context, cache: CacheSettings, out: string): Promise<string[]> {
  if (cache.upstream_keys.length === 0) {
    const listed = await context.program(context, [...cache.nix, "path-info", "-r", out], { stdout: "keep", stderr: "drop" });
    return lines(listed.stdout);
  }
  const listed = await context.program(context, [...cache.nix, "path-info", "-r", "--sigs", out], { stdout: "keep", stderr: "drop" });
  const upstream = cache.upstream_keys.map((key) => `${key}:`);
  // nix pads the path column with spaces and then a tab, so the widest path has only the tab before its signatures.
  return lines(listed.stdout)
    .map((line) => line.split(/\s+/))
    .filter(([, ...signatures]) => !signatures.some((signature) => upstream.some((key) => signature.startsWith(key))))
    .flatMap(([path]) => (path ? [path] : []));
}

// The nix-store installed beside the cache's nix.
export function nix_store(cache: CacheSettings): string {
  return nix_store_of(cache.nix);
}

function is_toplevel(attribute: string): boolean {
  return /^nixosConfigurations\.("[^"]*"|[^.]+)\.config\.system\.build\.toplevel$/.test(attribute);
}

async function check_target(context: Context, cache: CacheSettings, target: CacheTarget, refresh: boolean): Promise<boolean> {
  const evaluated = await evaluate_target(context, cache, target, refresh);
  if (evaluated === null) return false;
  if (evaluated.drv !== null) {
    const policy = context.policy ?? no_policy;
    record_system(policy, evaluated.out, evaluated.drv, cache.flake, policy.require_signed_commits);
    report(context, target.name, "drv", evaluated.drv);
  }
  report(context, target.name, "target", evaluated.out);
  await inspect(context, cache, target, evaluated.out);
  return true;
}

// ── Check ────────────────────────────────────────────────────────────────────

// Reads the flake's metadata, fetching a remote flake afresh, then evaluates every target from the locked reference it
// names, so every target is judged at the revision reported, and a revision checked before is answered from nix's
// evaluation cache. When the read fails, only the first evaluation that succeeds refetches the flake.
export async function cache_check(context: Context, operation: CacheCheckOperation): Promise<number> {
  const { cache } = operation;
  const { metadata, locked } = await read_flake(context, cache, "drop");
  let refresh = cache.refresh && locked === null;
  const pending = operation.targets.map((target) => (locked === null ? target : { ...target, installable: `${locked}#${target.attribute}` }));
  // A flake still to be fetched afresh is fetched by one evaluation at a time, until one succeeds.
  while (refresh && pending.length > 0) {
    if (await check_target(context, cache, pending.shift()!, true)) refresh = false;
  }
  // The rest are evaluated and checked side by side, each answered from nix's evaluation cache for a revision checked
  // before, passing on whole lines so their output never interleaves mid-line.
  const lined = { ...context, out: whole_lines(context.out), err: whole_lines(context.err) };
  const worker = async () => {
    for (let target = pending.shift(); target !== undefined; target = pending.shift()) await check_target(lined, cache, target, false);
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(operation.eval_workers ?? 1, pending.length)) }, worker));
  lined.out.flush();
  lined.err.flush();
  report(context, flake_report_name, "metadata", metadata.stdout.trim());
  return 0;
}

// Reads the flake's metadata, fetching a remote flake afresh, answering it with the locked reference it names for a
// remote flake, or null for a local one or when the read named none.
async function read_flake(context: Context, cache: CacheSettings, stderr: "drop" | "both") {
  const refresh = cache.refresh ? ["--refresh"] : [];
  const metadata = await context.program(context, [...cache.nix, "flake", "metadata", "--json", "--no-write-lock-file", ...refresh, cache.flake], { stdout: "keep", stderr });
  return { metadata, locked: cache.refresh && metadata.exit_code === 0 ? locked_url(metadata.stdout) : null };
}

// ── Build ────────────────────────────────────────────────────────────────────

// Builds one target from the flake's latest revision (or its evaluated derivation when present in the store), pushes
// what it built when there is a push_command, then checks it.
export async function cache_build(context: Context, operation: CacheBuildOperation): Promise<number> {
  const { cache, target } = operation;
  const policy = context.policy ?? no_policy;
  const checked = (path: string) => !is_active(policy) || checked_derivation(policy, path);
  let drv: string | null = null;
  if (operation.drv != null && is_derivation(operation.drv) && checked(operation.drv)) {
    const present = await context.program(context, [...cache.nix, "path-info", operation.drv], { stdout: "drop", stderr: "drop" });
    if (present.exit_code === 0) drv = operation.drv;
  }
  if (drv !== null) context.out.write(`Building ${drv}, the derivation the evaluation named, without evaluating the flake again\n`);
  const link = target.link === null ? ["--no-link"] : ["--out-link", target.link];
  if (cache.build_root_dir !== null) mkdirSync(cache.build_root_dir, { recursive: true });
  const build_target = drv === null ? [...(cache.refresh ? ["--refresh"] : []), target.installable] : [`${drv}^*`];
  const argv = [...cache.nix, "build", "--print-out-paths", ...link, ...cache.build_args, ...build_target];
  const built = await context.program(context, argv, { echo: true, stdout: "keep" });
  let status = built.exit_code;
  const out = lines(built.stdout).pop() ?? "";
  // Pushed here rather than left to a store watcher, so the check that follows never races the upload.
  if (status === 0 && out !== "" && cache.push_command !== null) status = (await push(context, cache, out)).exit_code || status;
  if (out !== "") {
    report(context, target.name, "target", out);
    await inspect(context, cache, target, out);
  }
  return status;
}

// Pushes one target's store path, then checks it again; the push's status is the run's.
export async function cache_push(context: Context, operation: CachePushOperation): Promise<number> {
  const { cache, target, path } = operation;
  const pushed = await push(context, cache, path);
  report(context, target.name, "target", path);
  await inspect(context, cache, target, path);
  return pushed.exit_code;
}

function push(context: Context, cache: CacheSettings, path: string) {
  return context.program(context, person_command(`${cache.push_command} "$1"`).concat(["x-nix-push", path]), { echo: true });
}

// ── Build all ────────────────────────────────────────────────────────────────

interface Outcome {
  word: "ok" | "failed" | "push_failed";
  seconds: number;
  out: string;
}

// One line nix-eval-jobs prints for a target once its evaluation ends.
interface EvaluatedJob {
  attr?: string;
  error?: string;
  drvPath?: string;
  outputs?: Record<string, string>;
}

const attribute_segment = `(?:[A-Za-z_][A-Za-z0-9_'-]*|"[^"\\\\$\\n\\r\\0]+")`;
const valid_attribute_path = new RegExp(`^${attribute_segment}(?:\\.${attribute_segment})*$`);

export async function cache_build_all(context: Context, operation: CacheBuildAllOperation): Promise<number> {
  const { cache, targets } = operation;
  for (const target of targets) {
    if (!valid_attribute_path.test(target.attribute)) {
      context.err.write(`Invalid cache target attribute ${target.attribute}\n`);
      return 2;
    }
  }
  if ((await on_path(operation.eval_jobs)) === null) {
    context.err.write(`${operation.eval_jobs} is not installed on this host; Build all needs it on the PATH of services.x-nix or services.x-nix-agent\n`);
    return missing_tool_exit_code;
  }
  const scratch = mkdtempSync(join(tmpdir(), "x-nix-build-all-"));
  try {
    const keyed = new Map(targets.map((target, index) => [`t${index}`, target]));
    const errors = new Map<string, string>();
    const outcomes = new Map<string, Promise<Outcome>>();

    const build_one = async (target: CacheTarget, drv: string, out: string): Promise<Outcome> => {
      const started = Date.now();
      const link = target.link === null ? ["--no-link"] : ["--out-link", target.link];
      if (cache.build_root_dir !== null) mkdirSync(cache.build_root_dir, { recursive: true });
      // Builds run side by side, so each passes on whole lines and nix's structured log reaches the job unbroken.
      const lined = { ...context, out: whole_lines(context.out), err: whole_lines(context.err) };
      const built = await context.program(lined, [...cache.nix, "build", ...link, ...cache.build_args, `${drv}^*`]);
      let word: Outcome["word"] = built.exit_code === 0 ? "ok" : "failed";
      if (word === "ok" && cache.push_command !== null && (await push(lined, cache, out)).exit_code !== 0) word = "push_failed";
      lined.out.flush();
      lined.err.flush();
      context.out.write(`${target.name}: ${word}\n`);
      return { word, seconds: Math.round((Date.now() - started) / 1000), out };
    };

    // Every worker evaluates the one revision fetched here, with its inputs already in the store.
    const flake = await fetch_flake(context, cache);
    if (context.policy !== undefined) {
      const refusal = flake_refusal(flake, context.policy);
      if (refusal !== null) {
        context.err.write(`${refusal}\n`);
        return policy_refused_exit_code;
      }
    }
    const entries = targets.map((target, index) => `t${index} = flake.${target.attribute};`).join(" ");
    const expression = `let flake = builtins.getFlake ${nix_string(flake)}; in { ${entries} }`;
    // A remote flake left unlocked is fetched afresh, as every other job does with --refresh.
    const fresh = cache.refresh && flake === cache.flake ? ["--option", "tarball-ttl", "0"] : [];
    const args = ["--impure", "--workers", String(operation.eval_workers), "--gc-roots-dir", join(scratch, "roots"), ...fresh, "--expr", expression];
    mkdirSync(join(scratch, "roots"));
    // nix-eval-jobs prints one JSON line per target as its evaluation ends, and that target's build starts at once.
    const evaluation = await evaluate_jobs(context, operation.eval_jobs, args, (job) => {
      const target = job.attr === undefined ? undefined : keyed.get(job.attr);
      if (target === undefined || job.attr === undefined) return;
      if (job.error !== undefined) {
        errors.set(job.attr, tail(job.error.replace(/\n/g, " ")));
        context.out.write(`${target.name}: evaluation failed\n`);
        return;
      }
      const out = job.outputs?.out ?? "";
      context.out.write(`${target.name}: evaluated, building ${out}\n`);
      // A build that throws fails that target alone, handled at once so it is never an unhandled rejection while the
      // evaluation goes on.
      outcomes.set(job.attr, build_one(target, job.drvPath ?? "", out).catch((error: unknown): Outcome => {
        context.out.write(`${target.name}: failed: ${error instanceof Error ? error.message : String(error)}\n`);
        return { word: "failed", seconds: 0, out };
      }));
    });

    let status = evaluation.exit_code === 0 ? 0 : 1;
    // Each target is reported in turn once every build has ended.
    for (const [key, target] of keyed) {
      const error = errors.get(key);
      const outcome = await outcomes.get(key);
      if (outcome === undefined) {
        report(context, target.name, "error", error ?? `nix-eval-jobs never evaluated it: ${tail(evaluation.stderr, 300)}`);
        report(context, target.name, "build", "eval_failed");
        status = 1;
        continue;
      }
      report(context, target.name, "build", outcome.word);
      report(context, target.name, "build_seconds", String(outcome.seconds));
      if (outcome.word !== "ok") status = 1;
      report(context, target.name, "target", outcome.out);
      await inspect(context, cache, target, outcome.out);
    }
    return status;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

// Fetches the flake and every input it locks before nix-eval-jobs starts, answering the flake to evaluate: a remote one
// locked to the revision just fetched. Each nix-eval-jobs worker is its own Nix process that fetches the flake on its own,
// so without this one worker waits on another for every input ("waiting for another Nix process to finish fetching
// input"), each worker it restarts fetches them again, and a worker restarted after the branch moved would evaluate a
// newer revision. When the fetch fails, the flake is handed on as it was and nix-eval-jobs fetches it itself.
async function fetch_flake(context: Context, cache: CacheSettings): Promise<string> {
  const flake = cache.refresh ? (await read_flake(context, cache, "both")).locked ?? cache.flake : cache.flake;
  const archived = await context.program(context, [...cache.nix, "flake", "archive", "--no-write-lock-file", flake], { stdout: "drop", stderr: "both" });
  if (archived.exit_code !== 0) context.err.write("Could not fetch the flake's inputs ahead of evaluation; each nix-eval-jobs worker fetches them itself\n");
  return flake;
}

// Runs nix-eval-jobs, handing each JSON line to `each` as it is printed, with its stderr shown and its end kept.
function evaluate_jobs(context: Context, program: string, args: string[], each: (job: EvaluatedJob) => void): Promise<{ exit_code: number; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(program, args, { detached: context.own_groups, stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";
    const err = whole_lines(context.err);
    child.stderr.on("data", (chunk: Buffer) => {
      err.write(chunk);
      stderr = (stderr + chunk.toString("utf8")).slice(-4096);
    });
    createInterface({ input: child.stdout }).on("line", (line) => {
      let job: EvaluatedJob;
      try {
        job = JSON.parse(line) as EvaluatedJob;
      } catch {
        // A line that is not JSON is not one of the jobs.
        return;
      }
      // A job the handler cannot take is said in the output, rather than left to look as if it was never evaluated.
      try {
        each(job);
      } catch (error) {
        context.err.write(`Could not take the evaluated job ${JSON.stringify(job.attr ?? null)}: ${error instanceof Error ? error.message : String(error)}\n`);
      }
    });
    const stop = () => child.kill("SIGTERM");
    context.signal.addEventListener("abort", stop, { once: true });
    child.on("error", (error) => resolve({ exit_code: 127, stderr: error.message }));
    child.on("close", (code) => {
      context.signal.removeEventListener("abort", stop);
      err.flush();
      resolve({ exit_code: code ?? 1, stderr });
    });
  });
}

// ── Helpers ──────────────────────────────────────────────────────────────────

function lines(text: string): string[] {
  return text.split("\n").map((line) => line.trim()).filter(Boolean);
}

function read_lines(path: string): string[] {
  try {
    return lines(readFileSync(path, "utf8"));
  } catch {
    // No file is no lines.
    return [];
  }
}

function link_of(path: string): string | null {
  try {
    return readlinkSync(path);
  } catch {
    // No link there.
    return null;
  }
}
