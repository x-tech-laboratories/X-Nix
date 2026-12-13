// What an agent's reads answer, as JSON on the run's stdout, shared by the agent that gathers it and the server.

import { fields, is_boolean, is_number, is_record, is_string, is_whole, items, items_passing, nullable, one_of, or, shape, type Decode } from "./guards.ts";

// ── Probe ────────────────────────────────────────────────────────────────────

// The parts of a system closure whose change means the new one is only fully live after a reboot.
export const boot_parts = ["initrd", "kernel", "kernel-modules", "systemd"] as const;

export interface ProbeFields {
  hostname: string | null;
  current: string | null;
  booted: string | null;
  switched_epoch: number | null;
  // When the running generation's profile link was made.
  profile_created_epoch: number | null;
  generation: number | null;
  version: string | null;
  booted_parts: string[];
  current_parts: string[];
}

// The generation number of a `system-210-link` profile link.
export function generation_of(profile_link: string): number | null {
  const name = profile_link.split("/").pop() ?? "";
  const match = /^system-(\d+)-link$/.exec(name);
  return match ? Number(match[1]) : null;
}

// ── Store ────────────────────────────────────────────────────────────────────

export interface Profile {
  path: string;
  // The generation the profile points at.
  generation: number | null;
  count: number;
  oldest_epoch: number | null;
}

export interface GcFields {
  hostname: string | null;
  // The store's filesystem, in bytes; null when it could not be read.
  size_bytes: number | null;
  used_bytes: number | null;
  avail_bytes: number | null;
  paths: number | null;
  roots: number | null;
  svc_state: string;
  svc_result: string;
  svc_exit: string;
  timer_load: string;
  timer_state: string;
  timer_next: string;
  // The journal's last summary, outcome and error lines of the collection unit, as `journalctl -o short-unix` prints them.
  summary: string;
  outcome: string;
  error: string;
  profiles: Profile[];
}

// ── Boot ─────────────────────────────────────────────────────────────────────

export type Loader = "systemd-boot" | "grub" | "efi" | "none";

export interface BootEntry {
  id: string;
  title: string;
  default: boolean;
  next: boolean;
}

export interface Boot {
  loader: Loader;
  entries: BootEntry[];
  default: string | null;
  next: string | null;
  // grub-reboot or grub2-reboot, for GRUB.
  reboot_tool?: string;
}

// ── Generations ──────────────────────────────────────────────────────────────

// One generation of the system profile.
export interface Generation {
  generation: number;
  created_epoch: number | null;
  path: string;
  version: string | null;
  current: boolean;
  booted: boolean;
  // Whether the system profile points at it, so it is the default boot entry.
  profile: boolean;
}

// ── Products ─────────────────────────────────────────────────────────────────

export interface BuildProduct {
  type: string;
  subtype: string;
  path: string;
  name: string;
  // Null when it is not a regular file inside the store path, so it cannot be downloaded.
  size_bytes: number | null;
}

// A product's real path and size.
export interface LocatedFile {
  path: string;
  size: number;
}

// ── Reading ──────────────────────────────────────────────────────────────────

// The longest line of an agent's output a pattern is run on; a longer line is no line a parser looks for, so it is skipped.
export const max_parsed_line_length = 4096;

// The text when it is a line short enough to run a pattern on, otherwise null.
export function parsable_line(text: unknown): string | null {
  return typeof text === "string" && text.length <= max_parsed_line_length ? text : null;
}

// What a read printed, as JSON read by `decode`, or null when it printed none or `decode` cannot read it.
export function read_facts<Shape>(stdout: string, decode: (value: unknown) => Shape | null): Shape | null {
  let value: unknown;
  try {
    value = JSON.parse(stdout);
  } catch {
    // Output that is not JSON holds no facts.
    return null;
  }
  return decode(value);
}

// ── Decoders ─────────────────────────────────────────────────────────────────

// Each reads what an agent answered, its fields checked, so an older or newer agent's answer, or a broken one, gives
// defaults where it differs rather than values of the wrong type.

const text_or_null = or(nullable(is_string), null);
const number_or_null = or(nullable(is_number), null);
const whole_or_null = or(nullable(is_whole), null);
const text_or_empty = or(is_string, "");

export function decode_probe(value: unknown): ProbeFields | null {
  return fields<ProbeFields>(value, {
    hostname: text_or_null, current: text_or_null, booted: text_or_null, switched_epoch: number_or_null, profile_created_epoch: number_or_null,
    generation: whole_or_null, version: text_or_null, booted_parts: items_passing(is_string), current_parts: items_passing(is_string),
  });
}

function decode_profile(value: unknown): Profile | null {
  const profile = fields<Profile>(value, { path: text_or_empty, generation: whole_or_null, count: or(is_whole, 0), oldest_epoch: number_or_null });
  return profile === null || profile.path === "" ? null : profile;
}

export function decode_gc(value: unknown): GcFields | null {
  return fields<GcFields>(value, {
    hostname: text_or_null, size_bytes: number_or_null, used_bytes: number_or_null, avail_bytes: number_or_null, paths: number_or_null,
    roots: number_or_null, svc_state: text_or_empty, svc_result: text_or_empty, svc_exit: text_or_empty, timer_load: text_or_empty,
    timer_state: text_or_empty, timer_next: text_or_empty, summary: text_or_empty, outcome: text_or_empty, error: text_or_empty,
    profiles: items(decode_profile),
  });
}

const loaders = ["systemd-boot", "grub", "efi", "none"] as const satisfies readonly Loader[];
const is_boot_entry = shape<BootEntry>({ id: is_string, title: is_string, default: is_boolean, next: is_boolean });

// A boot loader read, or null for an answer that names no loader X-Nix knows.
export function decode_boot(value: unknown): Boot | null {
  if (!is_record(value) || !one_of(loaders)(value.loader)) return null;
  const boot: Boot = {
    loader: value.loader, entries: items_passing(is_boot_entry)(value.entries), default: text_or_null(value.default), next: text_or_null(value.next),
  };
  if (is_string(value.reboot_tool)) boot.reboot_tool = value.reboot_tool;
  return boot;
}

function decode_generation(value: unknown): Generation | null {
  const generation = fields<Generation>(value, {
    generation: or(is_whole, -1), created_epoch: number_or_null, path: text_or_empty, version: text_or_null,
    current: or(is_boolean, false), booted: or(is_boolean, false), profile: or(is_boolean, false),
  });
  // A generation is known by its number and its system's path.
  return generation === null || generation.generation < 0 || generation.path === "" ? null : generation;
}

export const decode_generations: Decode<Generation[]> = items(decode_generation);

export const is_build_product = shape<BuildProduct>({ type: is_string, subtype: is_string, path: is_string, name: is_string, size_bytes: nullable(is_number) });
export const decode_build_products: Decode<BuildProduct[]> = items_passing(is_build_product);

const is_located_file = shape<LocatedFile>({ path: is_string, size: is_number });

export function decode_located_file(value: unknown): LocatedFile | null {
  return is_located_file(value) ? value : null;
}
