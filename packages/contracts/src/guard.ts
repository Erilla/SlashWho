/**
 * What the browser checks a response with, in place of zod (#830). A guard is a
 * plain function, so a page pays for the few it needs and nothing else.
 *
 * Every guard checks a value's structure: all that is required is there, of the
 * right kind, in a list as long as the contract asks, and every state is one
 * the page knows. With `exact` it also checks the form of each string, the
 * range of each number, and that there are no keys the contract lacks, which is
 * all that the schema checks.
 */
export type Guard = (value: unknown, exact: boolean) => boolean;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Named by its type, so a field added to or gone from `T` does not compile. */
export function record<T>(fields: {
  readonly [Key in keyof T]-?: Guard;
}): Guard {
  const guards = new Map<string, Guard>(Object.entries<Guard>(fields));
  return (value, exact) => {
    if (!isRecord(value)) return false;
    for (const [key, guard] of guards)
      if (!guard(value[key], exact)) return false;
    return !exact || Object.keys(value).every((key) => guards.has(key));
  };
}

/** One record for each value of `key`, such as a parse's three states. */
export function variant<T, Key extends keyof T & string>(
  key: Key,
  options: Readonly<Record<T[Key] & string, Guard>>
): Guard {
  const guards = new Map(Object.entries<Guard>(options));
  return (value, exact) => {
    if (!isRecord(value)) return false;
    const state = value[key];
    return (
      typeof state === "string" && (guards.get(state)?.(value, exact) ?? false)
    );
  };
}

export function list(item: Guard, minimum = 0): Guard {
  return (value, exact) =>
    Array.isArray(value) &&
    value.length >= minimum &&
    value.every((entry) => item(entry, exact));
}

export function oneOf(...values: readonly unknown[]): Guard {
  const known = new Set(values);
  return (value) => known.has(value);
}

export function nullable(guard: Guard): Guard {
  return (value, exact) => value === null || guard(value, exact);
}

export function optional(guard: Guard): Guard {
  return (value, exact) => value === undefined || guard(value, exact);
}

export const flag: Guard = (value) => typeof value === "boolean";

function string(hasForm: (value: string) => boolean): Guard {
  return (value, exact) =>
    typeof value === "string" && (!exact || hasForm(value));
}

function number(inRange: (value: number) => boolean): Guard {
  return (value, exact) =>
    typeof value === "number" && (!exact || inRange(value));
}

export const text = string((value) => value.length > 0);

export function matching(pattern: RegExp): Guard {
  return string((value) => pattern.test(value));
}

/** Any version, or all zeros, or all `f`s. */
export const uuid = matching(
  /^([\da-fA-F]{8}-[\da-fA-F]{4}-[1-8][\da-fA-F]{3}-[89abAB][\da-fA-F]{3}-[\da-fA-F]{12}|0{8}-0{4}-0{4}-0{4}-0{12}|f{8}-f{4}-f{4}-f{4}-f{12})$/
);

const instantPattern =
  /^\d{4}-\d\d-\d\dT([01]\d|2[0-3]):[0-5]\d:[0-5]\d(\.\d+)?Z$/;

/** An instant in UTC, on a day the calendar has. */
export const instant = string((value) => {
  if (!instantPattern.test(value)) return false;
  // A day past its month's end is read as one in the next month, or not at all.
  const day = value.slice(0, 10);
  const midnight = new Date(`${day}T00:00:00Z`);
  return (
    !Number.isNaN(midnight.getTime()) && midnight.toISOString().startsWith(day)
  );
});

export const url = string((value) => {
  try {
    new URL(value.trim());
    return true;
  } catch {
    return false;
  }
});

export const amount = number((value) => value >= 0);
export const count = number(
  (value) => Number.isSafeInteger(value) && value >= 0
);
export const position = number(
  (value) => Number.isSafeInteger(value) && value > 0
);
export const percentile = number((value) => value >= 0 && value <= 100);
