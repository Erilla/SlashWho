import { Client } from "pg";
import { afterAll, afterEach } from "vitest";

/**
 * Fails any integration test that gives a PostgreSQL client a query while an
 * earlier one on it is still running (#1074). pg 8 queues the second query and
 * pg 9 will not. pg's own warning is no guard: it needs a third query, and
 * Node prints it once per process.
 *
 * Loaded through `setupFiles`, so it covers every client of every test file,
 * pg-boss's included. It records rather than throws, because code under test
 * may catch what a query throws.
 */

// pg's public `activeQuery` and `queryQueue` are themselves deprecated.
// overlapping-queries.test.ts fails if a pg release renames these.
type ClientState = Readonly<{
  _activeQuery: unknown;
  _queryQueue: readonly unknown[];
}>;

const overlaps: Error[] = [];

/** The overlaps recorded since the last call, which are then forgotten. */
export function takeOverlappingQueries(): readonly Error[] {
  return overlaps.splice(0);
}

const query = Client.prototype.query as (...args: unknown[]) => unknown;

Client.prototype.query = function (this: Client, ...args: unknown[]) {
  const { _activeQuery, _queryQueue } = this as unknown as ClientState;
  if (_activeQuery || _queryQueue.length > 0)
    overlaps.push(
      new Error("client.query() was called while its client was still busy")
    );
  return query.apply(this, args);
} as typeof Client.prototype.query;

function failOnOverlap(): void {
  const found = takeOverlappingQueries();
  if (found.length > 0)
    throw new AggregateError(
      found,
      `${found.length} overlapping client.query() call(s); await each query on a client before the next`
    );
}

afterEach(failOnOverlap);
// For what a file's own beforeAll and afterAll hooks run.
afterAll(failOnOverlap);
