import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { key_fingerprint, parse_private_key, parse_public_key, sign_challenge, verify_challenge } from "@x-tech-laboratories/x-app/agent/keys";
import { encode_message } from "@x-tech-laboratories/x-app/agent/protocol";
import { admission_refused } from "@x-tech-laboratories/x-app/server/agents/hub";
import { LocalAgent } from "@x-tech-laboratories/x-app/server/agents/local";
import { register_agent_route } from "@x-tech-laboratories/x-app/server/agents/route";

import { start_agent, type RunningAgent } from "../src/agent/agent.ts";
import { operation_runner } from "../src/agent/tasks.ts";
import { AgentPool, type Agent } from "../src/server/agents/agent.ts";
import { agent_gone_epoch, agent_statuses, close_codes, create_hub, type Hub } from "../src/server/agents/hub.ts";
import { ConfigError, parse_config } from "../src/server/config.ts";
import { key_host_header, x_nix_app } from "../src/shared/agent_protocol.ts";
import type { Operation } from "../src/shared/operations.ts";

const agent_main = join(import.meta.dirname, "../src/agent/main.ts");

// A key pair made with ssh-keygen in the test's own folder, so no key is ever kept in the repository.
function make_key(directory: string, name: string, extra: string[] = ["-N", ""]): { private_file: string; public_line: string } {
  const private_file = join(directory, name);
  execFileSync("ssh-keygen", ["-q", "-t", "ed25519", ...extra, "-C", `x-nix-agent-${name}`, "-f", private_file], { stdio: "ignore" });
  return { private_file, public_line: readFileSync(`${private_file}.pub`, "utf8").trim() };
}

function sleep(milliseconds: number) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

// ── Keys ─────────────────────────────────────────────────────────────────────

describe("agent keys", () => {
  const folder = mkdtempSync(join(tmpdir(), "x-nix-keys-"));

  it("read a key ssh-keygen made and sign a challenge its public line verifies, for that host and nonce only", () => {
    const { private_file, public_line } = make_key(folder, "orbit");
    const signature = sign_challenge(parse_private_key(readFileSync(private_file, "utf8")), "x-nix", "orbit", "nonce-1");
    const public_key = parse_public_key(public_line);
    expect(verify_challenge(public_key, "x-nix", "orbit", "nonce-1", signature)).toBe(true);
    expect(verify_challenge(public_key, "x-nix", "orbit", "nonce-2", signature)).toBe(false);
    expect(verify_challenge(public_key, "x-nix", "tide", "nonce-1", signature)).toBe(false);
    expect(verify_challenge(parse_public_key(make_key(folder, "other").public_line), "x-nix", "orbit", "nonce-1", signature)).toBe(false);
  });

  it("give the fingerprint ssh-keygen prints", () => {
    const { private_file, public_line } = make_key(folder, "fingerprint");
    expect(key_fingerprint(public_line)).toBe(execFileSync("ssh-keygen", ["-l", "-f", `${private_file}.pub`], { encoding: "utf8" }).split(" ")[1]);
  });

  it("refuse an encrypted private key and a public line that is not ed25519", () => {
    const { private_file, public_line } = make_key(folder, "encrypted", ["-N", "a test passphrase"]);
    expect(() => parse_private_key(readFileSync(private_file, "utf8"))).toThrow(/encrypted with a passphrase/);
    expect(() => parse_public_key(`ssh-rsa ${public_line.split(" ")[1]}`)).toThrow(/must be an ssh-ed25519 key/);
  });

  it("are declared in the config by host, and checked there", () => {
    const { public_line } = make_key(folder, "config");
    expect(parse_config({ hosts: [{ id: "orbit", agent_key: public_line }] }).agents.get("orbit")).toBe(public_line);
    expect(() => parse_config({ hosts: [{ id: "orbit", agent_key: "ssh-ed25519 not*base64" }] })).toThrow(ConfigError);
    expect(() => parse_config({ agents: { orbit: public_line } })).toThrow(/belongs to each host/);
  });
});

// ── Hub ──────────────────────────────────────────────────────────────────────

describe("agent hub", () => {
  let app: FastifyInstance;
  let hub: Hub;
  let pool: AgentPool;
  let url: string;
  let folder: string;
  let state_directory: string;
  let key: { private_file: string; public_line: string };
  let agent: RunningAgent | null;
  let processes: ChildProcess[];
  let agent_log: string[];
  let log_waiters: (() => void)[];

  const connected = (host = "orbit") => new Promise<void>((resolve) => {
    if (hub.is_connected(host)) resolve();
    hub.on("connect", (status) => status.host === host && resolve());
  });

  // Resolves once the agent logs that the hub hung up on it for holding the wrong key.
  const refused = () => new Promise<void>((resolve) => {
    const check = () => agent_log.some((line) => line.includes(`(${close_codes.bad_key}:`)) ? resolve() : log_waiters.push(check);
    check();
  });

  function start_test_agent(private_file = key.private_file, host = "orbit"): RunningAgent {
    const log = (line: string) => {
      agent_log.push(line);
      for (const waiter of log_waiters.splice(0)) waiter();
    };
    agent = start_agent({
      url, key_file: private_file, state_directory, host, agent_version: "test",
      backoff_initial_in_milliseconds: 50, backoff_longest_in_milliseconds: 200, log,
    });
    return agent;
  }

  beforeEach(async () => {
    folder = mkdtempSync(join(tmpdir(), "x-nix-hub-"));
    state_directory = join(folder, "agent");
    key = make_key(folder, "orbit");
    agent = null;
    processes = [];
    agent_log = [];
    log_waiters = [];
    const local = new LocalAgent(join(folder, "local"), { runner: operation_runner });
    pool = new AgentPool("hearth", local);
    hub = create_hub(pool, local);
    hub.set_agent_keys(new Map([["orbit", key.public_line]]));
    app = fastify();
    await register_agent_route(app, hub);
    await app.listen({ host: "127.0.0.1", port: 0 });
    const address = app.server.address();
    url = `ws://127.0.0.1:${typeof address === "object" && address !== null ? address.port : 0}/api/agent`;
  });

  afterEach(async () => {
    await agent?.stop();
    for (const child of processes) child.kill("SIGKILL");
    await app.close();
  });

  it("joins a connected agent to the pool, which runs commands and long runs through it", async () => {
    expect((await pool.get("orbit").run(shell("echo hi"), { timeout_in_seconds: 5 })).exit_code).toBe(-1);
    start_test_agent();
    await connected();

    const remote: Agent = pool.get("orbit");
    expect((await remote.run({ kind: "programs", steps: [{ argv: ["echo", "signed in"] }] }, { timeout_in_seconds: 5 })).stdout).toBe("signed in");
    await remote.start("orbit-test-1", shell("echo started; exit 3"));
    let poll = await remote.poll("orbit-test-1", 0);
    while (poll.alive) {
      await sleep(25);
      poll = await remote.poll("orbit-test-1", 0);
    }
    expect([poll.exit_code, poll.new_output]).toEqual([3, "$ /bin/sh -c 'echo started; exit 3'\nstarted\n"]);
    expect(agent_statuses(hub)).toEqual([{ host: "orbit", status: expect.objectContaining({ host: "orbit", agent_version: "test" }) }]);
  });

  it("answers a poll of an unknown run as the agent's failure, not the host being out of reach", async () => {
    start_test_agent();
    await connected();
    await expect(pool.get("orbit").poll("nope", 0)).rejects.toMatchObject({ unreachable: false });
  });

  it("leaves the pool when the agent hangs up, and keeps a long run going for it to report on its return", async () => {
    // The run waits for this file, so it is still going when the agent returns however slowly either starts.
    const gate = join(folder, "go");
    const started = Math.floor(Date.now() / 1000);
    expect(agent_gone_epoch(hub, "orbit")).toBeLessThanOrEqual(started);
    start_test_agent();
    await connected();
    expect(agent_gone_epoch(hub, "orbit")).toBeNull();
    await pool.get("orbit").start("orbit-gated", shell(`until [ -e ${gate} ]; do sleep 0.05; done; echo done`));
    const gone = new Promise((resolve) => hub.once("disconnect", resolve));
    await agent!.stop();
    await gone;
    expect(agent_gone_epoch(hub, "orbit")).toBeGreaterThanOrEqual(started);
    await expect(pool.get("orbit").poll("orbit-gated", 0)).rejects.toMatchObject({ unreachable: true });

    start_test_agent();
    await connected();
    expect((await pool.get("orbit").poll("orbit-gated", 0)).alive).toBe(true);
    writeFileSync(gate, "");
    let poll = await pool.get("orbit").poll("orbit-gated", 0);
    while (poll.alive) {
      await sleep(25);
      poll = await pool.get("orbit").poll("orbit-gated", 0);
    }
    expect([poll.exit_code, poll.new_output]).toEqual([0, expect.stringMatching(/\ndone\n$/)]);
  });

  it("starts the agent process from its environment", async () => {
    const child = spawn(process.execPath, [agent_main], {
      env: { ...process.env, X_NIX_AGENT_URL: url, X_NIX_AGENT_KEY_FILE: key.private_file, X_NIX_AGENT_HOST: "orbit", X_NIX_AGENT_STATE_DIR: state_directory },
      stdio: "ignore",
    });
    processes.push(child);
    await connected();
    expect(hub.is_connected("orbit")).toBe(true);
  });

  it("refuses an agent holding another key, or a host with none declared, or the server's own", async () => {
    let connections = 0;
    hub.on("connect", () => connections++);
    start_test_agent(make_key(folder, "other").private_file);
    await refused();
    expect(connections).toBe(0);

    expect(hub.admit({ [key_host_header]: "tide" })).toEqual({ error: admission_refused, reason: expect.stringContaining("no declared agent key") });
    expect(hub.admit({ [key_host_header]: "hearth" })).toEqual({ error: admission_refused, reason: expect.stringContaining("server's own host") });
    expect(hub.admit({})).toEqual({ error: admission_refused, reason: expect.stringContaining(key_host_header) });
  });

  it("closes a socket whose hello carries a wrong signature, or none, or another protocol", async () => {
    for (const [hello, code] of [[{ signature: "AAAA" }, close_codes.bad_key], [{}, close_codes.bad_key], [{ protocol: 99 }, close_codes.protocol]] as const) {
      const socket = new WebSocket(url, { headers: { [key_host_header]: "orbit" } } as unknown as string[]);
      const challenge = JSON.parse(String((await new Promise<MessageEvent>((resolve) => socket.addEventListener("message", resolve, { once: true }))).data));
      expect(challenge).toMatchObject({ type: "challenge", nonce: expect.any(String) });
      const ended = new Promise<CloseEvent>((resolve) => socket.addEventListener("close", resolve, { once: true }));
      socket.send(encode_message({ type: "hello", protocol: x_nix_app.protocol_version, host: "orbit", agent_version: "test", runs: [], ...hello }, x_nix_app));
      expect((await ended).code).toBe(code);
    }
    expect(hub.is_connected("orbit")).toBe(false);
  });

  it("hangs up on an agent whose host's key changed", async () => {
    start_test_agent();
    await connected();
    const gone = new Promise((resolve) => hub.once("disconnect", resolve));
    hub.set_agent_keys(new Map([["orbit", make_key(folder, "replacement").public_line]]));
    await gone;
    await refused();
    expect(hub.is_connected("orbit")).toBe(false);
  });
});

describe("server without a built-in agent", () => {
  let app: FastifyInstance;
  let agent: RunningAgent | null = null;

  afterEach(async () => {
    await agent?.stop();
    agent = null;
    await app.close();
  });

  it("reaches its own host through that host's agent once it dials in, and loses it when it goes", async () => {
    const folder = mkdtempSync(join(tmpdir(), "x-nix-own-"));
    const key = make_key(folder, "hearth");
    const pool = new AgentPool("hearth", null);
    const hub = create_hub(pool, null);
    hub.set_agent_keys(new Map([["hearth", key.public_line]]));
    app = fastify();
    await register_agent_route(app, hub);
    await app.listen({ host: "127.0.0.1", port: 0 });
    const address = app.server.address();
    const url = `ws://127.0.0.1:${typeof address === "object" && address !== null ? address.port : 0}/api/agent`;

    expect(pool.has_own_agent).toBe(false);
    expect((await pool.get(null).run(shell("echo hi"), { timeout_in_seconds: 5 })).stderr).toBe("No agent named 'hearth' is connected");

    const joined = new Promise<void>((resolve) => hub.on("connect", (status) => status.host === "hearth" && resolve()));
    agent = start_agent({
      url, key_file: key.private_file, state_directory: join(folder, "agent"), host: "hearth", agent_version: "test",
      backoff_initial_in_milliseconds: 50, backoff_longest_in_milliseconds: 200, log: () => {},
    });
    await joined;
    expect((await pool.get(null).run({ kind: "programs", steps: [{ argv: ["echo", "own host"] }] }, { timeout_in_seconds: 5 })).stdout).toBe("own host");

    const gone = new Promise((resolve) => hub.once("disconnect", resolve));
    await agent.stop();
    agent = null;
    await gone;
    expect((await pool.get(null).run(shell("echo hi"), { timeout_in_seconds: 5 })).exit_code).toBe(-1);
  });
});

// A command line for a test, run by sh as a person's own command would be.
function shell(command: string): Operation {
  return { kind: "programs", steps: [{ argv: ["/bin/sh", "-c", command] }] };
}
