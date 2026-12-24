import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";

import type { CharacterKey, RaiderIoGateway } from "@slashwho/domain";
import { Pool, type PoolClient } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { createDiscoveryJobHandler } from "../../packages/application/src";
import type {
  BlizzardGateway,
  BlizzardRosterCharacter
} from "../../packages/blizzard/src";
import {
  createPostgresRepositories,
  runMigrations,
  type Repositories
} from "../../packages/database/src";
import { startPostgres } from "./postgres";

const REQUEST_CAP = 300;

const rootKey: CharacterKey = {
  region: "eu",
  realm: "silvermoon",
  name: "batchroot"
};

/** `memberaaa`, `memberaab`, ...: canonical order is roster order. */
function memberName(index: number): string {
  const letter = (value: number) => String.fromCharCode(97 + (value % 26));
  return `member${letter(Math.floor(index / 676))}${letter(Math.floor(index / 26))}${letter(index)}`;
}

function rosterOf(length: number): BlizzardRosterCharacter[] {
  return Array.from({ length }, (_unused, index) => ({
    key: { region: "eu", realm: "silvermoon", name: memberName(index) },
    displayName: memberName(index),
    className: "Priest",
    level: 80,
    guild: { name: "Batch Guild", region: "eu", realm: "silvermoon" }
  }));
}

const raiderIo: RaiderIoGateway = {
  async getCharacter(key) {
    return {
      key,
      displayName: key.name,
      className: "Mage",
      level: 80,
      ownerId: "owner",
      profileGuess: null,
      declaredMain: null,
      guild: null
    };
  },
  async getClaimedCharacters() {
    return { characters: [] };
  },
  async resolveProfileGuess() {
    return null;
  }
};

function blizzard(
  roster: readonly BlizzardRosterCharacter[],
  matching: ReadonlySet<string>
) {
  const sent: string[] = [];
  const fingerprint = new Map(
    Array.from({ length: 200 }, (_unused, index) => [index + 1, index])
  );
  const gateway: BlizzardGateway = {
    // The real client reads the root's profile and then the roster.
    async getGuildRoster(_root, _signal, onProfileRequest) {
      await onProfileRequest?.();
      sent.push("profile");
      await onProfileRequest?.();
      sent.push("roster");
      return roster;
    },
    async getGuildRosterByIdentity() {
      return [];
    },
    async getAchievementFingerprint(key, _signal, onProfileRequest) {
      await onProfileRequest?.();
      sent.push(key.name);
      await new Promise((resolve) => setTimeout(resolve, 2));
      return key.name === rootKey.name || matching.has(key.name)
        ? fingerprint
        : new Map();
    },
    async getCompletedAchievements() {
      return [];
    }
  };
  return { gateway, sent };
}

/**
 * The sweep's database work, driven through the real handler inside a fenced
 * delivery, which is how the worker runs it (#841).
 */
describe("fingerprint sweep batching", () => {
  let postgres: Awaited<ReturnType<typeof startPostgres>>;

  beforeAll(async () => {
    postgres = await startPostgres();
    await runMigrations(postgres.pool);
  });

  beforeEach(async () => {
    await postgres.pool.query(`
      TRUNCATE TABLE fingerprint_sweep_request_events,
        fingerprint_sweep_reservations, fingerprint_sweep_admissions,
        fingerprint_sweep_states, snapshot_characters, snapshots,
        discovery_runs, characters, suppressed_characters CASCADE;
    `);
  });

  afterAll(async () => {
    await postgres.stop();
  });

  function handlerFor(
    repositories: Repositories,
    blizzardGateway: BlizzardGateway,
    records: Record<string, unknown>[]
  ) {
    const record = (event: Record<string, unknown>) => {
      if (event.event === "discovery_run") records.push(event);
    };
    return createDiscoveryJobHandler({
      repositories,
      gateway: raiderIo,
      blizzardGateway,
      fingerprint: {
        requestCap: REQUEST_CAP,
        readConcurrency: 10,
        hourlyBudget: 28_800,
        cadenceMs: 7 * 24 * 60 * 60 * 1_000,
        minimumCommon: 200,
        minimumIdenticalPercent: 20
      },
      enqueueFingerprintAdmission: async () => {},
      requestCap: 12,
      logger: { info: record, warn: record, error() {} }
    });
  }

  function delivery(signal = new AbortController().signal) {
    return { jobId: randomUUID(), attempt: 1, maxAttempts: 5, signal };
  }

  it("counts the database work of one full 300-request cycle", async () => {
    const pool = new Pool({
      connectionString: postgres.pool.options.connectionString,
      max: 10
    });
    let statements = 0;
    pool.on("connect", (client: PoolClient) => {
      const query = client.query.bind(client) as (
        ...args: unknown[]
      ) => unknown;
      client.query = ((...args: unknown[]) => {
        statements += 1;
        return query(...args);
      }) as typeof client.query;
    });
    try {
      const repositories = createPostgresRepositories(pool);
      const run = await repositories.runs.createOrReuse(rootKey, "anonymous");
      const matching = new Set([10, 90, 170, 250].map(memberName));
      const upstream = blizzard(rosterOf(400), matching);
      const records: Record<string, unknown>[] = [];
      statements = 0;
      const startedAt = performance.now();

      await handlerFor(repositories, upstream.gateway, records).execute(
        run.id,
        delivery()
      );

      const elapsedMs = Math.round(performance.now() - startedAt);
      expect(upstream.sent).toHaveLength(REQUEST_CAP);
      expect(records).toEqual([
        expect.objectContaining({
          outcome: "snapshot",
          limitationCode: "fingerprint_sweep_capped",
          fingerprintUsedRequests: REQUEST_CAP,
          characterCount: 5
        })
      ]);
      console.info(
        JSON.stringify({
          measurement: "sweep_cycle_database_work",
          dbCalls: records[0]!.dbCalls,
          statements,
          elapsedMs
        })
      );
    } finally {
      await pool.end();
    }
  });
});
