import { createSocket } from "node:dgram";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { perform } from "../src/agent/operations/index.ts";
import { spawn_program, type Context } from "../src/agent/programs.ts";
import { sudo_groups_variable } from "../src/agent/sudo_groups.ts";
import { AgentPool, type Agent } from "../src/server/agents/agent.ts";
import { job_inhibitor, kept_awake_job, magic_packet, send_magic_packet, wake_operation, type WakeSettings } from "../src/server/agents/wake.ts";
import { start_run, stop_job, track_wake } from "../src/server/runs.ts";
import { ConfigError, host_settings, parse_config } from "../src/server/config.ts";
import { Host } from "../src/server/host.ts";
import { Store } from "../src/server/store.ts";
import type { Operation } from "../src/shared/operations.ts";

const tide: WakeSettings = { mac: "aa:bb:cc:dd:ee:ff", broadcast: "127.0.0.1", port: 9, timeout: 1, via: null, screen_off: null };

const plain: Operation = { kind: "probe" };

function fake_agent(name: string, operations: Operation[] = [], exit_code = 0): Agent {
  return {
    run: async (operation) => {
      operations.push(operation);
      return { exit_code, stdout: name, stderr: "" };
    },
    start: async (run_id, operation) => {
      operations.push(operation);
      return { run_id, pid: 1, started_epoch: 0 } as never;
    },
    poll: async () => ({ alive: false, exit_code: 0, new_output: "", offset: 0 }) as never,
    stop: async () => { throw new Error("not used"); },
    forget: async () => {},
    runs: async () => [],
  };
}

// ── Packet ───────────────────────────────────────────────────────────────────

describe("the magic packet", () => {
  it("is six 0xff bytes and the MAC address sixteen times", () => {
    const packet = magic_packet("aa-bb-cc-dd-ee-ff");

    expect(packet.length).toBe(102);
    expect(packet.subarray(0, 6)).toEqual(Buffer.alloc(6, 0xff));
    expect(packet.subarray(96).toString("hex")).toBe("aabbccddeeff");
  });

  it("reaches a listener on the address and port it is sent to", async () => {
    const listener = createSocket("udp4");
    await new Promise<void>((resolve) => listener.bind(0, "127.0.0.1", () => resolve()));
    const received = new Promise<Buffer>((resolve) => listener.once("message", resolve));

    await send_magic_packet({ ...tide, port: listener.address().port });

    expect(await received).toEqual(magic_packet(tide.mac));
    listener.close();
  });
});

// ── Pool ─────────────────────────────────────────────────────────────────────

describe("waking a host through the pool", () => {
  it("sends the packet and answers with the agent once it dials in", async () => {
    const sent: WakeSettings[] = [];
    const pool = new AgentPool("server", fake_agent("server"), async (settings) => {
      sent.push(settings);
      setTimeout(() => pool.add("tide", fake_agent("tide")), 20);
    });
    pool.set_wake(new Map([["tide", tide]]));

    const agent = await pool.awake("tide");

    expect(sent).toEqual([tide]);
    expect((await agent.run(plain, { timeout_in_seconds: 5 })).stdout).toBe("tide");
  });

  it("sends nothing to a host already connected, one it cannot wake, or the server's own", async () => {
    let sent = 0;
    const pool = new AgentPool("server", fake_agent("server"), async () => void sent++);
    pool.set_wake(new Map([["tide", tide]]));
    pool.add("tide", fake_agent("tide"));

    await pool.awake("tide");
    await pool.awake(null);
    const missing = await pool.awake("orbit");

    expect(sent).toBe(0);
    expect((await missing.run(plain, { timeout_in_seconds: 5 })).stderr).toMatch(/No agent named 'orbit'/);
  });

  it("says so when the agent does not dial in in time, or the packet cannot be sent", async () => {
    const quiet = new AgentPool("server", fake_agent("server"), async () => {});
    quiet.set_wake(new Map([["tide", tide]]));
    const failing = new AgentPool("server", fake_agent("server"), async () => {
      throw new Error("no route");
    });
    failing.set_wake(new Map([["tide", tide]]));

    await expect((await quiet.awake("tide")).start("run", plain)).rejects.toMatchObject({ unreachable: true, message: expect.stringMatching(/did not connect within 1 second/) });
    expect((await (await failing.awake("tide")).run(plain, { timeout_in_seconds: 5 })).stderr).toBe("Could not wake tide: no route");
    expect(quiet.wake_failed_epoch("tide")).not.toBeNull();
    expect(failing.wake_failed_epoch("tide")).not.toBeNull();
    await expect(failing.wake("tide")).rejects.toThrow("no route");
    failing.add("tide", fake_agent("tide"));
    expect(failing.wake_failed_epoch("tide")).toBeNull();
    expect(quiet.wake_failed_epoch("orbit")).toBeNull();
  });
});

describe("the Wake action", () => {
  function make_tide(send: () => Promise<void>) {
    const pool = new AgentPool("server", fake_agent("server"), send);
    pool.set_wake(new Map([["tide", tide]]));
    const store = new Store(":memory:");
    const host = new Host(host_settings({ id: "tide", wake_on_lan: tide.mac }), { store, agents: pool, now: () => 100 });
    return { pool, store, host };
  }

  it("sends the packet and answers at once, then is refused once the agent is connected", async () => {
    let sent = 0;
    const { pool, store, host } = make_tide(async () => void sent++);

    const outcome = await host.act("wake", "admin");
    pool.add("tide", fake_agent("tide"));

    expect(outcome).toMatchObject({ ok: true, job_id: null });
    expect(sent).toBe(1);
    expect(store.events("host:tide").map((event) => event.message)).toEqual(["admin sent a wake-on-LAN packet"]);
    expect(host.action_refusal("wake")).toBe("The host's agent is already connected");
  });

  it("says why the packet could not be sent, and is refused on a host with no wake_on_lan", async () => {
    const { host } = make_tide(async () => {
      throw new Error("no route");
    });
    const plain_host = new Host(host_settings({ id: "orbit" }), { store: new Store(":memory:"), agents: new AgentPool("server", fake_agent("server")), now: () => 100 });

    expect(await host.act("wake")).toMatchObject({ ok: false, message: "Could not wake tide: no route" });
    expect(await plain_host.act("wake")).toMatchObject({ ok: false, message: expect.stringContaining("wake_on_lan is unset") });
  });
});

describe("stopping a job that waits on its host to wake", () => {
  it("calls the run off, so it never starts, and fails the job as stopped", async () => {
    const operations: Operation[] = [];
    const pool = new AgentPool("server", fake_agent("server"), async () => {});
    pool.set_wake(new Map([["tide", { ...tide, timeout: 5 }]]));
    const store = new Store(":memory:");
    const job_id = store.create_job({ deployment_id: "tide-deploy", kind: "build", command: "{}", agent: "tide", run_id: "run-1", trigger: "admin", started_epoch: 100 });
    const { waking } = await start_run(pool, "tide", "run-1", plain);
    track_wake(store, job_id, "tide", waking!, () => 200);

    const outcome = await stop_job(store, pool, job_id, "admin", () => 150);
    await waking!.catch(() => {});
    pool.add("tide", fake_agent("tide", operations));

    expect(outcome).toEqual({ ok: true, message: `Stopped job #${job_id} before it started`, job_id });
    expect(store.job(job_id)).toMatchObject({ state: "stopped", error: "Stopped by admin", finished_epoch: 200 });
    expect(store.events("tide-deploy").map((event) => event.message)).toEqual([`admin stopped job #${job_id} (build) before its host woke`]);
    expect(pool.is_starting("run-1")).toBe(false);
    expect(operations).toEqual([]);
  });
});

describe("waking through another host's agent", () => {
  it("has that agent send the packet, and says so when it fails", async () => {
    const sent: Operation[] = [];
    const pool = new AgentPool("server", fake_agent("server"), async () => {
      throw new Error("the server sent it");
    });
    pool.add("hearth", fake_agent("hearth", sent));
    pool.set_wake(new Map([["tide", { ...tide, broadcast: "192.168.0.255", via: "hearth" }]]));
    setTimeout(() => pool.add("tide", fake_agent("tide")), 20);

    await pool.awake("tide");
    const failing = new AgentPool("server", fake_agent("server"));
    failing.add("hearth", fake_agent("hearth", [], 127));
    failing.set_wake(new Map([["tide", { ...tide, via: "hearth" }]]));

    expect(sent).toEqual([{ kind: "wake", mac: "aa:bb:cc:dd:ee:ff", broadcast: "192.168.0.255", port: 9 }]);
    expect(wake_operation(tide)).toEqual({ kind: "wake", mac: tide.mac, broadcast: tide.broadcast, port: tide.port });
    expect((await (await failing.awake("tide")).run(plain, { timeout_in_seconds: 5 })).stderr).toMatch(/^Could not wake tide: hearth could not send the packet/);
  });
});

// ── Keeping awake ────────────────────────────────────────────────────────────

describe("a job on a host that sleeps", () => {
  it("holds a sleep inhibitor for as long as the job runs, unless keep_awake is off", async () => {
    const tide_operations: Operation[] = [];
    const orbit_operations: Operation[] = [];
    const pool = new AgentPool("server", fake_agent("server"));
    pool.add("tide", fake_agent("tide", tide_operations));
    pool.add("orbit", fake_agent("orbit", orbit_operations));
    pool.set_wake(new Map([["tide", tide], ["orbit", tide]]), new Set(["tide"]));

    await start_run(pool, "tide", "run-1", plain);
    await start_run(pool, "orbit", "run-2", plain);

    expect(tide_operations).toEqual([kept_awake_job(plain)]);
    expect(job_inhibitor).toEqual(["sudo", "-n", "systemd-inhibit", "--what=sleep", "--mode=block", "--who=X-Nix", "--why=job", "cat"]);
    expect(orbit_operations).toEqual([plain]);
  });

  it("turns the screen back off only on a host the job woke, never on one already awake", async () => {
    const operations: Operation[] = [];
    const screen = { ...tide, screen_off: "screen-off" };
    const pool = new AgentPool("server", fake_agent("server"), async () => void setTimeout(() => pool.add("tide", fake_agent("tide", operations)), 20));
    pool.set_wake(new Map([["tide", screen]]));

    const { waking } = await start_run(pool, "tide", "run-1", plain);
    await waking;
    await start_run(pool, "tide", "run-2", plain);

    expect(operations).toEqual([kept_awake_job(plain, "screen-off"), kept_awake_job(plain)]);
    expect((operations[0] as { after_wake?: unknown }).after_wake).toEqual({ argv: ["/bin/sh", "-c", "screen-off"] });
    expect((operations[1] as { after_wake?: unknown }).after_wake).toBeUndefined();
  });

  it("runs the after-wake command first, and still runs the job when that command fails", async () => {
    const run = async (after: string) => {
      let output = "";
      const sink = { write: (chunk: Buffer | string) => void (output += chunk.toString()) };
      const context: Context = { out: sink, err: sink, signal: new AbortController().signal, own_groups: false, log: false, stdin: null, program: spawn_program };
      const job = { ...kept_awake_job({ kind: "programs", steps: [{ argv: ["/bin/sh", "-c", "echo job"] }] }, after), inhibitor: { argv: ["cat"] } };
      return { status: await perform(context, job), output };
    };

    const quiet = await run("echo dark");
    expect(quiet.status).toBe(0);
    expect(quiet.output.indexOf("dark")).toBeLessThan(quiet.output.indexOf("job"));
    const failed = await run("exit 2");
    expect(failed.status).toBe(0);
    expect(failed.output).toContain("failed with status 2; running the job anyway");
    expect(failed.output).toContain("job\n");
  });

  it("still runs the job, and keeps its exit status, when the inhibitor cannot be held", async () => {
    const run = async (command: string) => {
      let output = "";
      const sink = { write: (chunk: Buffer | string) => void (output += chunk.toString()) };
      const context: Context = { out: sink, err: sink, signal: new AbortController().signal, own_groups: false, log: false, stdin: null, program: spawn_program };
      const job = { ...kept_awake_job({ kind: "programs", steps: [{ argv: ["/bin/sh", "-c", `sleep 0.2; ${command}`] }] }), inhibitor: { argv: ["false"] } };
      return { status: await perform(context, job), output };
    };

    expect(await run("echo built")).toEqual({ output: expect.stringContaining("built\n"), status: 0 });
    expect((await run("exit 3")).status).toBe(3);
    expect((await run("echo built")).output).toContain("Could not keep the host awake");
  });

  it("names the sudoAllow option when this host's sudo rules leave out the inhibitor, and still runs the job", async () => {
    const folder = mkdtempSync(join(tmpdir(), "x-nix-sudo-groups-"));
    const file = join(folder, "sudo.json");
    writeFileSync(file, JSON.stringify({ off: ["sleepInhibitors"] }));
    const previous = process.env[sudo_groups_variable];
    process.env[sudo_groups_variable] = file;
    try {
      let output = "";
      const sink = { write: (chunk: Buffer | string) => void (output += chunk.toString()) };
      const context: Context = { out: sink, err: sink, signal: new AbortController().signal, own_groups: false, log: false, stdin: null, program: spawn_program };
      const job = { ...kept_awake_job({ kind: "programs", steps: [{ argv: ["/bin/sh", "-c", "echo built"] }] }), inhibitor: { argv: ["sudo", "-n", "systemd-inhibit", "--what=sleep", "cat"] } };

      expect(await perform(context, job)).toBe(0);
      expect(output).toContain("Could not keep the host awake");
      expect(output).toContain("set sudoAllow.sleepInhibitors = true");
      expect(output).toContain("built\n");
    } finally {
      if (previous === undefined) delete process.env[sudo_groups_variable];
      else process.env[sudo_groups_variable] = previous;
      rmSync(folder, { recursive: true, force: true });
    }
  });
});

describe("a timed operation", () => {
  it("stops at once when its run was stopped before it began", async () => {
    const controller = new AbortController();
    controller.abort();
    const sink = { write: () => {} };
    const context: Context = { out: sink, err: sink, signal: controller.signal, own_groups: false, log: false, stdin: null, program: spawn_program };
    const started = Date.now();

    await perform(context, { kind: "timed", seconds: 60, operation: { kind: "programs", steps: [{ argv: ["sleep", "5"] }] } });

    expect(Date.now() - started).toBeLessThan(3000);
  }, 10_000);
});

// ── Config ───────────────────────────────────────────────────────────────────

describe("wake-on-LAN settings", () => {
  const hosts = (wake: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    parse_config({ hosts: Object.entries(wake).map(([id, wake_on_lan]) => ({ id, wake_on_lan, ...extra })) });

  it("take a bare MAC address or an object, with defaults, and keep the host awake unless told not to", () => {
    const config = hosts({ tide: "aa:bb:cc:dd:ee:ff", orbit: { mac: "AA-BB-CC-DD-EE-01", broadcast: "192.168.1.255", port: 7, timeout: "5m" } });

    expect(config.wake_on_lan.get("tide")).toEqual({ mac: "aa:bb:cc:dd:ee:ff", broadcast: "255.255.255.255", port: 9, timeout: 180, via: null, screen_off: null });
    expect(config.wake_on_lan.get("orbit")).toEqual({ mac: "AA-BB-CC-DD-EE-01", broadcast: "192.168.1.255", port: 7, timeout: 300, via: null, screen_off: null });
    expect(hosts({ tide: { mac: "aa:bb:cc:dd:ee:ff", screen_off: "tide-screen-off" } }).wake_on_lan.get("tide")).toMatchObject({ screen_off: "tide-screen-off" });
    expect([...config.keep_awake].sort()).toEqual(["orbit", "tide"]);
    const quiet = hosts({ tide: { mac: "aa:bb:cc:dd:ee:ff", via: "hearth" } }, { keep_awake: false });
    expect(quiet.wake_on_lan.get("tide")).toMatchObject({ via: "hearth" });
    expect(quiet.keep_awake.size).toBe(0);
  });

  it("belong to each host, not a top-level map", () => {
    expect(() => parse_config({ wake_on_lan: { tide: "aa:bb:cc:dd:ee:ff" } })).toThrow(/belongs to each host/);
  });

  it("refuse a bad MAC address, port or shape", () => {
    expect(() => hosts({ tide: "aa:bb:cc" })).toThrow(ConfigError);
    expect(() => hosts({ tide: { mac: "aa:bb:cc:dd:ee:ff", port: 70000 } })).toThrow(ConfigError);
    expect(() => hosts({ tide: ["tide"] })).toThrow(ConfigError);
  });
});
