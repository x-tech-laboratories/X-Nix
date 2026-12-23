import { toast } from "@x-tech-laboratories/x-app/web/react/toasts";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

import { FreezeButton } from "../src/web/views/freeze.tsx";
import { ActionButton, refresh_action, useBusy } from "../src/web/views/shared.tsx";
import { action } from "./helpers/web_fixtures.ts";
import { lend_window, serve } from "./helpers/web_render.ts";

vi.mock("@x-tech-laboratories/x-app/web/react/toasts", async (original) => ({
  ...(await original<typeof import("@x-tech-laboratories/x-app/web/react/toasts")>()),
  toast: vi.fn<typeof import("@x-tech-laboratories/x-app/web/react/toasts").toast>(),
}));

type Run = ReturnType<typeof useBusy>[1];

// The `run` a button's component gets from useBusy, as drawn once.
function guard_of(): Run {
  let guard: Run | null = null;
  function Probe() {
    guard = useBusy()[1];
    return null;
  }
  renderToStaticMarkup(<Probe />);
  if (guard === null) throw new Error("useBusy was not drawn");
  return guard;
}

lend_window();

describe("useBusy", () => {
  it("drops a second call that arrives while the first is in flight, and allows another once it ends", async () => {
    const guard = guard_of();
    let release = (): void => undefined;
    let started = 0;
    const slow = () => new Promise<string>((resolve) => {
      started += 1;
      release = () => resolve("done");
    });

    const first = guard(slow);
    const second = await guard(slow);
    expect(second).toBeUndefined();
    expect(started).toBe(1);

    release();
    expect(await first).toBe("done");
    const third = guard(slow);
    release();
    expect(await third).toBe("done");
    expect(started).toBe(2);
  });

  it("lets the next call run after one throws", async () => {
    const guard = guard_of();
    await expect(guard(() => Promise.reject(new Error("no")))).rejects.toThrow("no");
    expect(await guard(() => Promise.resolve(7))).toBe(7);
  });
});

// The element a component draws, with its hooks run in a drawing of their own.
function element_of(make: () => ReactElement): ReactElement<{ onClick: () => void; disabled?: boolean }> {
  let element: ReactElement | null = null;
  function Probe() {
    element = make();
    return null;
  }
  renderToStaticMarkup(<Probe />);
  if (element === null) throw new Error("nothing was drawn");
  return element;
}

const frozen = { reason: "", by: "ada", since_epoch: 1 };

describe("buttons that post", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.mocked(toast).mockClear();
  });

  it("posts once for a double click on an action, then lets the next click through", async () => {
    const calls = serve({ "/api/deployments/web/actions/switch": { message: "Started", job_id: null } });
    const done = vi.fn<() => void>();
    const button = element_of(() => ActionButton({ action: action("switch", "Switch"), name: "web", actions_path: "/api/deployments/web/actions", done }));

    button.props.onClick();
    button.props.onClick();
    await vi.waitFor(() => expect(done).toHaveBeenCalledTimes(1));
    expect(calls.filter((call) => call.method === "POST")).toHaveLength(1);

    button.props.onClick();
    await vi.waitFor(() => expect(done).toHaveBeenCalledTimes(2));
  });

  it("thaws the fleet once for a double click and reloads the page it sits on", async () => {
    const calls = serve({ "/api/fleet/freeze": { message: "Thawed" } });
    const done = vi.fn<() => void>();
    const button = element_of(() => FreezeButton({ freeze: frozen, done }));

    button.props.onClick();
    button.props.onClick();
    await vi.waitFor(() => expect(done).toHaveBeenCalledTimes(1));
    expect(calls.filter((call) => call.method === "POST")).toHaveLength(1);
    expect(calls[0]?.body).toEqual({ frozen: false, reason: "" });
  });

  it("tells a failed refresh in plain words, and reloads either way", async () => {
    serve({ "/api/flakes/main/refresh": new Error("the flake cannot be read") });
    const done = vi.fn<() => void>();

    await refresh_action("/api/flakes/main", "Reading the flake…", done);

    expect(vi.mocked(toast).mock.calls.map((call) => call[0])).toEqual(["Reading the flake…", expect.stringContaining("the flake cannot be read")]);
    expect(done).toHaveBeenCalledTimes(1);
  });
});
