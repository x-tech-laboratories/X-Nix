// The badges every view shares.

import { MonitorBadge, monitor_status_words, state_words, WordBadge, type StateWord } from "@x-tech-laboratories/x-app/web/react/badges";
import type { FleetHostState, FleetRunState, Status } from "./api.ts";

// ── Badges ───────────────────────────────────────────────────────────────────

// A status in words, as its badge says it, for where only a colour shows it.
export function status_text(status: Status): string {
  return state_words[monitor_status_words[status]][0];
}

// A status in X-App's shared words; one not read yet is Not checked.
export function StatusBadge({ status }: { status: Status | null }) {
  return <MonitorBadge status={status} />;
}

const fleet_host_words: Record<FleetHostState, StateWord> = { queued: "queued", running: "running", verifying: "verifying", succeeded: "succeeded", failed: "failed", skipped: "skipped" };

export function FleetHostBadge({ state }: { state: FleetHostState }) {
  return <WordBadge word={fleet_host_words[state]} />;
}

const fleet_run_words: Record<FleetRunState, StateWord> = { running: "running", succeeded: "succeeded", failed: "failed", stopped: "stopped" };

export function FleetRunBadge({ state }: { state: FleetRunState }) {
  return <WordBadge word={fleet_run_words[state]} />;
}

