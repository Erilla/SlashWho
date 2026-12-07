import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { scriptPoolConfig } from "@slashwho/database";
import { expect, it, vi } from "vitest";

import { createScriptPool } from "./lib/database.mts";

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
  // or production cannot be told from a foreign client. Since #868 every
  // script pool goes through `createScriptPool` and every pg-boss through
  // `createScriptQueue`, which also log their dropped connections.
  const unnamed: string[] = [];
  const direct: string[] = [];
  let constructions = 0;
  for (const file of scriptSources(scriptsRoot)) {
    // The helpers themselves are the one place allowed to construct.
    if (file.endsWith(join("lib", "database.mts"))) continue;
    const source = readFileSync(file, "utf8");
    for (const [call] of source.matchAll(
      /new Pool\(|new PgBoss\(|createDatabasePool\(|createDiscoveryQueue\(/g
    ))
      direct.push(`${file}: ${call}`);
    for (const [call] of source.matchAll(
      /createScriptPool\([^)]*|createScriptQueue\([^)]*/g
    )) {
      constructions += 1;
      if (
        call.startsWith("createScriptPool(") &&
        !/(scriptPoolConfig|replayPoolConfig)\(/.test(call)
      )
        unnamed.push(`${file}: ${call}`);
    }
  }
  // Guard against a vacuous pass: a broken path or pattern finds nothing.
  expect(constructions).toBeGreaterThanOrEqual(8);
  expect(direct).toEqual([]);
  expect(unnamed).toEqual([]);
});

it("logs a script pool's dropped idle connection with closed fields (#868)", async () => {
  // Break caught: a script pool with no `error` listener ends an ops run on
  // a Postgres blip with an uncaught exception naming nothing.
  const logger = { warn: vi.fn() };
  const pool = createScriptPool(scriptPoolConfig("postgres://db"), logger);
  try {
    expect(() =>
      pool.emit(
        "error",
        Object.assign(new Error("terminated: postgres://ops:hunter2@db"), {
          code: "57P01"
        })
      )
    ).not.toThrow();
  } finally {
    await pool.end();
  }
  expect(logger.warn).toHaveBeenCalledExactlyOnceWith({
    event: "db_pool_error",
    applicationName: "slashwho-script",
    errorName: "Error",
    errorCode: "57P01"
  });
});
