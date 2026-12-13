import { describe, expect, it } from "vitest";

import { run_output } from "../src/agent/output.ts";

function capture(limit_in_bytes?: number) {
  let text = "";
  let progress = 0;
  const output = run_output((chunk) => (text += chunk), { limit_in_bytes, progressed: () => (progress += 1) });
  return { output, text: () => text, progress: () => progress };
}

describe("run output", () => {
  it("keeps a line printed again and again once, counts the repeats, and only a new line is progress", () => {
    const run = capture();
    const waiting = "waiting for another Nix process to finish fetching input 'github:owner/repo'...\n";
    run.output.write("building\n");
    for (let i = 0; i < 1000; i++) run.output.write(waiting);
    expect(run.progress()).toBe(2);
    run.output.write("done\n");
    run.output.end();
    expect(run.text()).toBe(`building\n${waiting}(the line above was printed 999 more times)\ndone\n`);
    expect(run.progress()).toBe(3);
  });

  it("joins lines split across chunks and keeps repeated blank lines and marker lines", () => {
    const run = capture();
    run.output.write("par");
    run.output.write("tial\n\n\n@@x-nix-cache a\n@@x-nix-cache a\n");
    run.output.write("tail");
    run.output.end();
    expect(run.text()).toBe("partial\n\n\n@@x-nix-cache a\n@@x-nix-cache a\ntail");
  });

  it("drops everything but marker lines once past its limit", () => {
    const run = capture(20);
    run.output.write("0123456789\nabcdefghij\nlost\n@@x-nix-cache kept\n");
    run.output.end();
    expect(run.text()).toBe("0123456789\nabcdefghij\nOutput past 20 bytes is dropped from here on; marker lines are still kept\n@@x-nix-cache kept\n");
  });
});
