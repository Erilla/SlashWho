import { databasePoolErrorLogger } from "@slashwho/application";
import { createDatabasePool, createDiscoveryQueue } from "@slashwho/database";
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { startPostgres } from "./postgres";

/** Ends every other session using `applicationName`, as a restart would. */
async function terminateSessions(
  admin: Pool,
  applicationName: string
): Promise<number> {
  const result = await admin.query<{ terminated: boolean }>(
    `SELECT pg_terminate_backend(pid) AS terminated
     FROM pg_stat_activity
     WHERE application_name = $1 AND pid <> pg_backend_pid()`,
    [applicationName]
  );
  return result.rows.filter((row) => row.terminated).length;
}

async function until(check: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 100 && !check(); attempt++)
    await new Promise((resolve) => setTimeout(resolve, 50));
}

describe("a dropped idle connection (#868)", () => {
  let admin: Pool;
  let stop: () => Promise<void>;
  let connectionString: string;
  const uncaught = vi.fn();

  beforeAll(async () => {
    ({ pool: admin, stop } = await startPostgres());
    connectionString = (admin.options as { connectionString: string })
      .connectionString;
    process.on("uncaughtException", uncaught);
  });
  afterAll(async () => {
    process.off("uncaughtException", uncaught);
    await stop();
  });

  it("is logged at warn, and the pool serves the next query on a new connection", async () => {
    // Break caught: with no pool `error` listener, terminating an idle
    // client's backend raised an uncaught exception, which the worker answers
    // by exiting mid-job.
    const logger = { warn: vi.fn() };
    const pool = createDatabasePool(
      { connectionString, application_name: "slashwho-test-pool", max: 1 },
      databasePoolErrorLogger(logger, "slashwho-test-pool")
    );
    try {
      await pool.query("SELECT 1");
      expect(pool.idleCount).toBe(1);

      expect(await terminateSessions(admin, "slashwho-test-pool")).toBe(1);
      await until(() => logger.warn.mock.calls.length > 0);

      expect(uncaught).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalledExactlyOnceWith({
        event: "db_pool_error",
        applicationName: "slashwho-test-pool",
        errorName: expect.any(String),
        errorCode: "57P01"
      });
      expect(JSON.stringify(logger.warn.mock.calls)).not.toContain(
        connectionString
      );
      // pg-pool removed the broken client; the next checkout opens another.
      expect(pool.totalCount).toBe(0);
      await expect(pool.query("SELECT 1 AS ok")).resolves.toMatchObject({
        rows: [{ ok: 1 }]
      });
    } finally {
      await pool.end();
    }
  });

  it("reaches pg-boss's `error`, which is logged and survived", async () => {
    // Break caught: pg-boss re-emits its own pool's dropped connection as
    // `error`; unheard, that is the same uncaught exception.
    const onError = vi.fn();
    const queue = createDiscoveryQueue({
      connectionString,
      applicationName: "slashwho-test-queue",
      onError
    });
    await queue.start();
    try {
      expect(
        await terminateSessions(admin, "slashwho-test-queue")
      ).toBeGreaterThan(0);
      await until(() => onError.mock.calls.length > 0);
      expect(uncaught).not.toHaveBeenCalled();
      expect(onError).toHaveBeenCalled();
      expect(onError.mock.calls[0]?.[0]).toMatchObject({ code: "57P01" });
    } finally {
      await queue.stop({ graceful: false, timeoutMs: 1_000 });
    }
  });
});
