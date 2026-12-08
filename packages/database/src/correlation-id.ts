const uuidPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The request correlation id a new run records (#866), or null. The column is
 * a uuid, and the id is always the server's own `randomUUID()`; anything else
 * is written as null rather than failing the reservation on a cast error.
 */
export function runCorrelationId(
  value: string | null | undefined
): string | null {
  return typeof value === "string" && uuidPattern.test(value) ? value : null;
}
