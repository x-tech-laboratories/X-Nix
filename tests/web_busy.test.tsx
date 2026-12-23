import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

import { useBusy } from "../src/web/views/shared.tsx";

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
