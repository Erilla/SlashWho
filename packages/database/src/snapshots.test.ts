import { describe, expect, it } from "vitest";

import { loadSnapshots } from "./snapshots";
import type { Queryable } from "./sql";

const ids = [
  "10000000-0000-4000-8000-000000000001",
  "10000000-0000-4000-8000-000000000002"
];

/** Fails when a query starts before the last one has answered, as pg warns. */
function serialClient(rowsOf: (statement: string) => unknown[]) {
  let busy = false;
  const parameters: unknown[] = [];
  const query = async (statement: string, values: unknown) => {
    if (busy) throw new Error("overlapping_client_query");
    busy = true;
    parameters.push(values);
    await new Promise((resolve) => setImmediate(resolve));
    busy = false;
    return { rows: rowsOf(statement) };
  };
  return { client: { query } as unknown as Queryable, parameters };
}

describe("loadSnapshots (#821)", () => {
  it("sends two statements in turn, each with the ids as one array", async () => {
    // Break caught: a statement per snapshot, or the two sent at once on a
    // client that runs only one.
    const { client, parameters } = serialClient((statement) =>
      statement.includes("FROM snapshot_characters")
        ? []
        : ids.map((id) => ({ id }))
    );

    const loaded = await loadSnapshots(client, ids);

    expect(loaded.map((snapshot) => snapshot.id)).toEqual(ids);
    expect(parameters).toEqual([[ids], [ids]]);
  });

  it("does not ask for members when no snapshot is found, or none is wanted", async () => {
    const { client, parameters } = serialClient(() => []);

    expect(await loadSnapshots(client, ids)).toEqual([]);
    expect(parameters).toHaveLength(1);
    expect(await loadSnapshots(client, [])).toEqual([]);
    expect(parameters).toHaveLength(1);
  });
});
