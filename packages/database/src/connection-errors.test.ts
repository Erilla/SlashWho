import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import { Pool } from "pg";
import { describe, expect, it, vi } from "vitest";

import {
  attachPoolErrorListener,
  createDatabasePool,
  queueErrorCause,
  queueWarningType
} from "./connection-errors";
import { createExhaustionAwarePool } from "./pool-exhaustion";

/** What pg emits for an idle client whose server went away. */
function droppedConnection(): Error {
  return Object.assign(
    new Error(
      "Connection terminated unexpectedly: postgres://slashwho:hunter2@db.internal:5432/slashwho"
    ),
    { code: "57P01" }
  );
}

describe("pool error listener (#868)", () => {
  it("throws an unheard pool error, which is what ended the worker", () => {
    // The premise: an `error` event with no listener is thrown, and from
    // pg-pool's idle-client callback that is an uncaught exception.
    const pool = new Pool();
    expect(() => pool.emit("error", droppedConnection())).toThrow();
    void pool.end();
  });

  it("reports a dropped idle connection without throwing", async () => {
    // Break caught: a pool built without a listener turns a Postgres restart
    // into an uncaught exception that exits the worker mid-job.
    const onError = vi.fn();
    const pool = createDatabasePool({ max: 1 }, onError);
    const error = droppedConnection();
    expect(() => pool.emit("error", error)).not.toThrow();
    expect(onError).toHaveBeenCalledExactlyOnceWith(error);
    await pool.end();
  });

  it("attaches the listener to the exhaustion-aware pool too", async () => {
    // Break caught: the web's pool is built by its own factory; one that
    // skipped the listener would still throw on a dropped connection.
    const onError = vi.fn();
    const pool = createExhaustionAwarePool({ max: 1 }, { onError });
    expect(pool.listenerCount("error")).toBe(1);
    expect(() => pool.emit("error", droppedConnection())).not.toThrow();
    expect(onError).toHaveBeenCalledOnce();
    await pool.end();
  });

  it("contains a reporter that throws", async () => {
    // Break caught: a logger failing inside the listener would re-raise the
    // very exception the listener is there to stop.
    const pool = attachPoolErrorListener(new Pool(), () => {
      throw new Error("logger_failed");
    });
    expect(() => pool.emit("error", droppedConnection())).not.toThrow();
    await pool.end();
  });
});

describe("pg-boss warning types (#868)", () => {
  it("names each warning pg-boss 12 sends by a closed type", () => {
    // Break caught: a slow-query warning's data carries the SQL and its
    // values, so the record may carry only a label, and an unknown message
    // must not pass through as one.
    expect(
      queueWarningType({
        message:
          "Warning: slow query. Your queues and/or database server should be reviewed",
        data: { elapsed: 31, sql: "SELECT", values: ["Ryii"] }
      })
    ).toBe("slow_query");
    expect(
      queueWarningType({
        message: "Warning: large queue backlog. Your queue should be reviewed"
      })
    ).toBe("queue_backlog");
    expect(
      queueWarningType({
        message:
          "Warning: Clock skew between this instance and the database server."
      })
    ).toBe("clock_skew");
    expect(
      queueWarningType({
        message:
          "Failed to start LISTEN/NOTIFY listener. Continuing with polling only."
      })
    ).toBe("listen_notify_unavailable");
    expect(
      queueWarningType({
        message:
          "YugabyteDB detected: set backend: 'yugabytedb' for compatibility."
      })
    ).toBe("backend_profile");
    expect(queueWarningType({ message: "Ryii-Draenor did something" })).toBe(
      "other"
    );
    expect(queueWarningType(undefined)).toBe("other");
  });
});

describe("pg-boss error causes (#868)", () => {
  it("rebuilds a spread error with only its driver code", () => {
    // Break caught: pg-boss spreads a worker's fetch error into a plain
    // object, which would log as errorName "object" with no SQLSTATE.
    const spread = {
      ...droppedConnection(),
      message: droppedConnection().message,
      queue: "discover-character"
    };
    const cause = queueErrorCause(spread);
    expect(cause).toBeInstanceOf(Error);
    expect(cause).toMatchObject({ name: "PgBossError", code: "57P01" });
    expect(JSON.stringify(cause)).not.toContain("hunter2");
    expect((cause as Error).message).toBe("pg_boss_error");
  });

  it("passes an Error through unchanged", () => {
    const error = droppedConnection();
    expect(queueErrorCause(error)).toBe(error);
  });
});

const repositoryRoot = fileURLToPath(new URL("../../../", import.meta.url));

function productionSources(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory())
      return ["node_modules", ".next", "dist"].includes(entry.name)
        ? []
        : productionSources(path);
    return /\.(ts|tsx|mts)$/.test(entry.name) &&
      !/\.test\.(ts|tsx|mts)$/.test(entry.name)
      ? [path]
      : [];
  });
}

it("builds every production pool and pg-boss through a listening factory (#868)", () => {
  // Break caught: a pool or pg-boss constructed directly has no `error`
  // listener, so a dropped idle connection is an uncaught exception again.
  // Only the factories may construct them; they always attach the listener.
  const allowed = new Set([
    "packages/database/src/connection-errors.ts",
    "packages/database/src/pool-exhaustion.ts",
    "packages/database/src/queue.ts"
  ]);
  const roots = ["apps", "packages", "scripts"].map((root) =>
    join(repositoryRoot, root)
  );
  const files = roots.flatMap(productionSources);
  // Guard against a vacuous pass: a wrong root finds nothing.
  expect(files.length).toBeGreaterThan(100);
  const direct = files.flatMap((file) => {
    const path = relative(repositoryRoot, file).replaceAll("\\", "/");
    if (allowed.has(path)) return [];
    const source = readFileSync(file, "utf8");
    return /new\s+(?:pg\.)?(?:Pool|PgBoss)\s*\(|extends\s+(?:pg\.)?Pool\b/.test(
      source
    )
      ? [path]
      : [];
  });
  expect(direct).toEqual([]);
});
