import { describe, expect, it } from "vitest";

import { before, group, split_once } from "../src/shared/text.ts";
import { defined } from "./helpers/defined.ts";

describe("text helpers", () => {
  it("split at the first separator only, with an empty rest when it is not there", () => {
    expect(split_once("github:owner/repo?ref=main&x=a?b", "?")).toEqual(["github:owner/repo", "ref=main&x=a?b"]);
    expect(split_once("/etc/nixos", "?")).toEqual(["/etc/nixos", ""]);
    expect(split_once("a\r\nb\r\nc", "\r\n")).toEqual(["a", "b\r\nc"]);
    expect(before("session=abc; Path=/", ";")).toBe("session=abc");
    expect(before("", ";")).toBe("");
  });

  it("answer a capture group that took part in the match, and throw for one that did not", () => {
    const match = defined(/^(\w+)(?:-(\d+))?$/.exec("glibc"));
    expect(group(match, 1)).toBe("glibc");
    expect(() => group(match, 2)).toThrow("Capture group 2 of glibc took no part in the match");
  });
});
