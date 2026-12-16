import { afterEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

import type { FlakeRollout, RevisionRollout, RolloutStage } from "../src/web/api.ts";
import { RevisionsTable } from "../src/web/views/flakes.tsx";
import { ready_cards } from "../src/web/views/overview_cards.tsx";
import { rollout_focus, RolloutTracker, stage_href } from "../src/web/views/rollout.tsx";
import { defined } from "./helpers/defined.ts";
import { now, revision } from "./helpers/web_fixtures.ts";
import { render_loaded, serve, text_of } from "./helpers/web_render.ts";

vi.mock("@x-tech-laboratories/x-app/web/react/states", async (original) => ({
  ...(await original<typeof import("@x-tech-laboratories/x-app/web/react/states")>()),
  use_resource: (await import("./helpers/web_render.ts")).fake_use_resource,
}));

afterEach(() => void vi.unstubAllGlobals());

function stage(values: Partial<RolloutStage> = {}): RolloutStage {
  return {
    done: 1, total: 1, running: 0, failed: 0, held: 0, state: "done", note: "done",
    job_id: null, href_kind: null, href_id: null, ...values,
  };
}

function sample_rollout(values: Partial<RevisionRollout> = {}): RevisionRollout {
  return {
    recorded: stage({ note: "Recorded via a push webhook", href_kind: "flake", href_id: "infra" }),
    evaluated: stage({ done: 2, total: 2, note: "2/2 evaluated", job_id: 10, href_kind: "job", href_id: "10" }),
    built: stage({ done: 1, total: 2, running: 1, state: "running", note: "1/2 built (1 running)", job_id: 11, href_kind: "job", href_id: "11" }),
    cached: stage({ done: 1, total: 2, state: "waiting", note: "1/2 cached", href_kind: "cache", href_id: "main" }),
    switched: stage({ done: 0, total: 2, held: 1, state: "blocked", note: "0/2 switched (1 held): Held by soak", href_kind: "host", href_id: "orbit" }),
    ...values,
  };
}

describe("RolloutTracker", () => {
  it("renders all five stages with counts and direct click-through links", () => {
    const rollout = sample_rollout();
    const html = renderToStaticMarkup(<RolloutTracker rollout={rollout} />);
    const text = text_of(html);
    expect(text).toContain("Recorded");
    expect(text).toContain("Evaluated (2/2)");
    expect(text).toContain("Built (1/2)");
    expect(text).toContain("Cached (1/2)");
    expect(text).toContain("Switched (0/2)");
    expect(html).toContain('href="#/flakes/infra"');
    expect(html).toContain('href="#/jobs/11"');
    expect(html).toContain('href="#/cache/main"');
    expect(html).toContain('href="#/hosts/orbit"');
  });

  it("renders Abandoned and No cache labels and picks the highest-priority focus stage", () => {
    const abandoned = sample_rollout({
      recorded: stage({ state: "blocked", held: 1, note: "Abandoned by force push" }),
      built: stage({ done: 2, total: 2, state: "done" }),
      cached: stage({ done: 0, total: 0, state: "skipped", note: "No serving caches" }),
      switched: stage({ done: 2, total: 2, state: "done" }),
    });
    const html = renderToStaticMarkup(<RolloutTracker rollout={abandoned} compact />);
    expect(html).toContain("rollout-track-compact");
    expect(text_of(html)).toContain("Abandoned");
    expect(text_of(html)).toContain("No cache");

    expect(rollout_focus(sample_rollout())?.label).toBe("Built");
    expect(rollout_focus(sample_rollout({
      built: stage({ done: 2, total: 2, state: "done" }),
      cached: stage({ done: 2, total: 2, state: "done" }),
      switched: stage({ done: 2, total: 2, state: "done" }),
    }))).toBeNull();
    expect(stage_href(stage())).toBeNull();
  });

  it("renders RolloutTracker in RevisionsTable when rollout is present", async () => {
    const rev = revision(4, "abc1234".padEnd(40, "0"), { rollout: sample_rollout() });
    const html = await render_loaded(<RevisionsTable revisions={[rev]} />);
    expect(text_of(html)).toContain("Evaluated (2/2)");
    expect(text_of(html)).toContain("Built (1/2)");
    expect(html).toContain('href="#/jobs/11"');
  });
});

describe("Overview RolloutsCard", () => {
  const card = () => defined(ready_cards.find((each) => each.name === "rollouts")).render();

  it("lists each flake's latest revision rollout with focus note link", async () => {
    const item: FlakeRollout = {
      flake_id: "infra",
      flake_name: "Infra",
      revision: revision(7, "def5678".padEnd(40, "0"), { seen_epoch: now - 60 }),
      rollout: sample_rollout(),
    };
    serve({ "/api/rollouts": [item] });
    const html = await render_loaded(<>{card()}</>);
    const text = text_of(html);
    expect(text).toContain("Infra");
    expect(text).toContain("def5678");
    expect(text).toContain("Built (1/2)");
    expect(text).toContain("1/2 built (1 running)");
    expect(html).toContain('href="#/jobs/11"');
    expect(html).toContain('href="#/jobs?revision=7"');
  });

  it("shows an empty state before any revision is recorded", async () => {
    serve({ "/api/rollouts": [] });
    expect(text_of(await render_loaded(<>{card()}</>))).toContain("No revisions recorded yet.");
  });
});
