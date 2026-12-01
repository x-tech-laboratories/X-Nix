// X-App's test preset, with X-Nix's coverage floor, which only rises.

import { defineConfig, mergeConfig } from "vitest/config";
import { vitest_config } from "@x-tech-laboratories/x-app/config/vitest";

export default mergeConfig(
  vitest_config(),
  defineConfig({
    test: {
      // The tests never read the declarations of the machine they run on.
      env: { X_NIX_AGENT_HOST_FILE: "/nonexistent/x-nix-agent-host.json" },
      coverage: {
        thresholds: {
          autoUpdate: (new_threshold) => Math.floor(new_threshold),
          lines: 76,
          statements: 73,
          functions: 61,
          branches: 68,
        },
      },
    },
  }),
);
