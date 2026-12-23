import { execFile, execFileSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";

import { generate_agent_key, parse_private_key, parse_public_key } from "@x-tech-laboratories/x-app-agent/keys";

import { host_key_check, pinned_ssh_options } from "../src/agent/operations/provision.ts";
import { run_operation } from "../src/agent/run.ts";
import { AgentPool } from "../src/server/agents/agent.ts";
import type { ProvisioningView } from "../src/server/app.ts";
import { build_app, hash_password } from "./helpers/nix_app.ts";
import { ConfigError, parse_config, provisioning_settings } from "../src/server/config.ts";
import {
  hardware_mark, install_operation, media_operation, media_expression, media_mark, parse_hardware_config, parse_install_record,
  parse_install_request, source_refusal, type InstallRequest,
} from "../src/server/nixos/provision.ts";
import { Poller } from "../src/server/poller.ts";
import { Provisioner } from "../src/server/provisioning.ts";
import { Store } from "../src/server/store.ts";
import { marker_token_of, with_marker_token, type InstallOperation } from "../src/shared/operations.ts";
import { announcement, clock, FakeAgent, mark_line } from "./fake_agent.ts";
import { defined } from "./helpers/defined.ts";

const folder = mkdtempSync(join(tmpdir(), "x-nix-provisioning-"));
const run_file = promisify(execFile);

const request: InstallRequest = {
  host: "freya", address: "192.0.2.10", user: "root", port: 22, flake: "github:owner/fleet", configuration: "freya",
  agent: null, stop_after_partitioning: false, generate_hardware_config: true, host_key: null, trust_unknown_host: true,
};

const host_key = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExampleHostKeyForXNixTestsOnly000000000000";

function settings(values: Record<string, unknown> = {}) {
  return provisioning_settings({ ssh_key: "/var/lib/x-nix/install_key", agent_url: "wss://nix.example/api/agent", ...values });
}

// ── Keys ─────────────────────────────────────────────────────────────────────

describe("a generated agent key", () => {
  it("is one ssh-keygen reads, whose public half matches the line given", () => {
    const key = generate_agent_key("x-nix-agent-freya");
    const file = join(folder, "generated");
    writeFileSync(file, key.private_text, { mode: 0o600 });

    const derived = execFileSync("ssh-keygen", ["-y", "-f", file], { encoding: "utf8" }).trim();

    expect(derived.split(" ")[1]).toBe(key.public_line.split(" ")[1]);
    expect(key.public_line.endsWith(" x-nix-agent-freya")).toBe(true);
    expect(() => parse_private_key(key.private_text)).not.toThrow();
    expect(() => parse_public_key(key.public_line)).not.toThrow();
  });
});

// ── Settings ─────────────────────────────────────────────────────────────────

describe("provisioning settings", () => {
  it("default to the server running nixos-anywhere and the key in /etc/x-nix-agent", () => {
    const parsed = parse_config({}).provisioning;
    expect(parsed.ssh_key).toBeNull();
    expect(parsed.install_agent).toBeNull();
    expect(parsed.nixos_anywhere_bin).toBe("nixos-anywhere");
    expect(parsed.agent_key_path).toBe("/etc/x-nix-agent/key");
    expect(parsed.job_poll).toBe(30);
    expect(parsed.allowed_flakes).toEqual([]);
    expect(provisioning_settings({ allowed_flakes: ["github:example-org/"] }).allowed_flakes).toEqual(["github:example-org/"]);
    expect(() => provisioning_settings({ allowed_flakes: "github:example-org/" })).toThrow(ConfigError);
  });

  it("refuse a key path that is not absolute and plain", () => {
    expect(() => provisioning_settings({ agent_key_path: "key" })).toThrow(ConfigError);
    expect(() => provisioning_settings({ agent_key_path: "/etc/../key" })).toThrow(ConfigError);
    expect(() => provisioning_settings([])).toThrow(ConfigError);
  });
});

describe("an install request", () => {
  it("fills in the SSH user and port, and checks each value", () => {
    const parsed = parse_install_request({ host: "freya", address: "freya.lan", flake: "/srv/fleet", configuration: "freya", trust_unknown_host: true });
    expect(parsed).toMatchObject({ user: "root", port: 22, agent: null, generate_hardware_config: true, stop_after_partitioning: false, trust_unknown_host: true });
    expect(parse_install_request({ ...request, host: "bad name" })).toContain("Name the new host");
    expect(parse_install_request({ ...request, address: "a;b" })).toContain("SSH address");
    expect(parse_install_request({ ...request, port: 70000 })).toContain("port");
    expect(parse_install_request({ ...request, flake: "two\nlines" })).toContain("flake");
  });

  it("takes the target's host key as ssh-keyscan prints it, and refuses anything else", () => {
    expect(parse_install_request({ ...request, host_key: `192.0.2.10 ${host_key}` })).toMatchObject({ host_key });
    expect(parse_install_request({ ...request, host_key: `${host_key} root@freya` })).toMatchObject({ host_key });
    expect(parse_install_request({ ...request, host_key: "" })).toMatchObject({ host_key: null, trust_unknown_host: true });
    expect(parse_install_request({ ...request, host_key, trust_unknown_host: true })).toMatchObject({ host_key, trust_unknown_host: false });
    expect(parse_install_request({ ...request, host_key: "ssh-ed25519 not;base64" })).toContain("host key");
    expect(parse_install_request({ ...request, host_key: "just words" })).toContain("host key");
  });

  it("is refused with no host key unless it trusts whatever key answers", () => {
    for (const trust_unknown_host of [undefined, false]) {
      const refusal = parse_install_request({ ...request, host_key: "", trust_unknown_host });
      expect(refusal).toContain("ssh-keyscan -t ed25519 192.0.2.10");
      expect(refusal).toContain("Trust whatever host key answers");
    }
    expect(parse_install_request({ ...request, trust_unknown_host: "yes" })).toContain("true or false");
  });
});

// ── Install script ───────────────────────────────────────────────────────────

// A stand-in nixos-anywhere that records its arguments and what it would copy, and writes the hardware configuration.
function fake_nixos_anywhere(directory: string, exit_code = 0): string {
  const bin = join(directory, "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "nixos-anywhere"), `#!/bin/sh
printf '%s\\n' "$@" > "${directory}/arguments"
extra=""
hardware=""
while [ $# -gt 0 ]; do
  case "$1" in
    --extra-files) extra="$2"; shift ;;
    --generate-hardware-config) hardware="$3"; shift 2 ;;
  esac
  shift
done
if [ -n "$extra" ]; then cp -a "$extra" "${directory}/copied"; fi
if [ -n "$hardware" ]; then printf '{ ... }: { boot.initrd.availableKernelModules = [ "nvme" ]; }\\n' > "$hardware"; fi
echo "installing"
exit ${exit_code}
`);
  chmodSync(join(bin, "nixos-anywhere"), 0o755);
  return bin;
}

// Performs the install here, as the agent would, with nixos-anywhere from the folder of stand-ins.
async function run_install(operation: InstallOperation, stdin: string, bin: string) {
  const tool = operation.tool.includes("/") ? operation.tool : join(bin, operation.tool);
  const ran = await run_operation({ ...operation, tool: existsSync(tool) ? tool : operation.tool }, { timeout_in_seconds: 30, stdin });
  return { status: ran.exit_code, stdout: ran.stdout };
}

describe("the install script", () => {
  it("places the key from stdin with the new system's modes, and prints the record and hardware configuration", async () => {
    const directory = mkdtempSync(join(folder, "install-"));
    const ssh_key = join(directory, "ssh_key");
    writeFileSync(ssh_key, "not a real key", { mode: 0o600 });
    const key = generate_agent_key("x-nix-agent-freya");
    const operation = install_operation(settings({ ssh_key, nixos_anywhere_args: ["--build-on", "remote"] }), request, key.public_line);
    const command = JSON.stringify(operation);

    const ran = await run_install(operation, key.private_text, fake_nixos_anywhere(directory));

    expect(ran.status).toBe(0);
    expect(command).not.toContain(key.private_text.split("\n")[1]);
    const arguments_given = readFileSync(join(directory, "arguments"), "utf8").split("\n");
    expect(arguments_given.slice(0, 8)).toEqual(["--flake", "github:owner/fleet#freya", "--target-host", "root@192.0.2.10", "--ssh-port", "22", "-i", ssh_key]);
    expect(arguments_given).toContain("nixos-generate-config");
    expect(arguments_given.slice(-3, -1)).toEqual(["--build-on", "remote"]);
    expect(arguments_given).not.toContain("--phases");
    const copied = join(directory, "copied");
    expect(statSync(copied).mode & 0o777).toBe(0o755);
    expect(statSync(join(copied, "etc")).mode & 0o777).toBe(0o755);
    expect(statSync(join(copied, "etc/x-nix-agent")).mode & 0o777).toBe(0o700);
    expect(statSync(join(copied, "etc/x-nix-agent/key")).mode & 0o777).toBe(0o600);
    expect(readFileSync(join(copied, "etc/x-nix-agent/key"), "utf8") === key.private_text).toBe(true);
    expect(ran.stdout).toContain("Installing github:owner/fleet#freya on root@192.0.2.10, trusting whatever SSH host key answers");
    expect(ran.stdout).not.toContain(key.private_text.split("\n")[1]);
    expect(parse_install_record(command)).toMatchObject({ host: "freya", public_line: key.public_line, agent_key_path: "/etc/x-nix-agent/key", trust_unknown_host: true });
    expect(operation.trust_unknown_host).toBe(true);
    expect(parse_hardware_config(ran.stdout, null)).toContain('availableKernelModules = [ "nvme" ]');
  });

  it("stops after partitioning with no key, and passes on nixos-anywhere's failure", async () => {
    const directory = mkdtempSync(join(folder, "partition-"));
    const ssh_key = join(directory, "ssh_key");
    writeFileSync(ssh_key, "not a real key", { mode: 0o600 });
    const operation = install_operation(settings({ ssh_key }), { ...request, stop_after_partitioning: true, generate_hardware_config: false }, null);

    const ran = await run_install(operation, "", fake_nixos_anywhere(directory, 3));

    expect(ran.status).toBe(3);
    const arguments_given = readFileSync(join(directory, "arguments"), "utf8");
    expect(arguments_given).toContain("--phases\nkexec,disko");
    expect(arguments_given).not.toContain("--extra-files");
    expect(arguments_given).not.toContain("--generate-hardware-config");
  });

  it("first has the target prove it holds the host key given, and sends nothing when it does not", async () => {
    const directory = mkdtempSync(join(folder, "host-key-"));
    const ssh_key = join(directory, "ssh_key");
    writeFileSync(ssh_key, "not a real key", { mode: 0o600 });
    const bin = fake_nixos_anywhere(directory);
    writeFileSync(join(bin, "ssh"), `#!/bin/sh\nprintf '%s\\n' "$@" > "${directory}/ssh-arguments"\necho "Host key verification failed." >&2\nexit 255\n`);
    chmodSync(join(bin, "ssh"), 0o755);
    const operation = install_operation(settings({ ssh_key }), { ...request, host_key }, generate_agent_key("x-nix-agent-freya").public_line);
    const path = process.env.PATH;
    process.env.PATH = `${bin}:${path}`;
    try {
      const ran = await run_install(operation, "key", bin);

      expect(ran.status).toBe(255);
      expect(ran.stdout).toContain("did not prove it holds the host key");
      expect(existsSync(join(directory, "arguments"))).toBe(false);
      expect(readFileSync(join(directory, "ssh-arguments"), "utf8")).toContain("StrictHostKeyChecking=yes");
    } finally {
      process.env.PATH = path;
    }
    expect(host_key_check(operation, "/tmp/known_hosts").slice(-4)).toEqual(["-p", "22", "root@192.0.2.10", "true"]);
  });

  it("puts a strict check against the pinned host key ahead of nixos-anywhere's own options on every ssh it runs", async () => {
    const directory = mkdtempSync(join(folder, "pinned-"));
    const ssh_key = join(directory, "ssh_key");
    writeFileSync(ssh_key, "not a real key", { mode: 0o600 });
    const bin = join(directory, "bin");
    mkdirSync(bin);
    // A stand-in ssh that records each call and answers as a target holding the pinned key would.
    writeFileSync(join(bin, "ssh"), `#!/bin/sh\nprintf '%s ' "$@" >> "${directory}/ssh-calls"\necho >> "${directory}/ssh-calls"\nexit 0\n`);
    chmodSync(join(bin, "ssh"), 0o755);
    // A stand-in nixos-anywhere that logs in as the real one does, with host key checks turned off, and copies the extra files.
    writeFileSync(join(bin, "nixos-anywhere"), `#!/bin/sh
while [ $# -gt 0 ]; do
  case "$1" in --extra-files) extra="$2"; shift ;; esac
  shift
done
ssh -o UserKnownHostsFile=/dev/null -o StrictHostKeyChecking=no root@192.0.2.10 true
if [ -n "$extra" ]; then cp -a "$extra" "${directory}/copied"; fi
`);
    chmodSync(join(bin, "nixos-anywhere"), 0o755);
    const key = generate_agent_key("x-nix-agent-freya");
    const operation = install_operation(settings({ ssh_key }), { ...request, host_key, trust_unknown_host: false }, key.public_line);
    const command = JSON.stringify(operation);
    const path = process.env.PATH;
    process.env.PATH = `${bin}:${path}`;
    try {
      const ran = await run_install(operation, key.private_text, bin);

      expect(ran.status).toBe(0);
      expect(ran.stdout.split("\n")[0]).toBe("Installing github:owner/fleet#freya on root@192.0.2.10, with its SSH host key pinned");
      const [probe, installing] = readFileSync(join(directory, "ssh-calls"), "utf8").trim().split("\n");
      expect(probe).toContain("StrictHostKeyChecking=yes");
      const known_hosts = defined(installing?.split(" ")[3]).replace(/^UserKnownHostsFile=/, "");
      expect(installing?.startsWith(`${pinned_ssh_options(known_hosts).join(" ")} -o UserKnownHostsFile=/dev/null -o StrictHostKeyChecking=no root@192.0.2.10 true`)).toBe(true);
      expect(readFileSync(join(directory, "copied/etc/x-nix-agent/key"), "utf8") === key.private_text).toBe(true);
      expect(operation.trust_unknown_host).toBe(false);
      expect(parse_install_record(command)).toMatchObject({ host_key, trust_unknown_host: false });
      for (const text of [command, ran.stdout, readFileSync(join(directory, "ssh-calls"), "utf8")]) expect(text).not.toContain(key.private_text.split("\n")[1]);
    } finally {
      process.env.PATH = path;
    }
  });

  it("sends nothing when the operation has neither a host key nor trusts whatever answers", async () => {
    const directory = mkdtempSync(join(folder, "unkeyed-"));
    const ssh_key = join(directory, "ssh_key");
    writeFileSync(ssh_key, "not a real key", { mode: 0o600 });
    const operation = { ...install_operation(settings({ ssh_key }), request, generate_agent_key("x-nix-agent-freya").public_line), trust_unknown_host: undefined };

    const ran = await run_install(operation, "key", fake_nixos_anywhere(directory));

    expect(ran.status).toBe(2);
    expect(ran.stdout).toContain("No SSH host key was given for 192.0.2.10, so nothing was sent to it");
    expect(existsSync(join(directory, "arguments"))).toBe(false);
  });

  it("says plainly when nixos-anywhere is missing or the SSH key unreadable", async () => {
    const missing = await run_install(install_operation(settings({ nixos_anywhere_bin: "x-nix-no-such-tool" }), request, null), "", folder);
    expect(missing.status).toBe(127);
    expect(missing.stdout).toContain("x-nix-no-such-tool is not on this host's PATH");

    const unreadable = await run_install(install_operation(settings({ ssh_key: join(folder, "absent") }), request, null), "", fake_nixos_anywhere(mkdtempSync(join(folder, "key-"))));
    expect(unreadable.status).toBe(2);
    expect(unreadable.stdout).toContain("Cannot read the SSH key");

    const directory = mkdtempSync(join(folder, "traversal-"));
    const ssh_key = join(directory, "ssh_key");
    writeFileSync(ssh_key, "not a real key", { mode: 0o600 });
    const bad_key_path = { ...install_operation(settings({ ssh_key }), request, "ssh-ed25519 AAAA"), agent_key_path: "/etc/../../tmp/escaped" };
    const refused = await run_install(bad_key_path, "secret-key", fake_nixos_anywhere(directory));
    expect(refused.status).toBe(2);
    expect(refused.stdout).toContain("agent key path");
  });
});

// ── Media ────────────────────────────────────────────────────────────────────

describe("the media build", () => {
  it("is an expression Nix parses for each format, rooted in the media folder", async () => {
    // Nix parses the formats side by side, so a busy machine slows the test by one run of Nix rather than three.
    const parses = (["iso", "netboot", "kexec"] as const).map((format) =>
      run_file("nix-instantiate", ["--parse", "--expr", media_expression('/srv/fle"et${x}', "freya", format)]).then(() => format));
    expect(await Promise.all(parses)).toEqual(["iso", "netboot", "kexec"]);
    const operation = media_operation(settings(), "/var/lib/x-nix/media", "github:owner/fleet", "freya", "iso", "freya-iso-1");
    expect(operation.link).toBe("/var/lib/x-nix/media/freya-iso-1");
    expect(operation.expression).toContain("isoImage");
  });
});

// ── Provisioner ──────────────────────────────────────────────────────────────

interface Harness {
  provisioner: Provisioner;
  agent: FakeAgent;
  store: Store;
  accepted: Map<string, string>[];
  store_dir: string;
}

function make_provisioner(
  values: Record<string, unknown> = {}, existing: { store?: Store; agent?: FakeAgent; declared?: string[]; configured?: string[] } = {},
): Harness {
  const store = existing.store ?? new Store(":memory:");
  const agent = existing.agent ?? new FakeAgent();
  const accepted: Map<string, string>[] = [];
  const store_dir = mkdtempSync(join(folder, "store-"));
  const provisioner = new Provisioner(settings(values), {
    store, agents: new AgentPool("host", agent), default_media_root_dir: join(store_dir, "media-roots"), store_dir,
    declared_hosts: () => new Set(existing.declared ?? []), configured_flakes: () => existing.configured ?? ["/srv/fleet", "github:owner/fleet"], on_agent_keys: (keys) => accepted.push(keys), now: () => clock.now,
  });
  return { provisioner, agent, store, accepted, store_dir };
}

// What the install script would print, ending with a hardware configuration.
const install_output = `installing\n${hardware_mark}\n{ ... }: { }\n\n${hardware_mark} end\n`;

function is_link(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

describe("an install", () => {
  it("is refused until an SSH key is set, and for a host the config declares", async () => {
    expect((await make_provisioner({ ssh_key: null }).provisioner.install(request)).message).toContain("provisioning.ssh_key");
    expect((await make_provisioner().provisioner.install({ ...request, trust_unknown_host: false })).message).toContain("ssh-keyscan");
    expect((await make_provisioner({}, { declared: ["freya"] }).provisioner.install(request)).message).toContain("already declares");
    expect((await make_provisioner().provisioner.install({ ...request, host: "host" })).message).toContain("server's own host");
  });

  it("hands the key over on stdin, then accepts it once the install succeeds", async () => {
    const harness = make_provisioner();

    const outcome = await harness.provisioner.install(request);

    expect(outcome.ok).toBe(true);
    const run = harness.agent.last_run("nixos-anywhere")!;
    expect(() => parse_private_key(run.stdin!)).not.toThrow();
    expect(run.command).not.toContain(run.stdin!.split("\n")[1]);
    expect((await harness.provisioner.install({ ...request, host: "other" })).message).toContain("already running");
    expect(harness.provisioner.busy()).toBe(true);

    expect(harness.store.events("install:freya")[0]).toMatchObject({ level: "warning", message: expect.stringContaining("trusting whatever host key answers") });
    // Kept apart from a deployment named like the host, as media are.
    expect(harness.store.job(outcome.job_id!)?.deployment_id).toBe("install:freya");

    harness.agent.end(run, install_output, 0);
    await harness.provisioner.cycle();

    const public_line = parse_install_record(harness.store.job(outcome.job_id!)!.command)!.public_line!;
    expect(harness.accepted.at(-1)).toEqual(new Map([["freya", public_line]]));
    const view = defined(harness.provisioner.installs()[0]);
    expect(view.job.state).toBe("succeeded");
    expect(view.key_accepted).toBe(true);
    expect(view.hardware_config).toBe("{ ... }: { }\n");
    expect(JSON.parse(view.snippets!.config_json)).toEqual({
      hosts: [{ id: "freya", agent_key: public_line }],
      deployments: [{ id: "freya", host: "freya", flake: "github:owner/fleet", configuration: "freya" }],
    });
    const config = parse_config(JSON.parse(view.snippets!.config_json), "odin");
    expect(config.agents.get("freya")).toBe(public_line);
    expect(view.snippets!.module_nix).toContain(`services.x-nix.hosts.freya.agent_key = "${public_line}";`);
    expect(view.snippets!.host_nix).toContain('keyFile = "/etc/x-nix-agent/key";');
    expect(harness.provisioner.busy()).toBe(false);

    expect(harness.provisioner.forget_agent("freya")).toBe(true);
    expect(harness.accepted.at(-1)).toEqual(new Map());
  });

  it("is followed again after a restart, and a failure accepts no key", async () => {
    const first = make_provisioner();
    await first.provisioner.install(request);
    const run = first.agent.last_run("nixos-anywhere")!;

    const restarted = make_provisioner({}, { store: first.store, agent: first.agent });
    first.agent.end(run, "kexec failed\n", 1);
    await restarted.provisioner.cycle();

    const [view] = restarted.provisioner.installs();
    expect(view?.job.state).toBe("failed");
    expect(view?.job.error).toBe("Exited with status 1");
    expect(restarted.store.provisioned_agents()).toEqual([]);
    expect(restarted.accepted).toEqual([]);
  });

  it("names a missing nixos-anywhere as the job's error", async () => {
    const harness = make_provisioner();
    await harness.provisioner.install(request);
    harness.agent.end(harness.agent.last_run("nixos-anywhere")!, "", 127);
    await harness.provisioner.cycle();
    expect(harness.provisioner.installs()[0]?.job.error).toBe("nixos-anywhere is not installed on the server's host");
  });
});

describe("a media build", () => {
  it("lists the files of its store path, never following a link out of the store, and serves only those", async () => {
    const harness = make_provisioner();
    const result = join(harness.store_dir, "abc-nixos-iso");
    mkdirSync(join(result, "iso"), { recursive: true });
    writeFileSync(join(result, "iso", "nixos.iso"), "iso bytes");
    symlinkSync("/etc/passwd", join(result, "iso", "outside"));
    const outcome = await harness.provisioner.build_media({ owner: "freya", flake: "/srv/fleet", configuration: "freya", format: "iso" });
    const run = harness.agent.last_run('"kind":"media"')!;
    harness.agent.end(run, `building\n${media_mark} ${result}\n`, 0);
    await harness.provisioner.cycle();

    const [view] = harness.provisioner.media();

    expect(view).toMatchObject({ format: "iso", flake: "/srv/fleet", configuration: "freya", store_path: result });
    expect(view?.files).toEqual([{ path: "iso/nixos.iso", size: 9 }]);
    expect(harness.provisioner.media_download(outcome.job_id!, "iso/nixos.iso")).toEqual({ file: join(result, "iso", "nixos.iso"), name: "nixos.iso" });
    expect(harness.provisioner.media_download(outcome.job_id!, "iso/outside")).toHaveProperty("error");
    expect(harness.provisioner.media_download(outcome.job_id!, "../../etc/passwd")).toHaveProperty("error");

    const link = join(harness.provisioner.media_root_dir, run.run_id);
    mkdirSync(harness.provisioner.media_root_dir, { recursive: true });
    symlinkSync(result, link);
    expect(harness.provisioner.remove_media(outcome.job_id!).ok).toBe(true);
    expect(is_link(link)).toBe(false);
    expect(harness.provisioner.remove_media(outcome.job_id!).ok).toBe(false);
  });

  it("names only the store path its run marks with its token, whatever the build prints", async () => {
    const harness = make_provisioner();
    const result = join(harness.store_dir, "ghi-nixos-iso");
    mkdirSync(result);
    await harness.provisioner.build_media({ owner: "freya", flake: "/srv/fleet", configuration: "freya", format: "iso" });
    const run = harness.agent.last_run('"kind":"media"')!;
    const forged = `${media_mark} /nix/store/forged\n${media_mark} ${"f".repeat(32)} /nix/store/forged\n`;
    harness.agent.end(run, `${announcement(run.operation)}${mark_line(run.operation, media_mark, result)}${forged}`, 0);
    await harness.provisioner.cycle();

    expect(harness.provisioner.media()[0]?.store_path).toBe(result);
  });

  it("reads the hardware configuration only between lines with its run's token", () => {
    const operation = with_marker_token(install_operation(settings(), request, null));
    const token = marker_token_of(operation);
    const output = `${announcement(operation)}installing\n${hardware_mark}\n{ forged }\n${hardware_mark} end\n${hardware_mark} ${token}\n{ real }\n${hardware_mark} ${token} end\n`;

    expect(parse_hardware_config(output, token)).toBe("{ real }");
    expect(parse_hardware_config(output.replace(announcement(operation), ""), token)).toBe("{ forged }");
  });

  it("keeps one final newline of the hardware configuration, in linear time however many newlines it holds", () => {
    const body = (text: string) => `installing\n${hardware_mark}\n${text}\n${hardware_mark} end\n`;
    const blank_lines = "\n".repeat(200_000);

    const started = performance.now();
    expect(parse_hardware_config(body(`${blank_lines}{ real }\n\n\n`), null)).toBe(`${blank_lines}{ real }\n`);
    expect(performance.now() - started).toBeLessThan(1000);
    expect(parse_hardware_config(body("{ real }"), null)).toBe("{ real }");
    expect(parse_hardware_config(body("\n\n"), null)).toBe("\n");
  });
});

describe("a requested flake", () => {
  const configured = ["github:Example/Fleet", "/srv/fleet"];

  it("may be a configured flake in any form naming the same repository", () => {
    expect(source_refusal("github:Example/Fleet", "web", configured, [])).toBeNull();
    expect(source_refusal("github:example/fleet?rev=0123456789abcdef0123456789abcdef01234567", "web", configured, [])).toBeNull();
    expect(source_refusal("git+https://github.com/example/fleet.git?ref=main", "web", configured, [])).toBeNull();
    expect(source_refusal("/srv/fleet/", "web", configured, [])).toBeNull();
  });

  it("may be listed in allowed_flakes, or lie under a listed prefix ending in /", () => {
    expect(source_refusal("github:example/other", "web", configured, ["github:example/other"])).toBeNull();
    expect(source_refusal("github:example-org/fleet", "web", configured, ["github:example-org/"])).toBeNull();
    expect(source_refusal("git+https://github.com/example-org/fleet", "web", configured, ["github:example-org/"])).toBeNull();
    expect(source_refusal("github:example-org-two/fleet", "web", configured, ["github:example-org/"])).toContain("allowed_flakes");
    expect(source_refusal("github:example/fleet-two", "web", configured, ["github:example/fleet"])).toContain("allowed_flakes");
  });

  it("is refused anywhere else, including the same repository on another host", () => {
    expect(source_refusal("github:stranger/fleet", "web", configured, [])).toContain("provisioning.allowed_flakes");
    expect(source_refusal("github:example/fleet?host=git.example", "web", configured, [])).toContain("allowed_flakes");
    expect(source_refusal("github:example/fleet?host=github.com&host=attacker.example", "web", configured, [])).toContain("query");
    expect(source_refusal("github:example/fleet?ref=main&ref=evil", "web", configured, [])).toContain("query");
    expect(source_refusal("/srv/other", "web", configured, [])).toContain("allowed_flakes");
    expect(source_refusal("https://example.org/fleet.tar.gz", "web", configured, [])).toContain("allowed_flakes");
  });

  it("is refused when it could carry an option, an attribute or a query of its own, whatever is allowed", () => {
    for (const flake of ["--option", "-L", "github:example/fleet --impure", "github:example/fleet\n", "github:example/fleet\0", "github:example/fleet#evil"]) {
      expect(source_refusal(flake, "web", [...configured, flake], [flake])).toContain("plain reference");
    }
    expect(source_refusal("github:example/fleet?submodules=1", "web", configured, [])).toContain("query");
    expect(source_refusal("github:example/fleet?ref=a?b", "web", configured, [])).toContain("query");
    expect(source_refusal("/srv/fleet/../other", "web", configured, [])).toContain("..");
  });

  it("names a configuration of letters, digits, _, . and - only", () => {
    expect(source_refusal("/srv/fleet", "web.example_1-a", configured, [])).toBeNull();
    for (const configuration of ['web"', "web#x", "-web", "web x", ""]) {
      expect(source_refusal("/srv/fleet", configuration, configured, [])).toContain("nixosConfigurations");
    }
  });

  it("outside the configured flakes starts no install or media build", async () => {
    const harness = make_provisioner();

    const install = await harness.provisioner.install({ ...request, flake: "github:stranger/fleet" });
    const media = await harness.provisioner.build_media({ owner: "freya", flake: "github:stranger/fleet", configuration: "freya", format: "iso" });

    expect(install).toMatchObject({ ok: false, job_id: null, message: expect.stringContaining("allowed_flakes") });
    expect(media).toMatchObject({ ok: false, job_id: null, message: expect.stringContaining("allowed_flakes") });
    expect(harness.agent.long_runs).toEqual([]);
    expect(harness.store.jobs({ limit: 10 })).toEqual([]);
  });

  it("listed in allowed_flakes starts a media build", async () => {
    const harness = make_provisioner({ allowed_flakes: ["github:example-org/"] });

    const media = await harness.provisioner.build_media({ owner: "freya", flake: "github:example-org/fleet", configuration: "freya", format: "iso" });

    expect(media.ok).toBe(true);
    expect(harness.store.job(media.job_id!)!.kind).toBe("media");
  });
});

// ── Routes ───────────────────────────────────────────────────────────────────

describe("/api/provisioning", () => {
  let app: FastifyInstance | null = null;

  afterEach(async () => {
    await app?.close();
    app = null;
  });

  it("starts an install only once the target's address is typed, and shows it", async () => {
    const harness = make_provisioner();
    const password = "correct horse battery staple";
    app = await build_app({
      serve_web: false, logger: false, server_name: "host", accounts: new Map([["admin", hash_password(password)]]), store: harness.store,
      poller: new Poller([], null, [], [harness.provisioner]), provisioner: harness.provisioner,
    });
    const login = await app.inject({ method: "POST", url: "/api/login", payload: { name: "admin", password } });
    const cookie = String(login.headers["set-cookie"]).split(";")[0];
    const server = app;
    const post = (url: string, payload: object) => server.inject({ method: "POST", url, headers: { cookie }, payload });

    const unkeyed = await post("/api/provisioning/install", { ...request, trust_unknown_host: false, confirm: "192.0.2.10" });
    expect(unkeyed.statusCode).toBe(400);
    expect(unkeyed.json().error).toContain("ssh-keyscan");

    const unconfirmed = await post("/api/provisioning/install", { ...request, confirm: "freya" });
    expect(unconfirmed.statusCode).toBe(400);
    expect(unconfirmed.json().error).toContain("192.0.2.10");
    expect(harness.agent.long_runs).toEqual([]);

    const started = await post("/api/provisioning/install", { ...request, confirm: "192.0.2.10" });
    expect(started.statusCode).toBe(200);
    expect((await post("/api/provisioning/media", { flake: "/srv/fleet", configuration: "freya", format: "floppy" })).statusCode).toBe(400);
    expect((await post("/api/provisioning/media", { deployment: "nowhere", format: "iso" })).statusCode).toBe(404);
    const foreign = await post("/api/provisioning/media", { flake: "github:stranger/fleet", configuration: "freya", format: "iso" });
    expect(foreign.statusCode).toBe(409);
    expect(foreign.json()).toMatchObject({ ok: false, job_id: null, message: expect.stringContaining("allowed_flakes") });
    // Built for no deployment, the medium is kept apart from any deployment, flake or cache of the configuration's name.
    const built = await post("/api/provisioning/media", { flake: "/srv/fleet", configuration: "freya", format: "iso" });
    expect(built.statusCode).toBe(200);
    expect(harness.store.job(built.json().job_id)?.deployment_id).toBe("media:freya");

    const view = (await server.inject({ method: "GET", url: "/api/provisioning", headers: { cookie } })).json<ProvisioningView>();
    expect(view.install_refusal).toBeNull();
    expect(view.installs.map((install) => install.record?.host)).toEqual(["freya"]);
    expect(view.agent_snippet).toContain('url = "wss://nix.example/api/agent";');
    expect((await server.inject({ method: "GET", url: "/api/provisioning/media/1/download?path=x", headers: { cookie } })).statusCode).toBe(404);
    expect((await server.inject({ method: "GET", url: "/api/provisioning" })).statusCode).toBe(401);
  });

  it("downloads a built medium's file", async () => {
    const harness = make_provisioner();
    const result = join(harness.store_dir, "def-netboot");
    mkdirSync(result);
    writeFileSync(join(result, "netboot.ipxe"), "#!ipxe\n");
    const outcome = await harness.provisioner.build_media({ owner: "freya", flake: "/srv/fleet", configuration: "freya", format: "netboot" });
    harness.agent.end(harness.agent.last_run('"kind":"media"')!, `${media_mark} ${result}\n`, 0);
    await harness.provisioner.cycle();
    const password = "correct horse battery staple";
    app = await build_app({
      serve_web: false, logger: false, server_name: "host", accounts: new Map([["admin", hash_password(password)]]), store: harness.store,
      poller: new Poller([], null, [], [harness.provisioner]), provisioner: harness.provisioner,
    });
    const login = await app.inject({ method: "POST", url: "/api/login", payload: { name: "admin", password } });
    const cookie = String(login.headers["set-cookie"]).split(";")[0];

    const response = await app.inject({ method: "GET", url: `/api/provisioning/media/${outcome.job_id}/download?path=netboot.ipxe`, headers: { cookie } });

    expect(response.statusCode).toBe(200);
    expect(response.body).toBe("#!ipxe\n");
    expect(response.headers["content-disposition"]).toBe('attachment; filename="netboot.ipxe"');
  });
});
