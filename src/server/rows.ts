// Reads the store's SQLite rows into typed values once, where they come out of the database: each table has a decoder
// naming every column's kind, so a row whose column holds something else fails there with the table and column named,
// rather than as a wrong value somewhere later. JSON kept in a column is parsed here too, and a document that does not
// parse falls back to none, with a warning, so one corrupt document cannot stop the server.

// ── Columns ──────────────────────────────────────────────────────────────────

// Reads one column's value, throwing when it is not of the column's kind.
export type Column<Value> = (value: unknown) => Value;

class ColumnError extends Error {}

export const integer: Column<number> = (value) => {
  if (typeof value === "number" && Number.isInteger(value)) return value;
  if (typeof value === "bigint") return Number(value);
  throw new ColumnError(`is ${describe(value)}, not a whole number`);
};

export const real: Column<number> = (value) => {
  if (typeof value === "number") return value;
  if (typeof value === "bigint") return Number(value);
  throw new ColumnError(`is ${describe(value)}, not a number`);
};

export const text: Column<string> = (value) => {
  if (typeof value === "string") return value;
  throw new ColumnError(`is ${describe(value)}, not text`);
};

// SQLite keeps a flag as 0 or 1.
export const flag: Column<boolean> = (value) => {
  if (value === 0 || value === 1) return value === 1;
  throw new ColumnError(`is ${describe(value)}, not 0 or 1`);
};

export function nullable<Value>(column: Column<Value>): Column<Value | null> {
  return (value) => (value === null ? null : column(value));
}

export function one_of<const Values extends readonly string[]>(values: Values): Column<Values[number]> {
  return (value) => {
    if (typeof value === "string" && values.includes(value)) return value;
    throw new ColumnError(`is ${describe(value)}, not one of ${values.join(", ")}`);
  };
}

// A column holding JSON, parsed and checked by `check`; a document that does not parse or that `check` refuses reads as
// `fallback`, and `warn` is told which.
export function json<Value>(check: (parsed: unknown) => parsed is Value, fallback: Value, warn: (message: string) => void = console_warning): Column<Value> {
  return (value) => {
    const parsed = parse_json(text(value), warn);
    if (parsed !== undefined && check(parsed)) return parsed;
    if (parsed !== undefined) warn(`A stored document is not of the shape expected, so it is read as ${JSON.stringify(fallback)}`);
    return fallback;
  };
}

function describe(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "string") return `the text ${JSON.stringify(value.slice(0, 40))}`;
  return typeof value === "object" ? "an object" : `${typeof value} ${String(value)}`;
}

function console_warning(message: string): void {
  console.warn(message);
}

// ── Documents ────────────────────────────────────────────────────────────────

// The JSON text parsed, or undefined, with a warning, when it does not parse.
export function parse_json(source: string, warn: (message: string) => void = console_warning): unknown {
  try {
    return JSON.parse(source) as unknown;
  } catch (error) {
    warn(`A stored document is not JSON, so it is read as missing: ${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
}

export function is_record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// A JSON document kept whole, such as a deployment's evaluation or a fleet run, or null when none is kept or the one
// kept is not a JSON object. Its shape past that is the owner's, which wrote it.
export function stored_document<Shape>(source: string | null | undefined, warn: (message: string) => void = console_warning): Shape | null {
  if (source === null || source === undefined || source === "") return null;
  const parsed = parse_json(source, warn);
  if (parsed === undefined) return null;
  if (!is_record(parsed)) {
    warn("A stored document is not a JSON object, so it is read as missing");
    return null;
  }
  // The owner that wrote the document is the one that reads it back, so its shape is the one asked for.
  return parsed as Shape;
}

// ── Rows ─────────────────────────────────────────────────────────────────────

export interface RowDecoder<Row> {
  one(row: unknown): Row | null;
  all(rows: readonly unknown[]): Row[];
}

// The decoder of a table's rows from the kind of each column, throwing for a row a column of which holds something else.
export function row_decoder<Row>(table: string, columns: { [Name in keyof Row]-?: Column<Row[Name]> }): RowDecoder<Row> {
  const names = Object.keys(columns) as (keyof Row & string)[];
  const decode = (row: unknown): Row => {
    if (!is_record(row)) throw new Error(`A row of ${table} is not a row`);
    const decoded: Partial<Row> = {};
    for (const name of names) {
      try {
        decoded[name] = columns[name](row[name]);
      } catch (error) {
        if (!(error instanceof ColumnError)) throw error;
        throw new Error(`The ${name} of ${table} row ${String(row.id ?? row[names[0] ?? ""] ?? "?")} ${error.message}`, { cause: error });
      }
    }
    // Every column was read into it above.
    return decoded as Row;
  };
  return { one: (row) => (row === undefined ? null : decode(row)), all: (rows) => rows.map(decode) };
}
