// The value, failing the test when it is missing: for the result of a lookup the test has just arranged to exist,
// such as a list's first entry, where an assertion on a missing value could otherwise pass without checking anything.
export function defined<T>(value: T | null | undefined, what = "value"): T {
  if (value === undefined || value === null) throw new Error(`Expected a ${what}, but there is none`);
  return value;
}
