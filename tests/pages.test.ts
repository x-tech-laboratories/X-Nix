import { isValidElement, Suspense, type ReactElement } from "react";
import { describe, expect, it, vi } from "vitest";

import { nix_pages } from "../src/web/pages.tsx";

const page = (id: string) => nix_pages.pages.find((each) => each.id === id)!;

describe("the page table", () => {
  it("draws every page but the overview under a skeleton while its view's code loads", () => {
    for (const { id, view } of nix_pages.pages) {
      const drawn = view(["orbit"]) as ReactElement;
      expect(isValidElement(drawn)).toBe(true);
      expect(drawn.type === Suspense).toBe(id !== "overview");
    }
  });

  it("titles a host's tabs and closures without loading the Hosts views", () => {
    vi.stubGlobal("location", { hash: "#/hosts/orbit/closure?which=target" });
    try {
      expect(page("hosts").title!(["orbit", "closure"])).toBe("The flake's closure · orbit");
      expect(page("hosts").title!(["orbit", "store"])).toBe("Store · orbit");
      expect(page("hosts").title!(["orbit"])).toBe("orbit");
      expect(page("hosts").title!([])).toBeNull();
      expect(page("boot").title!(["orbit"])).toBe("Boot · orbit");
      expect(page("jobs").title!(["12"])).toBe("Job 12");
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
