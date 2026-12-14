// X-App's test preset, with X-Nix's coverage floor, which only rises.

import { defineConfig, mergeConfig } from "vitest/config";
import { vitest_config } from "@x-tech-laboratories/x-app/config/vitest";

export default mergeConfig(
  vitest_config(),
  defineConfig({
    test: {
      // The tests never read the declarations of the machine they run on.
      env: { X_NIX_AGENT_HOST_FILE: "/nonexistent/x-nix-agent-host.json" },
      // Each test file keeps its temporary folders and its switches' folders in a folder of its own, never the shared /tmp.
      setupFiles: ["tests/helpers/temporary_folders.ts"],
      coverage: {
        thresholds: {
          autoUpdate: (new_threshold) => Math.floor(new_threshold),
          lines: 94,
          statements: 91,
          functions: 89,
          branches: 86,
        },
      },
    },
  }),
);
