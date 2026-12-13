import { afterEach, describe, expect, it, vi } from "vitest";

import type { Deployment, Host } from "../src/web/api.ts";
import { closure_title } from "../src/web/closure_rows.ts";
import { host_presence, host_rows, row_status } from "../src/web/host_rows.ts";

const host = (name: string, values: Partial<Host> = {}) =>
  ({ name, own: false, agent: null, agent_gone_epoch: null, wake: null, wake_failed: false, reading: null, ...values }) as unknown as Host;
const deployment = (id: string, host_name: string | null, status: string | null) =>
  ({ id, host_name, reading: status === null ? null : { status } }) as unknown as Deployment;

afterEach(() => void vi.unstubAllGlobals());

describe("a host's row", () => {
  it("takes the worse of the host's status and its deployment's", () => {
    expect(row_status({ host: host("orbit"), deployment: null })).toBeNull();
    expect(row_status({ host: host("orbit", { reading: { status: "online" } } as Partial<Host>), deployment: deployment("orbit", "orbit", "warning") })).toBe("warning");
    expect(row_status({ host: host("orbit", { reading: { status: "failed" } } as Partial<Host>), deployment: deployment("orbit", "orbit", "info") })).toBe("failed");
  });

  it("names the agent's presence from the host's facts", () => {
    expect(host_presence(host("server", { own: true }))).toBe("server");
    expect(host_presence(host("orbit", { agent: {} } as Partial<Host>))).toBe("connected");
    expect(host_presence(host("orbit"), 1000)).toBe("offline");
  });

  it("pairs each host with the deployment that runs on it", async () => {
    const answers: Record<string, unknown> = {
      "/api/hosts": [host("orbit"), host("tide")],
      "/api/deployments": [deployment("orbit-deploy", "orbit", "online"), deployment("elsewhere", null, null)],
    };
    vi.stubGlobal("fetch", async (url: string) => new Response(JSON.stringify(answers[url]), { status: 200, headers: { "content-type": "application/json" } }));
    const rows = await host_rows();
    expect(rows.map(({ host: { name }, deployment }) => [name, deployment?.id ?? null])).toEqual([["orbit", "orbit-deploy"], ["tide", null]]);
  });
});

describe("the closure browser's title", () => {
  it("names a generation, the flake's closure or the running one", () => {
    expect(closure_title("12", "current")).toBe("Generation 12");
    expect(closure_title(null, "target")).toBe("The flake's closure");
    expect(closure_title(null, "current")).toBe("The running closure");
  });
});
