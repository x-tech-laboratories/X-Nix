import { describe, expect, it, vi } from "vitest";

import type { Fleet } from "../src/web/api.ts";
import { FreezeButton, FrozenBanner } from "../src/web/views/freeze.tsx";
import { now } from "./helpers/web_fixtures.ts";
import { buttons_of, render_loaded, serve, text_of } from "./helpers/web_render.ts";

vi.mock("@x-tech-laboratories/x-app/web/react/states", async (original) => ({
  ...(await original<typeof import("@x-tech-laboratories/x-app/web/react/states")>()),
  use_resource: (await import("./helpers/web_render.ts")).fake_use_resource,
}));

const fleet = (freeze: Fleet["freeze"]): Fleet => ({ freeze, parallel: 4, stages: [], sync_timeout: 1800, soak: 0, approve_stages: false, tags: [], runs: [] });

describe("the fleet's freeze", () => {
  it("shows a banner over the page while the fleet is frozen, naming who froze it and why", async () => {
    serve({ "/api/fleet": fleet({ reason: "release week", by: "ada", since_epoch: now - 3600 }) });

    const text = text_of(await render_loaded(<FrozenBanner />));

    expect(text).toContain("The fleet is frozen by ada since");
    expect(text).toContain(": release week. No automatic switch, scheduled Build, Build all or flake update starts until the owner thaws it");
  });

  it("shows nothing while the fleet is not frozen", async () => {
    serve({ "/api/fleet": fleet(null) });

    expect(text_of(await render_loaded(<FrozenBanner />))).toBe("");
  });

  it("offers to freeze a running fleet and to thaw a frozen one", async () => {
    expect(buttons_of(await render_loaded(<FreezeButton freeze={null} />))).toEqual({ "Freeze the fleet": false });
    expect(buttons_of(await render_loaded(<FreezeButton freeze={{ reason: "", by: "ada", since_epoch: now }} />))).toEqual({ "Thaw the fleet": false });
  });
});
