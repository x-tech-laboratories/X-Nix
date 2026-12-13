import { describe, expect, it } from "vitest";

import { parse_products } from "../src/server/builds.ts";
import { parse_boot } from "../src/server/nixos/boot.ts";
import { parse_gc_probe } from "../src/server/nixos/garbage.ts";
import { parse_probe } from "../src/server/nixos/probe.ts";
import { parse_generations } from "../src/server/nixos/switch.ts";

// What an agent answers is read field by field, so a broken or differently shaped answer gives defaults, never values of
// the wrong type.
describe("an agent's answers", () => {
  it("read a probe's fields of the wrong type as unknown, and drop what is not text from its parts", () => {
    expect(parse_probe(JSON.stringify({ hostname: "orbit", current: 7, generation: "12", booted_parts: ["kernel", 3], extra: true }))).toEqual({
      hostname: "orbit", current: null, booted: null, switched_epoch: null, profile_created_epoch: null, generation: null, version: null,
      booted_parts: ["kernel"], current_parts: [],
    });
    expect(parse_probe("[1, 2]")).toBeNull();
    expect(parse_probe("not json")).toBeNull();
  });

  it("keep the store's readable profiles and text, and read the rest as empty", () => {
    const fields = parse_gc_probe(JSON.stringify({ size_bytes: 10, svc_state: null, profiles: [{ path: "/nix/var/nix/profiles/system", count: 3 }, { count: 1 }, "x"] }));
    expect(fields?.size_bytes).toBe(10);
    expect(fields?.svc_state).toBe("");
    expect(fields?.profiles).toEqual([{ path: "/nix/var/nix/profiles/system", generation: null, count: 3, oldest_epoch: null }]);
  });

  it("read no boot loader X-Nix does not know, and only well-formed entries of one it does", () => {
    expect(parse_boot(JSON.stringify({ loader: "lilo", entries: [] }))).toBeNull();
    expect(parse_boot(JSON.stringify({ loader: "grub", entries: [{ id: "a", title: "A", default: true, next: false }, { id: 2 }], default: "a", next: 4, reboot_tool: "grub2-reboot" })))
      .toEqual({ loader: "grub", entries: [{ id: "a", title: "A", default: true, next: false }], default: "a", next: null, reboot_tool: "grub2-reboot" });
  });

  it("keep only generations with a number and a path, newest first, and only well-formed build products", () => {
    const generations = parse_generations(JSON.stringify([{ generation: 1, path: "/nix/store/a" }, { generation: "2", path: "/nix/store/b" }, { generation: 3, path: "/nix/store/c", current: true }]));
    expect(generations.map((generation) => [generation.generation, generation.current])).toEqual([[3, true], [1, false]]);
    expect(parse_products(JSON.stringify([{ type: "file", subtype: "iso", path: "/p", name: "a.iso", size_bytes: 3 }, { type: "file" }]))).toHaveLength(1);
    expect(parse_products("{}")).toEqual([]);
  });
});
