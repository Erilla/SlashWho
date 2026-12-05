import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { expect, it } from "vitest";

const scriptsRoot = fileURLToPath(new URL(".", import.meta.url));

function scriptSources(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return scriptSources(path);
    return entry.name.endsWith(".mts") && !entry.name.endsWith(".test.mts")
      ? [path]
      : [];
  });
}

it("names every pool and pg-boss an operator script opens (#897)", () => {
  // Break caught: a script building `new Pool({ connectionString })` shows a
  // blank application_name in pg_stat_activity, so an ops run against test
  // or production cannot be told from a foreign client.
  const unnamed: string[] = [];
  let constructions = 0;
  for (const file of scriptSources(scriptsRoot)) {
    const source = readFileSync(file, "utf8");
    for (const [call] of source.matchAll(
      /new Pool\([^)]*|createDiscoveryQueue\([^)]*/g
    )) {
      constructions += 1;
      if (
        !/(scriptPoolConfig|replayPoolConfig|scriptQueueOptions)\(/.test(call)
      )
        unnamed.push(`${file}: ${call}`);
    }
  }
  // Guard against a vacuous pass: a broken path or pattern finds nothing.
  expect(constructions).toBeGreaterThanOrEqual(8);
  expect(unnamed).toEqual([]);
});
