// The agent's two process entries: main.ts, which starts the agent from its environment, and runner.ts, which carries
// out one long run from its folder. Each is loaded in this process with process.exit stubbed, so its start-up is
// measured, and run once as its own process to see the real exit.

import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { generate_agent_key } from "@x-tech-laboratories/x-app-agent/keys";

import { policy_file_variable } from "../src/agent/policy.ts";
import { plan_file, run_unit_file_variable, type RunPlan } from "../src/agent/tasks.ts";
import { switch_folders_variable, type Operation } from "../src/shared/operations.ts";

const agent_main = join(import.meta.dirname, "../src/agent/main.ts");
const runner = join(import.meta.dirname, "../src/agent/runner.ts");

// Runs a program to its end, answering with its exit code and what it printed on stderr.
function run_to_end(file: string, args: string[], environment: Record<string, string>): Promise<{ exit_code: number | null; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [file, ...args], { env: { ...process.env, ...environment }, stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (chunk) => (stderr += String(chunk)));
    child.on("close", (exit_code) => resolve({ exit_code, stderr }));
  });
}

class Exited extends Error {
  readonly code: number | undefined;
  constructor(code: number | undefined) {
    super(`exited with ${String(code)}`);
    this.code = code;
  }
}

let folder = "";
let errors: string[] = [];

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "x-nix-agent-main-"));
  errors = [];
  vi.resetModules();
  vi.spyOn(process, "exit").mockImplementation((code) => {
    throw new Exited(typeof code === "number" ? code : undefined);
  });
  vi.spyOn(console, "error").mockImplementation((message: unknown) => void errors.push(String(message)));
  // Nothing the entries do reaches the machine's own state or Nix's caches.
  vi.stubEnv(switch_folders_variable, join(folder, "switches"));
  vi.stubEnv("NIX_CACHE_HOME", join(folder, "nix-cache"));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function write(name: string, text: string): string {
  const file = join(folder, name);
  writeFileSync(file, text);
  return file;
}

// ── main.ts ──────────────────────────────────────────────────────────────────

describe("the agent's start", () => {
  // Loads main.ts with this environment over an empty one, answering the code it exited with.
  async function start(environment: Record<string, string>): Promise<number | undefined> {
    for (const name of ["X_NIX_AGENT_URL", "X_NIX_AGENT_KEY_FILE", "X_NIX_AGENT_PULL_FILE", run_unit_file_variable, "X_NIX_AGENT_SERVER_KEYS_FILE"]) vi.stubEnv(name, "");
    vi.stubEnv("X_NIX_AGENT_HOST", "orbit");
    vi.stubEnv("X_NIX_AGENT_STATE_DIR", join(folder, "state"));
    for (const [name, value] of Object.entries(environment)) vi.stubEnv(name, value);
    try {
      await import("../src/agent/main.ts");
    } catch (error) {
      if (error instanceof Exited) return error.code;
      throw error;
    }
    return undefined;
  }

  const dialling = () => ({ X_NIX_AGENT_URL: "ws://127.0.0.1:9/api/agent", X_NIX_AGENT_KEY_FILE: write("key", generate_agent_key("orbit").private_text) });

  it("exits 2 naming the server's URL or the key file when either is not set", async () => {
    expect(await start({})).toBe(2);
    expect(errors).toEqual(["X_NIX_AGENT_URL must be set."]);

    errors = [];
    vi.resetModules();
    expect(await start({ X_NIX_AGENT_URL: "ws://127.0.0.1:9/api/agent" })).toBe(2);
    expect(errors).toEqual(["X_NIX_AGENT_KEY_FILE must be set."]);
  });

  it("exits 2 with the config error for a run unit file it cannot read or that is not an object", async () => {
    const missing = join(folder, "missing-unit.json");

    expect(await start({ [run_unit_file_variable]: missing })).toBe(2);
    expect(errors).toEqual([expect.stringMatching(`^Could not read the run unit settings at ${missing}: ENOENT`)]);

    errors = [];
    vi.resetModules();
    expect(await start({ [run_unit_file_variable]: write("unit.json", "[]") })).toBe(2);
    expect(errors).toEqual(["The run unit settings must be an object."]);
  });

  it("exits 2 with the config error for a pull file it cannot read or whose settings are wrong", async () => {
    expect(await start({ ...dialling(), X_NIX_AGENT_PULL_FILE: write("pull.json", "{ not json") })).toBe(2);
    expect(errors).toEqual([expect.stringMatching(/^Could not read the pull settings at .*pull\.json: /)]);

    errors = [];
    vi.resetModules();
    expect(await start({ ...dialling(), X_NIX_AGENT_PULL_FILE: write("pull-list.json", "[]") })).toBe(2);
    expect(errors).toHaveLength(1);
  });

  it("exits 2 for a server keys file holding a line that is no key", async () => {
    expect(await start({ ...dialling(), X_NIX_AGENT_SERVER_KEYS_FILE: write("keys.json", JSON.stringify(["ssh-rsa AAAA"])) })).toBe(2);
    expect(errors).toEqual([expect.stringContaining("Server key 1 must be an ssh-ed25519 key")]);
  });

  it("exits 2 with the message as its own process", async () => {
    const ended = await run_to_end(agent_main, [], { X_NIX_AGENT_URL: "", X_NIX_AGENT_STATE_DIR: join(folder, "state") });

    expect(ended).toEqual({ exit_code: 2, stderr: "X_NIX_AGENT_URL must be set.\n" });
  });
});

// ── runner.ts ────────────────────────────────────────────────────────────────

describe("the runner", () => {
  let argv: string[] = [];

  beforeEach(() => {
    argv = process.argv;
  });

  afterEach(() => {
    process.argv = argv;
  });

  // Carries out the operation in a run folder of its own, answering the code it exited with, what it wrote and its exit file.
  async function carry_out(operation: Operation): Promise<{ code: number | undefined; out: string; exit: string }> {
    const run = mkdtempSync(join(folder, "run-"));
    const plan: RunPlan = { operation, stdin: false };
    writeFileSync(join(run, plan_file), JSON.stringify(plan));
    process.argv = [argv[0] ?? "node", runner, run];
    let code: number | undefined;
    try {
      await import("../src/agent/runner.ts");
    } catch (error) {
      if (!(error instanceof Exited)) throw error;
      code = error.code;
    }
    return { code, out: readFileSync(join(run, "out"), "utf8"), exit: readFileSync(join(run, "exit"), "utf8") };
  }

  it("writes what the operation prints into the run's out, and its exit status into exit", async () => {
    const ended = await carry_out({ kind: "programs", steps: [{ argv: ["/bin/sh", "-c", "echo hello; echo trouble >&2"] }] });

    expect(ended.code).toBe(0);
    expect(ended.exit).toBe("0\n");
    expect(ended.out).toContain("hello\n");
    expect(ended.out).toContain("trouble\n");
  });

  it("exits with the status of a program that fails", async () => {
    const ended = await carry_out({ kind: "programs", steps: [{ argv: ["/bin/sh", "-c", "exit 3"] }] });

    expect([ended.code, ended.exit]).toEqual([3, "3\n"]);
  });

  it("fails the run, saying why, when the host's policy cannot be read", async () => {
    vi.stubEnv(policy_file_variable, join(folder, "missing-policy.json"));

    const ended = await carry_out({ kind: "programs", steps: [{ argv: ["true"] }] });

    expect([ended.code, ended.exit]).toEqual([1, "1\n"]);
    expect(ended.out).toContain(`Could not read this host's X-Nix agent policy from ${join(folder, "missing-policy.json")}`);
  });

  it("exits 2 without a run folder", async () => {
    const ended = await run_to_end(runner, [], {});

    expect(ended).toEqual({ exit_code: 2, stderr: "Give the run's folder as the only argument\n" });
  });
});
