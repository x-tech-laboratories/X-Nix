// Small text helpers the server, the agent and the page share.

// The text without surrounding white space, cut to at most `length` characters.
export function clip(text: string, length: number): string {
  return text.trim().slice(0, length);
}

// The escape sequences nix colours its output with, built from the escape character so no control character is written.
const colour_pattern = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g");

export function strip_colours(text: string): string {
  return text.replaceAll(colour_pattern, "");
}

// A store path's name without its hash, such as `glibc-2.40`.
export function store_path_name(path: string): string {
  const base = path.split("/").pop() ?? path;
  return /^[0-9a-z]{32}-/.test(base) ? base.slice(33) : base;
}

// The value when it is a finite number, otherwise null.
export function finite_number(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

// The output's last line that is not blank and that `keep` keeps, trimmed, or null when there is none.
export function last_output_line(output: string, keep: (line: string) => boolean = () => true): string | null {
  return output.split("\n").map((line) => line.trim()).filter((line) => line !== "" && keep(line)).pop() ?? null;
}
