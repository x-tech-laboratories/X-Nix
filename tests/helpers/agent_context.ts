// An agent operation's context for the tests, whose programs answer from a function rather than running.

import type { Context, ProgramOptions, ProgramResult, RunProgram } from "../../src/agent/programs.ts";

export interface FakeContextOptions {
  // Whether commands are logged, so a program run with echo prints its command line first.
  log?: boolean;
  // Whether a program's answer is written to the output as a real one shows it; off, programs print nothing.
  shows?: boolean;
}

// A context whose programs answer what `answer` says, exiting 0 with no output by default; `ran` lists each argv run,
// and `output` what the operation wrote.
export function fake_context(answer: (argv: string[], options: ProgramOptions) => Partial<ProgramResult> = () => ({}), options: FakeContextOptions = {}) {
  const { log = true, shows = true } = options;
  const ran: string[][] = [];
  let output = "";
  const sink = { write: (chunk: Buffer | string) => void (output += chunk.toString()) };
  const showing = (use: string | undefined) => shows && (use === undefined || use === "show" || use === "both");
  const program: RunProgram = async (context, argv, program_options = {}) => {
    ran.push(argv);
    if (program_options.echo && context.log) context.out.write(`$ ${argv.join(" ")}\n`);
    const result = { exit_code: 0, stdout: "", stderr: "", ...answer(argv, program_options) };
    if (showing(program_options.stdout)) context.out.write(result.stdout);
    if (showing(program_options.stderr)) context.err.write(result.stderr);
    return result;
  };
  const context: Context = { out: sink, err: sink, signal: new AbortController().signal, own_groups: false, log, stdin: null, program };
  return { context, ran, output: () => output };
}
