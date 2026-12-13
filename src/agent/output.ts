// What a long run writes to its `out`: whole lines, with a line printed again and again in a row kept once and counted,
// and everything but marker lines dropped once the file passes its size limit. Only a new line counts as progress, so
// a run stuck printing the same line still goes quiet for the stall watch.

// ── Imports ──────────────────────────────────────────────────────────────────

import { StringDecoder } from "node:string_decoder";

import { mark_start } from "../shared/operations.ts";

// ── Settings ─────────────────────────────────────────────────────────────────

export const output_limit_in_bytes = 256 * 1024 * 1024;

// A line longer than this is written without waiting for its end.
const longest_held_line = 64 * 1024;

// ── Shapes ───────────────────────────────────────────────────────────────────

export interface OutputOptions {
  limit_in_bytes?: number;
  // Called on every line that is not a repeat of the one before it.
  progressed?: () => void;
}

export interface RunOutput {
  write(chunk: Buffer | string): void;
  // Writes the held part of the last line and the count of any repeats still unwritten.
  end(): void;
}

// ── Output ───────────────────────────────────────────────────────────────────

export function run_output(write: (text: string) => void, options: OutputOptions = {}): RunOutput {
  const limit = options.limit_in_bytes ?? output_limit_in_bytes;
  const decoder = new StringDecoder("utf8");
  let held = "";
  let last: string | null = null;
  let repeats = 0;
  let written = 0;
  let over = false;

  const put = (text: string, marker: boolean) => {
    if (over && !marker) return;
    written += Buffer.byteLength(text);
    write(text);
    if (!over && written > limit) {
      over = true;
      write(`Output past ${limit} bytes is dropped from here on; marker lines are still kept\n`);
    }
  };
  const flush_repeats = () => {
    if (repeats === 0) return;
    put(`(the line above was printed ${repeats} more time${repeats === 1 ? "" : "s"})\n`, false);
    repeats = 0;
  };
  const line = (text: string) => {
    const marker = text.startsWith(mark_start);
    if (!marker && text.trim() !== "" && text === last) {
      repeats += 1;
      return;
    }
    flush_repeats();
    last = text;
    options.progressed?.();
    put(`${text}\n`, marker);
  };

  return {
    write: (chunk) => {
      held += typeof chunk === "string" ? chunk : decoder.write(chunk);
      const lines = held.split("\n");
      held = lines.pop()!;
      for (const text of lines) line(text);
      if (held.length > longest_held_line) {
        flush_repeats();
        last = null;
        options.progressed?.();
        put(held, false);
        held = "";
      }
    },
    end: () => {
      held += decoder.end();
      flush_repeats();
      if (held !== "") put(held, held.startsWith(mark_start));
      held = "";
    },
  };
}
