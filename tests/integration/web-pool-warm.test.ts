import type {} from "../../apps/web/next-env";
import type { Pool } from "pg";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi
} from "vitest";

const warn = vi.hoisted(() => vi.fn());
vi.mock("../../apps/web/src/server/logger", () => ({
  webLogger: { info: vi.fn(), warn, error: vi.fn() }
}));

import {
  createWebPool,
  WEB_POOL_IDLE_TIMEOUT_MS,
  WEB_POOL_MIN
} from "../../apps/web/src/server/container";
import { startPostgres } from "./postgres";
import { eventually } from "./repository-fixtures";

/** Longer than any idle timeout under test. */
const QUIET_MS = 3_600_000;
/** pg-pool's own default, after which it used to close every idle client. */
const PG_POOL_DEFAULT_IDLE_MS = 10_000;

describe("the web pool's warm connections (#823)", () => {
  let admin: Pool;
  let stop: () => Promise<void>;
  let web: Pool;

  beforeAll(async () => {
    ({ pool: admin, stop } = await startPostgres());
  });
  afterAll(async () => {
    await stop();
  });
  beforeEach(() => {
    warn.mockClear();
    // Only the timers pg-pool closes idle clients with; sockets stay real.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    web = createWebPool(
      (admin.options as { connectionString: string }).connectionString
    );
  });
  afterEach(async () => {
    vi.useRealTimers();
    if (!web.ending) await web.end();
  });

  /** Opens `count` clients at once and returns them all to the pool. */
  async function open(count: number): Promise<void> {
    const clients = await Promise.all(
      Array.from({ length: count }, () => web.connect())
    );
    for (const client of clients) client.release();
    expect(web.idleCount).toBe(count);
  }

  async function backendPid(): Promise<number> {
    const result = await web.query<{ pid: number }>(
      "SELECT pg_backend_pid() AS pid"
    );
    return result.rows[0]!.pid;
  }

  it("opens nothing ahead of the first query", async () => {
    // pg-pool's `min` only spares idle clients from the idle timeout.
    await vi.advanceTimersByTimeAsync(PG_POOL_DEFAULT_IDLE_MS);
    expect(web.totalCount).toBe(0);
  });

  it("serves a request after a long quiet spell on the connection it had", async () => {
    // Break caught: with pg-pool's defaults the client is closed after 10 s,
    // and the first request after a pause pays to open another.
    const before = await backendPid();
    await vi.advanceTimersByTimeAsync(QUIET_MS);
    expect(web.totalCount).toBe(1);
    expect(await backendPid()).toBe(before);
  });

  it("keeps a burst's extra clients for the idle timeout, then only the minimum", async () => {
    await open(WEB_POOL_MIN + 3);
    await vi.advanceTimersByTimeAsync(WEB_POOL_IDLE_TIMEOUT_MS - 1);
    expect(web.totalCount).toBe(WEB_POOL_MIN + 3);
    await vi.advanceTimersByTimeAsync(1);
    expect(web.totalCount).toBe(WEB_POOL_MIN);
    expect(web.idleCount).toBe(WEB_POOL_MIN);
  });

  it("discards and logs warm connections the server drops, and serves the next request", async () => {
    // Break caught: connections now idle for hours, so a restart meets warm
    // ones; an unremoved one would fail the next request.
    vi.useRealTimers();
    await open(WEB_POOL_MIN);
    const dropped = await admin.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
       WHERE application_name = 'slashwho-web'`
    );
    expect(dropped.rowCount).toBe(WEB_POOL_MIN);
    await eventually(async () => web.totalCount === 0, 5_000);

    expect(warn.mock.calls).toEqual(
      Array.from({ length: WEB_POOL_MIN }, () => [
        {
          event: "db_pool_error",
          applicationName: "slashwho-web",
          errorName: expect.any(String),
          errorCode: "57P01"
        }
      ])
    );
    await expect(web.query("SELECT 1 AS ok")).resolves.toMatchObject({
      rows: [{ ok: 1 }]
    });
  });

  it("closes its warm connections promptly at shutdown", async () => {
    // Break caught: a client kept past `end` would hold the old web open
    // through its 10 s drain.
    vi.useRealTimers();
    await open(WEB_POOL_MIN);
    const startedAt = performance.now();
    await web.end();
    expect(performance.now() - startedAt).toBeLessThan(2_000);
    expect(web.totalCount).toBe(0);
  });
});
