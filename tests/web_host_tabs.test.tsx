import { afterEach, describe, expect, it, vi } from "vitest";

import { confirm_dialog } from "@x-tech-laboratories/x-app/web/react/dialog";
import type { Boot, Generation } from "../src/web/api.ts";
import { BootTab, load_boot } from "../src/web/views/boot.tsx";
import { last_collection_tone, load_store, store_used_color, StoreTab } from "../src/web/views/store.tsx";
import { clear_attempts, GenerationsSection, load_system, SystemTab, TargetSection } from "../src/web/views/system.tsx";
import { defined } from "./helpers/defined.ts";
import { deployment, diff, evaluation, host, job, now, reading, store_reading } from "./helpers/web_fixtures.ts";
import { buttons_of, render_loaded, serve, text_of } from "./helpers/web_render.ts";

vi.mock("@x-tech-laboratories/x-app/web/react/states", async (original) => ({
  ...(await original<typeof import("@x-tech-laboratories/x-app/web/react/states")>()),
  use_resource: (await import("./helpers/web_render.ts")).fake_use_resource,
}));
vi.mock("@x-tech-laboratories/x-app/web/react/dialog", async (original) => ({
  ...(await original<typeof import("@x-tech-laboratories/x-app/web/react/dialog")>()),
  confirm_dialog: vi.fn<typeof import("@x-tech-laboratories/x-app/web/react/dialog").confirm_dialog>(),
}));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.mocked(confirm_dialog).mockClear();
});

const refresh = () => {};

// ── Boot ─────────────────────────────────────────────────────────────────────

const boot: Boot = {
  loader: "systemd-boot",
  entries: [
    { id: "nixos-41.conf", title: "NixOS 41", default: true, next: false },
    { id: "nixos-40.conf", title: "NixOS 40", default: false, next: true },
  ],
  default: "nixos-41.conf",
  next: "nixos-40.conf",
};

describe("the Boot tab", () => {
  it("reads next boots only for a host whose boot entries are read", async () => {
    const calls = serve({ "/api/jobs": [job(5, { kind: "next-boot" })] });
    expect(await load_boot(host("orbit", { boot: false }))).toBeNull();
    expect(await load_boot(host("orbit"))).toBeNull();
    const withBoot = host("orbit", { reading: { status: "online", checked_epoch: now, store: null, boot } });
    expect(await load_boot(withBoot)).toHaveLength(1);
    expect(calls.map((call) => call.url)).toEqual(["/api/jobs?deployment=host%3Aorbit&kind=next-boot&limit=10"]);
  });

  it("shows the loader, the default and the entry booted once next, with the booted system", async () => {
    const shown = host("orbit", { reading: { status: "online", checked_epoch: now, store: null, boot }, system: { current: null, booted: "/nix/store/b-system", version: null, reboot_required: null } });
    const html = await render_loaded(<BootTab host={shown} jobs={[]} refresh={refresh} />);
    const text = text_of(html);
    expect(text).toContain("Loader systemd-boot");
    expect(text).toContain("Default NixOS 41");
    expect(text).toContain("Next boot NixOS 40 (once)");
    expect(text).toContain("/nix/store/b-system");
    expect(text).toContain("No next boot set from here yet.");
    expect(html).toContain("tile-info");
  });

  it("offers Boot next on every entry but the one already next, and disables both buttons when refused", async () => {
    const shown = host("orbit", { reading: { status: "online", checked_epoch: now, store: null, boot: { ...boot, loader: "grub" } } });
    const html = await render_loaded(<BootTab host={shown} jobs={[job(5, { kind: "next-boot" })]} refresh={refresh} />);
    expect([...html.matchAll(/<button([^>]*)>Boot next<\/button>/g)].map((match) => /disabled/.test(match[1] ?? ""))).toEqual([false, true]);
    expect(text_of(html)).toContain("Loader GRUB");

    const refused = host("orbit", { next_boot_refusal: "The agent is away", reading: { status: "online", checked_epoch: now, store: null, boot } });
    const refused_html = await render_loaded(<BootTab host={refused} jobs={[]} refresh={refresh} />);
    expect(buttons_of(refused_html)).toMatchObject({ "Boot next": true, "Reboot into": true });
    expect(refused_html).toContain("title=\"The agent is away\"");
  });

  it("says why there is nothing to show", async () => {
    expect(text_of(await render_loaded(<BootTab host={host("orbit", { boot: false })} jobs={null} refresh={refresh} />))).toContain("Boot entries are not read.");
    expect(text_of(await render_loaded(<BootTab host={host("orbit")} jobs={[]} refresh={refresh} />))).toContain("No boot entries read.");
    const empty = host("orbit", { reading: { status: "online", checked_epoch: now, store: null, boot: { ...boot, entries: [], next: null, default: null } } });
    const text = text_of(await render_loaded(<BootTab host={empty} jobs={[]} refresh={refresh} />));
    expect(text).toContain("No entries read.");
    expect(text).toContain("Default —");
  });
});

// ── Store ────────────────────────────────────────────────────────────────────

describe("the Store tab", () => {
  it("reads collections only for a watched store", async () => {
    const calls = serve({ "/api/jobs": [] });
    expect(await load_store(host("orbit", { gc: null }))).toBeNull();
    expect(await load_store(host("orbit"))).toEqual([]);
    expect(calls.map((call) => call.url)).toEqual(["/api/jobs?deployment=host%3Aorbit&kind=collect&limit=10"]);
  });

  it("tones the last collection: failed or overdue is bad, never seen is a warning", () => {
    expect(last_collection_tone(host("orbit"))).toBe("warn");
    expect(last_collection_tone(host("orbit", { reading: null }))).toBe("none");
    const collected = (epoch: number, succeeded: boolean) => host("orbit", { state: { last_collection: { epoch, succeeded, deleted: 10, freed_bytes: 1000, error: null } } });
    expect(last_collection_tone(collected(now - 60, false))).toBe("bad");
    expect(last_collection_tone(collected(now - 60, true))).toBe("none");
    expect(last_collection_tone(collected(now - 30 * 86400, true))).toBe("bad");
  });

  it("colors the store's fill by where it stands against the warning and collection levels", () => {
    expect(store_used_color(host("orbit"), 50)).toBe("var(--series-1)");
    expect(store_used_color(host("orbit"), 85)).toBe("var(--status-warning)");
    expect(store_used_color(host("orbit"), 95)).toBe("var(--status-danger)");
  });

  it("shows the store's tiles, charts, details, profiles and collections", async () => {
    const calls = serve({ "/api/samples": [{ owner_id: "host:orbit", metric: "collection_freed_bytes", epoch: now - 3600, value: 2 ** 30 }] });
    const shown = host("orbit", {
      state: { last_collection: { epoch: now - 3600, succeeded: false, deleted: 1200, freed_bytes: 2 ** 30, error: "disk busy" } },
      reading: {
        status: "warning", checked_epoch: now, boot: null,
        store: store_reading({ used_percent: 85.25, messages: [{ level: "warning", text: "The store is 85% full" }], profiles: [{ path: "/nix/var/nix/profiles/system", generation: 41, count: 7, oldest_epoch: now - 86400 }] }),
      },
    });
    const html = await render_loaded(<StoreTab host={shown} jobs={[job(8, { kind: "collect", deployment_id: "host:orbit" })]} />);
    const text = text_of(html);
    expect(text).toMatch(/Last collection Failed \S+ ago/);
    expect(text).toContain("1,200 paths");
    expect(text).toContain("Store used 85.3%");
    expect(text).toContain("Store paths 123,456");
    expect(text).toContain("The store is 85% full");
    expect(text).toContain("Last 30 days");
    expect(text).toContain("Freed by each collection");
    expect(text).toContain("nix-gc.timer (active)");
    expect(text).toContain("Collection error disk busy");
    expect(text).toContain("/nix/var/nix/profiles/system");
    expect(html).toContain("tone-edge-warn");
    // Each chart is also told in words for a screen reader.
    expect(html).toContain('<p class="visually-hidden">Store used: no readings yet.</p>');
    expect(html).toMatch(/<caption>Freed by each collection<\/caption>.*<td>1 GiB<\/td>/);
    expect(defined(calls[0]).url).toContain("owner=host%3Aorbit");
  });

  it("says when a store is collected daily by X-Nix, collecting now, or not scheduled", async () => {
    serve({ "/api/samples": [] });
    const daily = host("orbit", { gc: { ...host("orbit").gc!, collect_at: "03:00" }, reading: { status: "online", checked_epoch: now, boot: null, store: store_reading({ collecting: true }) } });
    const text = text_of(await render_loaded(<StoreTab host={daily} jobs={[]} />));
    expect(text).toContain("Daily at 03:00, by X-Nix");
    expect(text).toContain("Next collection Collecting now");
    expect(text).toContain("No collections run from here yet.");
    expect(text).toContain("No profiles read yet.");

    const unscheduled = host("orbit", { reading: { status: "online", checked_epoch: now, boot: null, store: store_reading({ timer_active: false, timer_loaded: false }) } });
    const unscheduled_text = text_of(await render_loaded(<StoreTab host={unscheduled} jobs={[]} />));
    expect(unscheduled_text).toContain("Next collection Not scheduled");
    expect(unscheduled_text).toContain("(not installed)");
  });

  it("says when the store is not watched", async () => {
    expect(text_of(await render_loaded(<StoreTab host={host("orbit", { gc: null })} jobs={null} />))).toContain("This store is not watched.");
  });
});

// ── System ───────────────────────────────────────────────────────────────────

describe("the System tab", () => {
  it("reads the deployment's jobs, events, evaluations and target", async () => {
    const evaluations = { mode: "revision", target: null, operation_hash: "h", evaluations: [] };
    const target = { revision: null, evaluation: null, build_hosts: ["orbit"], builds: [], caches: [], absence: { kind: "none", note: "No system yet" } };
    const calls = serve({
      "/api/jobs": [job(1)], "/api/deployments/my%20orbit/events": [], "/api/deployments/my%20orbit/evaluations": evaluations, "/api/deployments/my%20orbit/target": target,
      "/api/deployments/my%20orbit/deployments": [],
    });
    const data = await load_system(deployment("my orbit"));
    expect(data.jobs).toHaveLength(1);
    expect(data.evaluations).toEqual(evaluations);
    expect(data.target).toEqual(target);
    expect(data.deployments).toEqual([]);
    expect(calls.map((call) => call.url).sort()).toEqual([
      "/api/deployments/my%20orbit/deployments?limit=10", "/api/deployments/my%20orbit/evaluations?limit=10", "/api/deployments/my%20orbit/events", "/api/deployments/my%20orbit/target",
      "/api/jobs?deployment=my%20orbit&evaluations=1&limit=10",
    ]);
  });

  it("shows where the target revision's system is built and which caches hold it", async () => {
    const out_path = "/nix/store/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb-nixos-system-orbit";
    const revision = { id: 2, flake_id: "infra", commit: "b".repeat(40), nar_hash: null, last_modified_epoch: null, committed_epoch: null, position: 2, parent_commit: null,
      seen_epoch: now, seen_by: "read" as const, seen_by_job_id: null, abandoned: false };
    const target = {
      revision,
      evaluation: { id: 2, revision_id: 2, deployment_id: "orbit", operation_hash: "h", state: "succeeded" as const, drv_path: null, out_path, job_id: 12, error: null, attempts: 0, started_epoch: now - 600, finished_epoch: now - 300 },
      build_hosts: ["builder"],
      builds: [
        { out_path, builder_host: "builder", drv_path: null, state: "succeeded" as const, job_id: 14, error: null, attempts: 0, started_epoch: now - 300, finished_epoch: now - 60 },
        { out_path, builder_host: "spare", drv_path: null, state: "failed" as const, job_id: null, error: "out of memory", attempts: 2, started_epoch: now - 900, finished_epoch: now - 800 },
      ],
      caches: [
        { cache_id: "main", name: "Main", entry: { cache_id: "main", out_path, state: "pushing" as const, job_id: 15, error: null, attempts: 0, checked_epoch: now - 30 } },
        { cache_id: "spare", name: "Spare", entry: null },
      ],
      absence: { kind: "push" as const, note: "Built on builder, not yet in Main or Spare" },
      host: {
        running: "/nix/store/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-nixos-system-orbit", relation: "behind" as const, at: { ...revision, id: 1, commit: "a".repeat(40), position: 1 }, target: revision,
        auto_switch: true, switch: { state: "held" as const, note: "waits until its system has been available for 30 minutes (auto_switch_after)", job_id: null },
      },
    };
    const deployments = [
      { id: 2, deployment_id: "orbit", revision_id: 2, out_path, kind: "switch", trigger: "automatic", state: "waiting" as const, job_id: null,
        reason: "waits until its system has been available for 30 minutes (auto_switch_after)", started_epoch: now - 60, available_epoch: now - 60, activated_epoch: null,
        finished_epoch: null, commit: "b".repeat(40), position: 2 },
      { id: 1, deployment_id: "orbit", revision_id: 1, out_path: null, kind: "switch", trigger: "manual", state: "rolled_back" as const, job_id: 9, reason: "Rolled back to the previous system: health check failed",
        started_epoch: now - 3600, available_epoch: null, activated_epoch: now - 3500, finished_epoch: now - 3400, commit: "a".repeat(40), position: 1 },
    ];
    const html = await render_loaded(<SystemTab deployment={deployment("orbit")} data={{ jobs: [], events: [], target, deployments }} refresh={refresh} />);
    const text = text_of(html);
    expect(text).toContain("Revision bbbbbbbb builds bbbbbbbb…-nixos-system-orbit : built on builder, not yet in Main or Spare.");
    expect(text).toContain("The host is at revision aaaaaaaa , behind the target. Its automatic switch waits until its system has been available for 30 minutes (auto_switch_after).");
    expect(text).toContain("waiting automatic");
    expect(text).toContain("rolled back manual");
    expect(html).toContain("href=\"#/jobs/9\"");
    expect(text).toContain("builder builds here succeeded");
    expect(text).toContain("spare failed 2 attempts");
    expect(html).toContain("title=\"out of memory\"");
    expect(html).toContain("href=\"#/jobs/14\"");
    expect(text).toContain("Main pushing");
    expect(text).toContain("Spare not checked");
    expect(html).toContain("href=\"#/cache/main\"");

    const unevaluated = await render_loaded(<SystemTab deployment={deployment("orbit")} data={{ jobs: [], events: [], target: { ...target, revision: null } }} refresh={refresh} />);
    expect(text_of(unevaluated)).not.toContain("Target system");
  });

  it("says where the host stands against the target and what its automatic switch does", async () => {
    const revision = { id: 2, flake_id: "infra", commit: "b".repeat(40), nar_hash: null, last_modified_epoch: null, committed_epoch: null, position: 2, parent_commit: null,
      seen_epoch: now, seen_by: "read" as const, seen_by_job_id: null, abandoned: false };
    const newer = { ...revision, id: 3, commit: "c".repeat(40), position: 3, abandoned: true };
    const base = { revision, evaluation: null, build_hosts: ["orbit"], builds: [], caches: [], absence: { kind: "none" as const, note: "" } };
    const line = async (host: Record<string, unknown>) => text_of(await render_loaded(<TargetSection target={{ ...base, host: {
      running: "/nix/store/a", relation: "behind", at: null, target: revision, auto_switch: true, switch: { state: "none", note: "", job_id: null }, ...host,
    } as never }} />));

    expect(await line({ relation: "target" })).toContain("The host runs this revision's system.");
    expect(await line({ relation: "ahead", at: newer })).toContain("The host is at revision cccccccc , ahead of the target, which counts as in sync; it is never switched back.");
    expect(await line({ relation: "unknown", switch: { state: "held", note: "the running system was not built from this flake", job_id: null } }))
      .toContain("The host runs a system no revision of the flake names. Its automatic switch is held: the running system was not built from this flake.");
    expect(await line({ switch: { state: "switching", note: "", job_id: 7 } })).toContain("The host is behind the target. Switching now, job #7 .");
    expect(await line({ switch: { state: "due", note: "", job_id: null } })).toContain("Its automatic switch starts now.");
    expect(await line({ auto_switch: false })).toContain("It switches only when asked.");
    expect(await line({ relation: null })).toContain("Where the host stands is not known yet.");
  });

  it("shows the automatic switch's attempts at the target's system, and once they latched it, a button that clears them", async () => {
    const revision = { id: 2, flake_id: "infra", commit: "b".repeat(40), nar_hash: null, last_modified_epoch: null, committed_epoch: null, position: 2, parent_commit: null,
      seen_epoch: now, seen_by: "read" as const, seen_by_job_id: null, abandoned: false };
    const base = { revision, evaluation: null, build_hosts: ["orbit"], builds: [], caches: [], absence: { kind: "none" as const, note: "" } };
    const render = async (attempts: Record<string, unknown>, deployment_id: string | null = "orbit") => render_loaded(<TargetSection deployment_id={deployment_id} target={{ ...base, host: {
      running: "/nix/store/a", relation: "behind", at: null, target: revision, auto_switch: true, switch: { state: "held", note: "waits", job_id: null },
      attempts: { count: 1, limit: 3, latched: false, last_job_id: 7, last_state: "rolled_back", last_reason: "health check failed", retry_epoch: now + 3600, ...attempts },
    } as never }} />);

    const retrying = await render({});
    expect(text_of(retrying)).toContain("Retrying 1 of 3 automatic attempts at this system; the last, job #7 , rolled back: health check failed. Tried again in 60m.");
    expect(retrying).toContain("href=\"#/jobs/7\"");
    expect(retrying).not.toContain(">Clear<");

    const latched = await render({ count: 3, latched: true, last_job_id: null, last_state: "confirmed", last_reason: null, retry_epoch: null });
    expect(text_of(latched)).toContain("Latched 3 of 3 automatic attempts at this system; the last was switched away from by hand. No automatic switch to it until it is cleared");
    expect(latched).toContain(">Clear<");
    expect(await render({ latched: true }, null)).not.toContain(">Clear<");
  });

  it("clears the attempts through the deployment's route, then loads the page again", async () => {
    const calls = serve({ "/api/deployments/web%201/switch-attempts/clear": { ok: true, message: "Cleared", job_id: null } });
    const done = vi.fn<() => void>();
    await clear_attempts("web 1", done);
    expect(calls).toEqual([{ url: "/api/deployments/web%201/switch-attempts/clear", method: "POST", body: {} }]);
    expect(done).toHaveBeenCalled();
  });

  it("lists the target revision and the evaluations of each revision", async () => {
    const target = { id: 2, flake_id: "infra", commit: "b".repeat(40), nar_hash: null, last_modified_epoch: null, committed_epoch: null, position: 2, parent_commit: null,
      seen_epoch: now, seen_by: "read" as const, seen_by_job_id: null, abandoned: false };
    const row = (id: number, commit: string, values: Record<string, unknown>) => ({
      id, revision_id: id, deployment_id: "orbit", operation_hash: "h", state: "succeeded" as const, drv_path: null, out_path: null, job_id: null, error: null, attempts: 0,
      started_epoch: now - 600, finished_epoch: now - 300, commit, ...values,
    });
    const evaluations = {
      mode: "revision" as const, target, operation_hash: "h", evaluations: [
        row(2, "b".repeat(40), { out_path: "/nix/store/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb-nixos-system-orbit", job_id: 12 }),
        row(1, "a".repeat(40), { state: "failed", error: "attribute missing", attempts: 3, operation_hash: "old" }),
      ],
    };
    const html = await render_loaded(<SystemTab deployment={deployment("orbit")} data={{ jobs: [], events: [], evaluations }} refresh={refresh} />);
    const text = text_of(html);
    expect(text).toContain("Target revision bbbbbbbb . Evaluated once per revision");
    expect(text).toContain("bbbbbbbb Target succeeded bbbbbbbb…-nixos-system-orbit");
    expect(html).toContain("href=\"#/jobs/12\"");
    expect(text).toContain("aaaaaaaa failed 3 attempts earlier settings");
    expect(html).toContain("title=\"attribute missing\"");

    const resync = await render_loaded(<SystemTab deployment={deployment("orbit")} data={{ jobs: [], events: [], evaluations: { mode: "interval", target: null, operation_hash: null, evaluations: [] } }} refresh={refresh} />);
    expect(text_of(resync)).toContain("No target revision recorded yet. Its revisions are found only by evaluating, so it evaluates every eval_interval.");
    expect(text_of(resync)).toContain("No evaluations per revision yet.");
  });

  it("shows the deployment's state, details, safety and pin", async () => {
    const shown = deployment("orbit", {
      name: "Orbit server", tags: ["canary"], pin: "v1.2", pin_overridden: true, configured_pin: "v1.1", auto_switch: true, cache_id: "main", evaluated_by: "main",
      agents: { eval: null, build: "odin", switch: "orbit" }, direct_on: "ranked", schedule: { build: "04:00" },
      reading: reading({ reboot_required: true, messages: [{ level: "info", text: "Read fine" }] }),
      evaluation: evaluation({ eval_error: "attribute missing", metadata_error: "no lock" }),
      safety: { ...deployment("orbit").safety, pre_switch_checks: ["true"], health_urls: ["http://x"], health_commands: ["true"], magic_rollback: true, inhibit_sleep: true, close_nix_lock_holders: true },
    });
    const html = await render_loaded(<SystemTab deployment={shown} data={{ jobs: [], events: [] }} refresh={refresh} />);
    const text = text_of(html);
    expect(text).toContain("Flake Evaluation failed");
    expect(text).toContain("Reboot Needed");
    expect(text).toContain("Generation 41");
    expect(text).toContain("NixOS 26.11");
    expect(text).toContain("Read fine");
    expect(text).toContain("Orbit server orbit");
    expect(text).toContain("@canary");
    expect(text).toContain("Evaluates on this server");
    expect(text).toContain("Builds on odin now; the first connected host of its cache, else of its build agents");
    expect(text).toContain("at 04:00");
    expect(text).toContain("Automatic switch on");
    expect(text).toContain("the main cache");
    expect(text).toContain("by the main cache's check");
    expect(text).toContain("1 pre-switch check; 2 health checks every 10s for up to 120s; rolled back unless confirmed within 60s");
    expect(text).toContain("the host is kept awake while it switches");
    expect(text).toContain("Evaluation error attribute missing");
    expect(text).toContain("Metadata error no lock");
    expect(text).toContain("Flake revision 0123456789abcdef");
    expect(text).toContain("Evaluating, building and switching v1.2 of github:me/infra (set here).");
    expect(buttons_of(html)).toMatchObject({ "Follow the branch head": false, "Use the settings (v1.1)": false });
    expect(html).toContain("href=\"#/hosts/orbit/closure\"");
    expect(text).toContain("No jobs yet.");
    expect(text).toContain("No events yet.");
  });

  it("follows the head from the settings with no safety, and Follow the branch head disabled", async () => {
    const html = await render_loaded(<SystemTab deployment={deployment("orbit")} data={{ jobs: [job(3)], events: [{ id: 1, deployment_id: "orbit", epoch: now, level: "info", message: "Switched" }] }} refresh={refresh} />);
    const text = text_of(html);
    expect(text).toContain("Following the branch head of github:me/infra (from the settings).");
    expect(text).toContain("none; the switch runs alone");
    expect(text).toContain("Switched");
    expect(text).not.toContain("Flake revision");
    expect(text).not.toContain("What a switch changes");
    expect(buttons_of(html)).toMatchObject({ "Follow the branch head": true });
  });

  it("shows what a switch changes once the diff matches the running and the flake's closures", async () => {
    const changed = (last_diff: ReturnType<typeof diff> | null) => deployment("orbit", {
      reading: reading({ up_to_date: false }), evaluation: evaluation({ target: "/nix/store/bbb-nixos-system-orbit", last_diff }),
    });
    const fresh = await render_loaded(<SystemTab deployment={changed(diff())} data={{ jobs: [], events: [] }} refresh={refresh} />);
    expect(text_of(fresh)).toContain("What a switch changes");
    expect(text_of(fresh)).toContain("firefox changed");
    expect(buttons_of(fresh)["Compare again"]).toBe(false);

    const stale = await render_loaded(<SystemTab deployment={changed(diff({ to: "/nix/store/old" }))} data={{ jobs: [], events: [] }} refresh={refresh} />);
    expect(text_of(stale)).toContain("Not compared yet.");
    expect(buttons_of(stale)["Compare now"]).toBe(false);
  });

  it("lists the generations with their sizes, offering a rollback to all but the running default", async () => {
    const generation = (number: number, values: Partial<Generation> = {}): Generation => ({
      generation: number, created_epoch: now - number, path: `/nix/var/nix/profiles/system-${number}-link`, version: "26.11", current: false, booted: false, profile: false, ...values,
    });
    const calls = serve({
      "/api/deployments/orbit/generations": { generations: [generation(41, { current: true, booted: true, profile: true }), generation(40, { created_epoch: null, version: null })] },
      "/api/deployments/orbit/generations/sizes": { sizes: [{ generation: 41, closure_size_bytes: 2 ** 31 }, { generation: 40, closure_size_bytes: 2 ** 30 }] },
    });
    const html = await render_loaded(<GenerationsSection deployment={deployment("orbit")} refresh={refresh} />);
    const text = text_of(html);
    expect(text).toContain("Closure size by generation");
    expect(text).toContain("Generation 41");
    expect(text).toContain("running booted default");
    expect([...html.matchAll(/>Roll back</g)]).toHaveLength(1);
    expect(html).toContain('aria-label="Roll back to generation 40"');
    expect(html).toMatch(/<th scope="row">41 \(running\)<\/th><td>2 GiB<\/td>/);
    expect(html).toContain("href=\"#/hosts/orbit/closure?generation=40\"");
    expect(calls.map((call) => call.url)).toEqual(["/api/deployments/orbit/generations", "/api/deployments/orbit/generations/sizes"]);
  });

  it("says when no generation was read", async () => {
    serve({ "/api/deployments/orbit/generations": { generations: [] }, "/api/deployments/orbit/generations/sizes": { sizes: [] } });
    expect(text_of(await render_loaded(<GenerationsSection deployment={deployment("orbit")} refresh={refresh} />))).toContain("No generations read.");
  });
});
