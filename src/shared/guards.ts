// Checks for JSON that came from elsewhere, such as what an agent's read printed, so a value is typed only once it has
// been looked at. A guard says whether a value is of a type; `fields` reads an object field by field, each falling back
// to a default when it is missing or of another type, so an agent a version older or newer still answers what it can.

// ── Guards ───────────────────────────────────────────────────────────────────

export type Guard<Value> = (value: unknown) => value is Value;

export const is_string: Guard<string> = (value) => typeof value === "string";
export const is_number: Guard<number> = (value): value is number => typeof value === "number" && Number.isFinite(value);
export const is_whole: Guard<number> = (value): value is number => typeof value === "number" && Number.isInteger(value);
export const is_boolean: Guard<boolean> = (value) => typeof value === "boolean";

export function is_record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function nullable<Value>(guard: Guard<Value>): Guard<Value | null> {
  return (value): value is Value | null => value === null || guard(value);
}

export function one_of<const Values extends readonly string[]>(values: Values): Guard<Values[number]> {
  return (value): value is Values[number] => typeof value === "string" && values.includes(value);
}

export function array_of<Value>(guard: Guard<Value>): Guard<Value[]> {
  return (value): value is Value[] => Array.isArray(value) && value.every(guard);
}

export function record_of<Value>(guard: Guard<Value>): Guard<Record<string, Value>> {
  return (value): value is Record<string, Value> => is_record(value) && Object.values(value).every(guard);
}

// ── Decoding ─────────────────────────────────────────────────────────────────

// Reads one field of an object from what it holds.
export type Decode<Value> = (value: unknown) => Value;

// The value when the guard passes it, otherwise the fallback.
export function or<Value>(guard: Guard<Value>, fallback: Value): Decode<Value> {
  return (value) => (guard(value) ? value : fallback);
}

// The items a list holds that `decode` can read, in order, leaving out any it cannot; anything but a list holds none.
export function items<Value>(decode: (value: unknown) => Value | null): Decode<Value[]> {
  return (value) => (Array.isArray(value) ? value.map(decode).filter((item): item is Value => item !== null) : []);
}

// The items of a list that pass the guard.
export function items_passing<Value>(guard: Guard<Value>): Decode<Value[]> {
  return items((value) => (guard(value) ? value : null));
}

// An object read field by field, or null when the value is not an object. Only the fields named are kept.
export function fields<Shape>(value: unknown, decoders: { [Name in keyof Shape]-?: Decode<Shape[Name]> }): Shape | null {
  if (!is_record(value)) return null;
  const decoded: Partial<Shape> = {};
  for (const name of Object.keys(decoders) as (keyof Shape & string)[]) decoded[name] = decoders[name](value[name]);
  // Every field named was read into it above.
  return decoded as Shape;
}

// A strict check of an object: every field named must pass its guard.
export function shape<Shape>(guards: { [Name in keyof Shape]-?: Guard<Shape[Name]> }): Guard<Shape> {
  return (value): value is Shape => is_record(value) && (Object.keys(guards) as (keyof Shape & string)[]).every((name) => guards[name](value[name]));
}
