import type {} from "../../apps/web/next-env";
import type { Pool, PoolClient } from "pg";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi
} from "vitest";

const logged = vi.hoisted(() => [] as Record<string, unknown>[]);
vi.mock("../../apps/web/src/server/logger", () => ({
  webLogger: {
    info: (record: Record<string, unknown>) => logged.push(record),
    // A failed request is written at warn (#869).
    warn: (record: Record<string, unknown>) => logged.push(record),
    error: (record: Record<string, unknown>) => logged.push(record)
  }
}));

import {
  createWebPool,
  WEB_POOL_CONNECTION_TIMEOUT_MS
} from "../../apps/web/src/server/container";
import {
  withHttpRequest,
  withTimedHttpRequest
} from "../../apps/web/src/server/http";
import {
  applicationConfigSchema,
  createApplicantDossierService,
  createSearchService,
  recordDatabasePoolCheckout,
  recordDatabasePoolExhaustion,
  type ApplicantDossierService
} from "../../packages/application/src";
import {
  createExhaustionAwarePool,
  runMigrations,
  WEB_POOL_MAX
} from "../../packages/database/src";
import { startPostgres } from "./postgres";
import {
  altKey,
  eventually,
  observation,
  resetRepositoryTables,
  rootKey,
  seedCompleteSnapshot
} from "./repository-fixtures";
import { createTestRepositories } from "./test-repositories";

const config = applicationConfigSchema.parse({
  BOT_API_KEY: "bot-secret-that-is-at-least-32-characters",
  RATE_LIMIT_HASH_SECRET: "rate-secret-that-is-at-least-32-characters"
});
/** Small enough that two held clients exhaust it, short enough to wait out. */
const MAX = 2;
const TIMEOUT_MS = 250;

describe("web dossier reads on an exhausted pool (#819)", () => {
  let admin: Pool;
  let stop: () => Promise<void>;
  let pool: Pool;
  let dossiers: ApplicantDossierService;
  const records: Record<string, unknown>[] = [];

  beforeAll(async () => {
    ({ pool: admin, stop } = await startPostgres());
    await runMigrations(admin);
    // The web's own pool type, wired to the same recorder the container uses.
    pool = createExhaustionAwarePool(
      {
        connectionString: (admin.options as { connectionString: string })
          .connectionString,
        max: MAX,
        connectionTimeoutMillis: TIMEOUT_MS
      },
      { onError: () => undefined, onExhausted: recordDatabasePoolExhaustion }
    );
  });
  beforeEach(async () => {
    records.length = 0;
    await resetRepositoryTables(admin);
    const repositories = createTestRepositories(pool);
    await seedCompleteSnapshot(repositories, {
      characters: [
        observation(rootKey, "Ryii"),
        observation(altKey, "Other", "claimed")
      ]
    });
    const unavailable = async (): Promise<never> => {
      throw new Error("upstream_not_expected");
    };
    const search = createSearchService({
      repositories,
      config,
      queue: { enqueue: unavailable },
      raiderio: { getCharacter: unavailable }
    });
    dossiers = createApplicantDossierService({
      repositories,
      config,
      search,
      queue: {
        enqueueCharacterEvidence: async () => "job-1",
        promoteCharacterEvidence: async () => undefined
      },
      blizzard: { getCompletedAchievements: unavailable },
      raiderio: {
        getCharacter: unavailable,
        getMythicBossRankings: unavailable
      },
      evidenceJobCredentialEncryptionKey: Buffer.alloc(32, "a")
    });
  });
  afterAll(async () => {
    await pool.end();
    await stop();
  });

  /** The dossier route's shape: a whole read, measured and logged. */
  function read(): Promise<Response> {
    return withHttpRequest(
      "dossier",
      async (scope) => {
        const result = await dossiers.read(
          rootKey,
          new AbortController().signal,
          undefined,
          scope
        );
        return Response.json({
          kind: result.kind,
          characters:
            result.kind === "not_ready" ? 0 : result.dossier.characters.length
        });
      },
      {
        info: (record) => void records.push(record),
        warn: (record) => void records.push(record)
      },
      undefined,
      { wholeRead: true }
    );
  }

  async function settled(): Promise<void> {
    // A failed read's other branches may still be queued or mid-query; they
    // must all hand their clients back before the pool can be called whole.
    await eventually(
      async () => pool.waitingCount === 0 && pool.idleCount === pool.totalCount,
      5_000
    );
  }

  it("serves a dossier with more keys than clients by queueing, not by timing out", async () => {
    // Break caught: a read that holds one client while checking out another
    // deadlocks once every client is held that way; the acquisition timeout
    // would turn a large dossier on a busy pool into a 503 every time.
    await resetRepositoryTables(admin);
    const repositories = createTestRepositories(pool);
    const members = ["Ryii", "Alpha", "Bravo", "Charlie", "Delta", "Echo"];
    await seedCompleteSnapshot(repositories, {
      characters: members.map((name, index) =>
        observation(
          index === 0 ? rootKey : { ...rootKey, name: name.toLowerCase() },
          name,
          index === 0 ? "input" : "claimed"
        )
      )
    });
    const response = await read();
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      characters: members.length
    });
    expect(records[0]).not.toHaveProperty("dbPoolExhausted");
    await settled();
  });

  it("fails the whole read with a no-store 503, counts it, and gets every client back", async () => {
    const baseline = await read();
    expect(baseline.status).toBe(200);
    await settled();
    records.length = 0;

    const held: PoolClient[] = [];
    for (let index = 0; index < MAX; index++) held.push(await pool.connect());
    expect(pool.idleCount).toBe(0);

    const startedAt = Date.now();
    const exhausted = await read();
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(TIMEOUT_MS - 10);
    expect(exhausted.status).toBe(503);
    expect(exhausted.headers.get("cache-control")).toBe("no-store");
    expect(exhausted.headers.get("retry-after")).toBe("5");
    const body = (await exhausted.json()) as Record<string, unknown>;
    expect(body).toEqual({
      error: {
        code: "upstream_unavailable",
        message: "Character data is temporarily unavailable."
      }
    });
    // No part of the dossier rides along with the error.
    expect(body).not.toHaveProperty("kind");
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      event: "http_request",
      endpoint: "dossier",
      status: 503,
      errorName: "DatabasePoolExhaustedError",
      errorCode: "db_pool_exhausted"
    });
    expect(records[0]!.dbPoolExhausted).toBeGreaterThanOrEqual(1);

    for (const client of held) client.release();
    await settled();
    expect(pool.totalCount).toBeLessThanOrEqual(MAX);

    records.length = 0;
    const recovered = await read();
    expect(recovered.status).toBe(200);
    expect(records[0]).not.toHaveProperty("dbPoolExhausted");
    await settled();
  });

  it(
    "fails a dossier-route read whole when the web pool's own timed-out checkout was swallowed",
    async () => {
      // Break caught: the guard against partial 200s rests on the web pool
      // counting its own timeouts on the request, and on the dossier route
      // opting in. Here the read swallows its failed checkout, so only those
      // two can turn its 200 into a 503 (#819).
      const web = createWebPool(
        (admin.options as { connectionString: string }).connectionString
      );
      const held: PoolClient[] = [];
      try {
        for (let index = 0; index < WEB_POOL_MAX; index++)
          held.push(await web.connect());
        logged.length = 0;
        const response = await withTimedHttpRequest("dossier", async () => {
          await web.query("SELECT 1").catch(() => undefined);
          return Response.json({ partial: true });
        });
        expect(response.status).toBe(503);
        expect(response.headers.get("cache-control")).toBe("no-store");
        expect(logged).toHaveLength(1);
        expect(logged[0]).toMatchObject({
          endpoint: "dossier",
          status: 503,
          errorCode: "db_pool_exhausted",
          dbPoolExhausted: 1
        });
      } finally {
        for (const client of held) client.release();
        await web.end();
      }
    },
    WEB_POOL_CONNECTION_TIMEOUT_MS + 15_000
  );
});

describe("web pool checkout wait on http_request (#879)", () => {
  let admin: Pool;
  let stop: () => Promise<void>;
  let pool: Pool;

  beforeAll(async () => {
    ({ pool: admin, stop } = await startPostgres());
    // One client, so a second concurrent read must queue for it.
    pool = createExhaustionAwarePool(
      {
        connectionString: (admin.options as { connectionString: string })
          .connectionString,
        max: 1,
        connectionTimeoutMillis: 5_000
      },
      {
        onError: () => undefined,
        onExhausted: recordDatabasePoolExhaustion,
        onCheckout: recordDatabasePoolCheckout
      }
    );
    // Opened outside any request, so no read below pays for the connection.
    await pool.query("SELECT 1");
  });
  afterAll(async () => {
    await pool.end();
    await stop();
  });

  /** A request whose one repository-style call holds the client `holdMs`. */
  async function read(holdMs: number): Promise<Record<string, unknown>> {
    const records: Record<string, unknown>[] = [];
    await withHttpRequest(
      "dossier",
      async (scope) => {
        await scope.time("db", () =>
          pool.query("SELECT pg_sleep($1::float8 / 1000)", [holdMs])
        );
        return Response.json({});
      },
      {
        info: (record) => void records.push(record),
        warn: (record) => void records.push(record)
      }
    );
    expect(records).toHaveLength(1);
    return records[0]!;
  }

  it("records no queueing for a read that found a client idle", async () => {
    // The same read, alone and then queued behind another: a slow runner may
    // delay a hand-over by a few milliseconds, but only a queued read waits
    // out a whole hold. Holding here too means a wait that wrongly took in the
    // query itself would fail as well.
    const HOLD_MS = 300;
    const record = await read(HOLD_MS);
    expect(record).toMatchObject({
      dbPoolWaitCalls: 1,
      dbPoolWaitingPeak: 0,
      dbPoolTotalPeak: 1
    });
    expect(record.dbPoolWaitMaxMs).toBe(record.dbPoolWaitMs);

    const pair = await Promise.all([read(HOLD_MS), read(HOLD_MS)]);
    const queuedWaitMs = Math.max(
      ...pair.map((queued) => queued.dbPoolWaitMs as number)
    );
    expect(record.dbPoolWaitMs).toBeLessThan(queuedWaitMs / 2);
  });

  it("charges the queued read its wait for the one client, apart from the read holding it", async () => {
    // Break caught: with the wait only inside dbMs, the queued read's long
    // call looked like a slow statement (#879's evidence.reserve).
    const HOLD_MS = 300;
    const records = await Promise.all([read(HOLD_MS), read(HOLD_MS)]);
    const [holder, waiter] = [...records].sort(
      (a, b) => (a.dbPoolWaitMs as number) - (b.dbPoolWaitMs as number)
    );
    expect(holder!.dbPoolWaitMs).toBeLessThanOrEqual(50);
    expect(waiter!.dbPoolWaitMs).toBeGreaterThanOrEqual(HOLD_MS - 50);
    expect(waiter!.dbPoolWaitMaxMs).toBe(waiter!.dbPoolWaitMs);
    expect(waiter!.dbPoolWaitCalls).toBe(1);
    expect(waiter!.dbPoolWaitingPeak).toBe(1);
    expect(waiter!.dbPoolTotalPeak).toBe(1);
    // dbMs keeps its meaning: the whole repository call, wait included.
    expect(waiter!.dbMs).toBeGreaterThanOrEqual(
      (waiter!.dbPoolWaitMs as number) + HOLD_MS - 50
    );
    expect(holder).not.toHaveProperty("dbPoolExhausted");
    expect(waiter).not.toHaveProperty("dbPoolExhausted");
  });
});
