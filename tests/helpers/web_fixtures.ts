// Answers of the server's API as the web views read them, each a whole object with overrides, for the web view tests.

import type {
  ActionView, Cache, ClosureDiff, Deployment, Evaluation, Flake, FlakeRevisionView, Host, Job, Provisioning, Reading, StoreReading,
} from "../../src/web/api.ts";

// A moment well in the past, so ages read as such and nothing counts as overdue by accident of the clock.
export const now = Math.floor(Date.now() / 1000);

export function job(id: number, values: Partial<Job> = {}): Job {
  return {
    id, deployment_id: "orbit", kind: "build", command: "nixos-rebuild build", agent: null, run_id: null, state: "succeeded", exit_code: 0, error: null,
    progress: null, live: null, output_offset: 0, output_length: 0, output_cuts: 0, trigger: "admin", started_epoch: now - 600, finished_epoch: now - 300,
    frozen_by: null, parent_job_id: null, revision_id: null, target: null, ...values,
  };
}

export function revision(id: number, commit: string, values: Partial<FlakeRevisionView> = {}): FlakeRevisionView {
  return {
    id, flake_id: "infra", commit, nar_hash: null, last_modified_epoch: null, committed_epoch: null, position: id, parent_commit: null, seen_epoch: now - 600,
    seen_by: "read", seen_by_job_id: null, abandoned: false, job_count: 0, evaluations_succeeded: 0, evaluations_failed: 0, evaluations_running: 0, ...values,
  };
}

export function action(id: string, label: string, values: Partial<ActionView> = {}): ActionView {
  return { id: id as ActionView["id"], label, refusal: null, confirm: null, ...values };
}

export function store_reading(values: Partial<StoreReading> = {}): StoreReading {
  return {
    status: "online", checked_epoch: now - 60, messages: [], store: "/nix/store", size_bytes: 100 * 2 ** 30, used_bytes: 60 * 2 ** 30, avail_bytes: 40 * 2 ** 30,
    used_percent: 60, paths: 123_456, roots: 42, profiles: [], generations: 7, oldest_generation_epoch: now - 86400 * 30, collecting: false, timer_loaded: true,
    timer_active: true, next_epoch: now + 3600, ...values,
  };
}

export function host(name: string, values: Partial<Host> = {}): Host {
  return {
    name, display_name: name.toUpperCase(), own: false, agent_key: true, agent: { agent_version: "0.3.0", connected_epoch: now - 100, signed_messages: true },
    agent_gone_epoch: null, wake_failed: false, wake: null, keep_awake: false, interval: 300,
    gc: { unit: "nix-gc.service", timer: "nix-gc.timer", store: "/nix/store", max_age: 7 * 86400, warning: 80, threshold: 90, command: "nix-collect-garbage -d", collect_at: null },
    boot: true, reading: { status: "online", checked_epoch: now - 60, store: store_reading(), boot: null }, state: { last_collection: null }, running_job: null, actions: [],
    next_boot_refusal: null, system: null, deployments: [{ id: name, name }], ...values,
  };
}

export function reading(values: Partial<Reading> = {}): Reading {
  return {
    status: "online", checked_epoch: now - 60, messages: [], hostname: null, current: "/nix/store/aaa-nixos-system-orbit", booted: "/nix/store/aaa-nixos-system-orbit",
    version: "26.11.20261108.4c1a2f3", generation: 41, switched_epoch: now - 3600, up_to_date: true, reboot_required: false, flake_reachable: true, ...values,
  };
}

export function evaluation(values: Partial<Evaluation> = {}): Evaluation {
  return {
    evaluated_epoch: now - 120, target: "/nix/store/aaa-nixos-system-orbit", eval_error: null, eval_unreachable: false, metadata_error: null, flake_revision: "0123456789abcdef",
    flake_last_modified_epoch: now - 7200, oldest_input: "nixpkgs", inputs_last_modified_epoch: now - 86400, drift_target: null, drift_since_epoch: null,
    auto_switch_target: null, scheduled: {}, last_diff: null, ...values,
  } as Evaluation;
}

export function deployment(id: string, values: Partial<Deployment> = {}): Deployment {
  return {
    id, name: id.charAt(0).toUpperCase() + id.slice(1), host: id, flake: "github:me/infra", flake_id: "infra", host_name: id, cache_id: null, evaluated_by: null,
    configuration: id, tags: [], pin: null, configured_pin: null, pin_overridden: false, sync_pending: false, agents: { eval: id, build: id, switch: id }, build_agents: [id],
    schedule: { build: null }, auto_switch: false, direct_on: "host", reading: reading(), evaluation: evaluation(), evaluating: false, running_job: null, actions: [],
    safety: {
      pre_switch_checks: [], magic_rollback: false, activation_timeout: 600, confirm_timeout: 60, health_commands: [], health_urls: [], health_period: 10, health_timeout: 120,
      inhibit_sleep: false, close_nix_lock_holders: false,
    },
    ...values,
  };
}

export function diff(values: Partial<ClosureDiff> = {}): ClosureDiff {
  return {
    from: "/nix/store/aaa-nixos-system-orbit", to: "/nix/store/bbb-nixos-system-orbit", checked_epoch: now - 60, job_id: 77, built: true,
    added: [{ name: "ripgrep", from: [], to: ["14.1"], size_delta_bytes: 4_000_000 }], removed: [{ name: "grep", from: ["3.11"], to: [], size_delta_bytes: -1_000_000 }],
    changed: [{ name: "firefox", from: ["133.0"], to: ["134.0"], size_delta_bytes: 2_000_000 }], resized: [], closure_before_bytes: 2 * 2 ** 30,
    closure_after_bytes: 2 * 2 ** 30 + 5_000_000, derivation_diff: null, note: null, error: null, ...values,
  };
}

export function flake(id: string, values: Partial<Flake> = {}): Flake {
  return {
    id, name: id.charAt(0).toUpperCase() + id.slice(1), host: null, url: "github:me/infra", interval: 600, update_at: null, scheduled_update: null, update_every: 86400, update_refusal: null,
    pushes_to: null, commit_author: "X-Nix <x-nix@localhost>", commit_message: "flake.lock: update", max_input_age: null,
    reading: {
      status: "online", checked_epoch: now - 60, messages: [], revision: "fedcba9876543210", last_modified_epoch: now - 7200, oldest_input: "nixpkgs",
      inputs_last_modified_epoch: now - 86400, inputs: [], metadata_error: null,
    },
    last_update: null, running_job: null, deployments: [], caches: [],
    input_heads: [], head_watch: { state: "off", detail: "No GitHub App is connected", interval: 10, polled_epoch: null, next_epoch: null, branches: 0, refused: [], rate_remaining: null },
    ...values,
  };
}

export function cache(id: string, values: Partial<Cache> = {}): Cache {
  return {
    id, name: id.charAt(0).toUpperCase() + id.slice(1), host: null, hosts: [], flake: "github:me/infra", flake_id: "infra", cache_url: "https://cache.example/main", interval: 1800,
    build_at: null, scheduled_build: null, deployments: [], can_push: true, build_all_refusal: null, gc_unit: null, collect_refusal: null, reading: null, server_urls: { info: null, health: null, metrics: null },
    server: null, running_job: null, targets: [], ...values,
  } as Cache;
}

export function provisioning(values: Partial<Provisioning> = {}): Provisioning {
  return {
    own_host: "odin", install_refusal: null, install_agent: null, ssh_key: "/var/lib/x-nix/ssh_key", agent_key_path: "/etc/x-nix-agent/key", media_root_dir: "/var/lib/x-nix/media",
    agent_snippet: "services.x-nix-agent.enable = true;", server_key: null, installs: [], media: [], provisioned_agents: [], ...values,
  };
}
