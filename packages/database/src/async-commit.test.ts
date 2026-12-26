import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { expect, it } from "vitest";

const root = resolve(import.meta.dirname, "../../..");

function sources(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory())
      return /^(node_modules|dist|\..*)$/.test(entry.name) ? [] : sources(path);
    return /\.(m?tsx?|sql)$/.test(entry.name) &&
      !/\.test\.m?tsx?$/.test(entry.name)
      ? [path]
      : [];
  });
}

const named = (path: string) => relative(root, path).replaceAll("\\", "/");
const files = ["packages", "apps", "scripts"]
  .flatMap((directory) => sources(join(root, directory)))
  .map((path) => ({ name: named(path), text: readFileSync(path, "utf8") }));

it("lists every write that commits without waiting for the disk (#1029)", () => {
  // Adding one is a decision: a database crash can forget the last moments of
  // it. Never a publication, an account, key, session or suppression write, or
  // anything another system is told of afterwards. Say at the write what its
  // loss costs, then add it here and to async-commit.test.ts in
  // tests/integration.
  const writes = files.flatMap(({ name, text }) =>
    [...text.matchAll(/\$\{commitWithoutWaiting\}/g)].map((use) => {
      const method = [
        ...text.slice(0, use.index).matchAll(/^ +async (\w+)\(/gm)
      ].at(-1)?.[1];
      return `${name.replace("packages/database/src/", "")} ${method}`;
    })
  );
  expect(writes.sort()).toEqual([
    "discovery-cycle-costs.ts record",
    "discovery-runs.ts markCompletionSeen",
    "discovery-runs.ts reserve",
    "evidence/repository.ts markRaiderIoTierReads",
    "evidence/repository.ts markTerminalTiers",
    "evidence/repository.ts openRunCost",
    "evidence/repository.ts recordEmptyAttendanceSearches",
    "evidence/repository.ts recordPhaseTransitions",
    "fingerprint-delivery.ts markDispatched",
    "fingerprint-sweeps.ts markDispatched",
    "fingerprint-sweeps.ts recordRequest",
    "web-request-timings.ts record"
  ]);
});

it("changes the setting nowhere else", () => {
  expect(
    files
      .filter(({ text }) => text.includes("synchronous_commit"))
      .map(({ name }) => name)
      .sort()
  ).toEqual([
    "packages/database/drizzle/0083_reserve_read_slot_async_commit.sql",
    "packages/database/src/sql.ts"
  ]);
});
