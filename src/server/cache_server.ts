// The cache server's own health and size: its `/nix-cache-info`, and the `/health` and Prometheus `/metrics` endpoints an
// Attic or Harmonia server may offer. The X-Nix server fetches each configured URL itself every cycle, and the cache's
// page shows what they answered with a status of its own, apart from the targets' status. With `gc_unit` or
// `storage_path`, the cache's first host also reads the server's garbage collection unit and the filesystem its data is
// kept on, for a server such as atticd that offers no metrics; a last collection that failed raises a warning.

// ── Imports ──────────────────────────────────────────────────────────────────

import { worse, type CacheSettings } from "./config.ts";
import type { CacheCollection, CacheStorage, MetricSample, CacheServerReading } from "../shared/api_types.ts";
import { read_facts } from "../shared/facts.ts";
import type { CacheStorageFacts, Operation, UnitRun } from "../shared/operations.ts";
import { group } from "../shared/text.ts";
export type { CacheStorage, MetricSample, CacheServerReading } from "../shared/api_types.ts";

// ── Shapes ───────────────────────────────────────────────────────────────────

// How the server fetches a URL; tests pass their own.
export type Fetcher = (url: string, init: { signal: AbortSignal }) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;

const fetch_timeout_in_milliseconds = 10_000;

// The page lists at most this many metric samples.
const metrics_shown = 20;

// ── Parsing ──────────────────────────────────────────────────────────────────

// The `Key: value` lines of a nix-cache-info file.
function parse_cache_info(text: string): Record<string, string> {
  const fields: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const match = /^([A-Za-z]+):\s*(.*)$/.exec(line.trim());
    if (match !== null) fields[group(match, 1)] = group(match, 2);
  }
  return fields;
}

// Every sample of a Prometheus text exposition, skipping comments and lines it cannot read.
export function parse_metrics(text: string): MetricSample[] {
  const samples: MetricSample[] = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;
    const match = /^([A-Za-z_:][A-Za-z0-9_:]*(?:\{[^}]*\})?)\s+(\S+)/.exec(trimmed);
    if (match === null) continue;
    const value = Number(group(match, 2));
    if (Number.isFinite(value)) samples.push({ name: group(match, 1), value });
  }
  return samples;
}

// The metric's name without its labels.
function bare_name(sample: MetricSample): string {
  const brace = sample.name.indexOf("{");
  return brace === -1 ? sample.name : sample.name.slice(0, brace);
}

// ── Probing ──────────────────────────────────────────────────────────────────

// Whether the cache names any endpoint to read.
function has_server_urls(settings: CacheSettings): boolean {
  return settings.info_url !== null || settings.health_url !== null || settings.metrics_url !== null;
}

async function fetch_text(fetcher: Fetcher, url: string): Promise<{ ok: true; text: string } | { ok: false; error: string }> {
  try {
    const response = await fetcher(url, { signal: AbortSignal.timeout(fetch_timeout_in_milliseconds) });
    const text = await response.text();
    if (!response.ok) return { ok: false, error: `${url} answered ${response.status}${text.trim() ? `: ${text.trim().slice(0, 200)}` : ""}` };
    return { ok: true, text };
  } catch (error) {
    return { ok: false, error: `Could not reach ${url}: ${(error as Error).message}` };
  }
}

// Reads every configured endpoint at once and judges them, or answers null when the cache names none.
export async function probe_cache_server(settings: CacheSettings, fetcher: Fetcher, now: number): Promise<CacheServerReading | null> {
  if (!has_server_urls(settings)) return null;
  const skipped = Promise.resolve(null);
  const [info, health, metrics] = await Promise.all([
    settings.info_url === null ? skipped : fetch_text(fetcher, settings.info_url),
    settings.health_url === null ? skipped : fetch_text(fetcher, settings.health_url),
    settings.metrics_url === null ? skipped : fetch_text(fetcher, settings.metrics_url),
  ]);
  const reading: CacheServerReading = { status: "online", checked_epoch: now, messages: [], info: null, healthy: null, size_bytes: null, metrics: [] };
  const fail = (text: string) => {
    reading.status = worse(reading.status, settings.server_status);
    reading.messages.push({ level: settings.server_status === "failed" ? "error" : "warning", text });
  };

  if (info !== null) {
    if (info.ok) {
      reading.info = parse_cache_info(info.text);
      if (reading.info.StoreDir === undefined) fail(`${settings.info_url} is not a nix-cache-info file`);
      else reading.messages.push({ level: "info", text: `Serves ${reading.info.StoreDir}${reading.info.Priority ? ` at priority ${reading.info.Priority}` : ""}` });
    } else fail(info.error);
  }
  if (health !== null) {
    reading.healthy = health.ok;
    if (health.ok) reading.messages.push({ level: "info", text: "Reports itself healthy" });
    else fail(`Not healthy: ${health.error}`);
  }
  if (metrics !== null) {
    if (metrics.ok) {
      const samples = parse_metrics(metrics.text);
      const sized = samples.filter((sample) => bare_name(sample) === settings.size_metric);
      if (sized.length > 0) reading.size_bytes = sized.reduce((sum, sample) => sum + sample.value, 0);
      else if (settings.size_metric !== null) reading.messages.push({ level: "info", text: `${settings.metrics_url} has no ${settings.size_metric}` });
      reading.metrics = samples.filter((sample) => bare_name(sample) === settings.size_metric || bare_name(sample).endsWith("_bytes")).slice(0, metrics_shown);
    } else fail(metrics.error);
  }
  return reading;
}

// ── Storage ──────────────────────────────────────────────────────────────────

// The unit states systemd gives a unit while it runs; a oneshot service is activating until it ends.
const running_states = new Set(["activating", "active", "deactivating", "reloading", "refreshing"]);

// The read of the cache server's storage on its host, or null when the cache sets neither gc_unit nor storage_path.
export function cache_storage_operation(settings: CacheSettings): Operation | null {
  if (settings.gc_unit === null && settings.storage_path === null) return null;
  return { kind: "cache_storage", unit: settings.gc_unit, path: settings.storage_path };
}

// Whether the cache shows anything of its storage, which retention alone does.
export function has_storage(settings: CacheSettings): boolean {
  return settings.gc_unit !== null || settings.storage_path !== null || settings.retention !== null;
}

// The storage read's facts, each field checked, or null when it printed none.
export function parse_storage(stdout: string): CacheStorageFacts | null {
  return read_facts(stdout, (value) => {
    if (typeof value !== "object" || value === null) return null;
    const fields = value as Record<string, unknown>;
    const number = (field: unknown) => (typeof field === "number" && Number.isFinite(field) ? field : null);
    const unit = typeof fields.unit === "object" && fields.unit !== null ? fields.unit as Record<string, unknown> : null;
    return {
      unit: unit === null ? null : {
        active_state: String(unit.active_state ?? ""), result: String(unit.result ?? ""),
        started_epoch: number(unit.started_epoch), finished_epoch: number(unit.finished_epoch), exit_status: number(unit.exit_status),
      },
      used_bytes: number(fields.used_bytes),
      size_bytes: number(fields.size_bytes),
      error: typeof fields.error === "string" ? fields.error : null,
    };
  });
}

// The last collection from the unit's run; an end from before the run started is the end of an earlier one.
function collection_of(unit: string, run: UnitRun): CacheCollection {
  const running = running_states.has(run.active_state);
  const ended = run.finished_epoch !== null && (run.started_epoch === null || run.finished_epoch >= run.started_epoch);
  return {
    unit, running, result: run.result, started_epoch: run.started_epoch, finished_epoch: !running && ended ? run.finished_epoch : null, exit_status: run.exit_status,
  };
}

// The storage the read found, or only the retention with why it could not be read.
export function storage_of(settings: CacheSettings, facts: CacheStorageFacts | null, error: string | null): CacheStorage {
  return {
    retention: settings.retention,
    used_bytes: facts?.used_bytes ?? null,
    size_bytes: facts?.size_bytes ?? null,
    gc: facts?.unit && settings.gc_unit !== null ? collection_of(settings.gc_unit, facts.unit) : null,
    error: error ?? facts?.error ?? null,
  };
}

// Whether the last collection that ended failed; one that never ran has not.
export function collection_failed(gc: CacheCollection | null): boolean {
  return gc !== null && !gc.running && gc.started_epoch !== null && gc.result !== "" && gc.result !== "success";
}

// Adds the storage to the reading: its used bytes as the cache's size when no metric gave one, and a warning when the
// last collection failed.
export function with_storage(reading: CacheServerReading, storage: CacheStorage): CacheServerReading {
  const judged: CacheServerReading = { ...reading, storage, messages: [...reading.messages] };
  if (judged.size_bytes === null && storage.used_bytes !== null) judged.size_bytes = storage.used_bytes;
  if (collection_failed(storage.gc)) {
    judged.status = worse(judged.status, "warning");
    judged.messages.push({ level: "warning", text: `Garbage collection last failed: ${storage.gc!.result}` });
  }
  return judged;
}

// A reading of the storage alone, for a cache that names no endpoint.
export function empty_reading(now: number): CacheServerReading {
  return { status: "online", checked_epoch: now, messages: [], info: null, healthy: null, size_bytes: null, metrics: [] };
}
