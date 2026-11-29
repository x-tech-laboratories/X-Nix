import { describe, expect, it } from "vitest";

import { agent_presence, reconnect_grace_in_seconds } from "../src/shared/agent_presence.ts";

const away = { own: false, connected: false, gone_epoch: 1000, wakes: false };

describe("agent presence", () => {
  it("reads the server's own host and a connected agent as they are", () => {
    expect(agent_presence({ ...away, own: true }, 5000)).toBe("server");
    expect(agent_presence({ ...away, connected: true, gone_epoch: null }, 5000)).toBe("connected");
  });

  it("reads an agent that just went away as reconnecting until it has missed a few redials", () => {
    expect(agent_presence(away, 1000 + reconnect_grace_in_seconds - 1)).toBe("reconnecting");
    expect(agent_presence(away, 1000 + reconnect_grace_in_seconds)).toBe("offline");
  });

  it("reads a host woken on demand as asleep rather than offline", () => {
    expect(agent_presence({ ...away, wakes: true }, 1000 + reconnect_grace_in_seconds - 1)).toBe("reconnecting");
    expect(agent_presence({ ...away, wakes: true }, 99_999)).toBe("asleep");
  });

  it("reads a wakeable host whose last wake failed as offline", () => {
    expect(agent_presence({ ...away, wakes: true, wake_failed: true }, 99_999)).toBe("offline");
    expect(agent_presence({ ...away, wakes: true, wake_failed: true }, 1000)).toBe("reconnecting");
  });

  it("reads an agent away since an unknown time as offline", () => {
    expect(agent_presence({ ...away, gone_epoch: null }, 1000)).toBe("offline");
  });
});
