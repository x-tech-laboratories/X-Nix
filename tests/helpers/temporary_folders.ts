// Gives each test file a temporary folder of its own, removed once the file's tests end: the file's temporary
// folders, and those of the programs it runs, go in it (TMPDIR), and so do its switches' folders and gates, as the
// agent keeps them in its state directory rather than the shared /tmp they fall back to.
//
// A switch sweeps its switches' folder for stale files each time it takes its gate. In the shared /tmp, which every
// other test file makes folders in at the same time, and where folders a test left grew it to thousands of entries,
// one sweep took up to seconds when the whole suite ran, so the switch tests ran past their time.

import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll } from "vitest";

import { switch_folders_variable } from "../../src/shared/operations.ts";

const parent = mkdtempSync(join(tmpdir(), "x-nix-test-"));
process.env.TMPDIR = parent;
process.env[switch_folders_variable] = join(parent, "switches");
mkdirSync(join(parent, "switches"), { mode: 0o700 });

afterAll(() => rmSync(parent, { recursive: true, force: true }));
