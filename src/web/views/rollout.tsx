// Unified horizontal Revision Rollout tracker:
// Recorded -> Evaluated (N/N) -> Built (N/N) -> Cached (N/N) -> Switched (N/N)
// with direct click-through to whatever job, host, cache or flake is running, failed or blocked.

import { Badge, type Tone } from "@x-tech-laboratories/x-app/web/react/badges";
import { Empty, Loaded, use_resource } from "@x-tech-laboratories/x-app/web/react/states";
import { Age } from "@x-tech-laboratories/x-app/web/react/time";
import { link } from "@x-tech-laboratories/x-app/web/router";
import { api, type FlakeRollout, type RevisionRollout, type RolloutStage, type RolloutStageState } from "../api.ts";
import { live, revision_label } from "./shared.tsx";

const stage_tones: Record<RolloutStageState, Tone> = {
  done: "good",
  running: "info",
  blocked: "warn",
  failed: "bad",
  waiting: "none",
  skipped: "none",
};

const stage_order: readonly [key: keyof RevisionRollout, label: string, counted: boolean][] = [
  ["recorded", "Recorded", false],
  ["evaluated", "Evaluated", true],
  ["built", "Built", true],
  ["cached", "Cached", true],
  ["switched", "Switched", true],
];

// The route a rollout stage clicks through to, or null when nothing is linked.
export function stage_href(stage: RolloutStage): string | null {
  if (stage.href_kind === null || stage.href_id === null) return null;
  if (stage.href_kind === "job") return link(["jobs", stage.href_id]);
  if (stage.href_kind === "host") return link(["hosts", stage.href_id]);
  if (stage.href_kind === "cache") return link(["cache", stage.href_id]);
  return link(["flakes", stage.href_id]);
}

function stage_text(key: keyof RevisionRollout, label: string, counted: boolean, stage: RolloutStage): string {
  if (key === "recorded") return stage.state === "blocked" ? "Abandoned" : label;
  if (!counted || stage.state === "skipped") return stage.state === "skipped" && key === "cached" ? "No cache" : label;
  return `${label} (${stage.done}/${stage.total})`;
}

// The single most urgent active or blocked stage of a rollout, for a one-line callout on the Overview card.
export function rollout_focus(rollout: RevisionRollout): { label: string; stage: RolloutStage } | null {
  const entries = stage_order.map(([key, label]) => ({ label, stage: rollout[key] }));
  for (const state of ["failed", "running", "blocked", "waiting"] as const) {
    const found = entries.find((entry) => entry.stage.state === state);
    if (found !== undefined) return found;
  }
  return null;
}

// Horizontal 5-stage tracker rendered on Overview rollout rows and on each Flake revision row.
export function RolloutTracker({ rollout, compact = false }: { rollout: RevisionRollout; compact?: boolean }) {
  return (
    <ol className={compact ? "rollout-track rollout-track-compact" : "rollout-track"} aria-label="Revision rollout">
      {stage_order.map(([key, label, counted], index) => {
        const stage = rollout[key];
        const text = stage_text(key, label, counted, stage);
        const href = stage_href(stage);
        const badge = <Badge tone={stage_tones[stage.state]} title={stage.note}>{text}</Badge>;
        return (
          <li key={key} className={`rollout-step rollout-state-${stage.state}`}>
            {index > 0 && <span className="rollout-arrow" aria-hidden="true">→</span>}
            {href === null ? badge : <a className="rollout-link" href={href} title={stage.note}>{badge}</a>}
          </li>
        );
      })}
    </ol>
  );
}

// Overview dashboard card showing each flake's latest revision progressing through the rollout pipeline.
export function RolloutsCard() {
  const rollouts = use_resource(() => api<FlakeRollout[]>("/api/rollouts"), [], live);
  return (
    <Loaded resource={rollouts}>
      {(items) => {
        if (items.length === 0) return <Empty title="No revisions recorded yet." hint="Once a flake is read or updated, its latest commit's progress across evaluation, build, cache and hosts shows here." />;
        return (
          <ul className="rollouts-list">
            {items.map((item) => {
              const focus = rollout_focus(item.rollout);
              const focus_href = focus === null ? null : stage_href(focus.stage);
              return (
                <li key={item.flake_id} className="rollout-row">
                  <div className="rollout-head">
                    <a className="rollout-flake" href={link(["flakes", item.flake_id])}>{item.flake_name}</a>
                    <code title={item.revision.commit}>{revision_label(item.revision.commit)}</code>
                    <span className="muted"><Age epoch={item.revision.seen_epoch} /></span>
                    <a className="rollout-jobs-link muted" href={link(["jobs"], { revision: String(item.revision.id) })}>Jobs</a>
                  </div>
                  <RolloutTracker rollout={item.rollout} />
                  {focus !== null && (
                    <div className="rollout-note muted">
                      {focus_href === null
                        ? focus.stage.note
                        : <a href={focus_href}>{focus.stage.note}</a>}
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        );
      }}
    </Loaded>
  );
}
