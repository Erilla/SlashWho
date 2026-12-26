import type { CharacterKey, RaiderIoGateway } from "@slashwho/domain";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { createDiscoveryJobHandler } from "../../packages/application/src";
import { createBlizzardClient } from "../../packages/blizzard/src";
import {
  createPostgresRepositories,
  runMigrations
} from "../../packages/database/src";
import { startPostgres } from "./postgres";

/**
 * A sweep whose Blizzard token is refused (#1023), through the real client,
 * budget adapter, handler and PostgreSQL. Only the network is a stand-in.
 */
describe("a sweep on a refused Blizzard token", () => {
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
        discovery_runs, characters CASCADE;
    `);
  });

  afterAll(async () => {
    await postgres.stop();
  });

  const rootKey: CharacterKey = {
    region: "eu",
    realm: "silvermoon",
    name: "tokenroot"
  };
  const members = Array.from(
    { length: 12 },
    (_unused, index) => `member${String.fromCharCode(97 + index)}`
  );
  /** The profile, class names, roster and root achievements come first. */
  const setupReads = 4;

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

  const achievements = {
    achievements: Array.from({ length: 200 }, (_unused, index) => ({
      id: index + 1,
      completed_timestamp: 1_700_000_000_000 + index
    }))
  };

  function body(path: string): unknown {
    if (path.endsWith("/achievements")) return achievements;
    if (path.endsWith("/playable-class/index")) {
      return { classes: [{ id: 5, name: "Priest" }] };
    }
    if (path.endsWith("/roster")) {
      return {
        members: members.map((name) => ({
          character: {
            name,
            realm: { slug: "silvermoon" },
            playable_class: { id: 5 },
            level: 80
          }
        }))
      };
    }
    return { guild: { name: "Token Guild", realm: { slug: "silvermoon" } } };
  }

  /** Runs one sweep, with `refuses` deciding each read by token and order. */
  async function sweep(refuses: (token: string, read: number) => boolean) {
    const counts = { exchanges: 0, reads: 0 };
    const repositories = createPostgresRepositories(postgres.pool);
    const run = await repositories.runs.createOrReuse(rootKey, "anonymous");
    const handler = createDiscoveryJobHandler({
      repositories,
      gateway: raiderIo,
      blizzardGateway: createBlizzardClient({
        fetch: async (input, init) => {
          const { pathname } = new URL(String(input));
          if (pathname === "/token") {
            counts.exchanges += 1;
            return Response.json({
              access_token: `t${counts.exchanges}`,
              expires_in: 86_400
            });
          }
          counts.reads += 1;
          const token = new Headers(init?.headers)
            .get("authorization")!
            .slice(7);
          return refuses(token, counts.reads)
            ? new Response("", { status: 401 })
            : Response.json(body(pathname));
        },
        clientId: "id",
        clientSecret: "secret",
        requestLimits: { maxConcurrent: 10, maxPerSecond: 100 }
      }),
      fingerprint: {
        requestCap: 300,
        hourlyBudget: 1_000,
        cadenceMs: 7 * 24 * 60 * 60 * 1_000,
        minimumCommon: 200,
        minimumIdenticalPercent: 20
      },
      enqueueFingerprintAdmission: async () => {},
      requestCap: 12
    });
    const thrown = await handler.execute(run.id).then(
      () => undefined,
      (error: unknown) => error
    );
    const { rows } = await postgres.pool.query<{
      used_count: number;
      release_reason: string | null;
    }>(`SELECT used_count, release_reason FROM fingerprint_sweep_reservations`);
    expect(rows).toHaveLength(1);
    return {
      counts,
      thrown,
      reservation: rows[0]!,
      run: await repositories.runs.find(run.id),
      snapshot: await repositories.snapshots.getCurrent(rootKey),
      cursor: await repositories.fingerprintSweeps.getResumeState(rootKey)
    };
  }

  it("carries on with a new token, and charges every retry", async () => {
    // Break caught: a retry sent without a charge, which would spend more of
    // the hourly budget than the reservation says.
    const { counts, thrown, reservation, snapshot, cursor } = await sweep(
      (token, read) => token === "t1" && read > setupReads + 1
    );
    expect(thrown).toBeUndefined();
    expect(counts.exchanges).toBe(2);
    expect(counts.reads).toBeGreaterThan(setupReads + members.length);
    expect(reservation).toEqual({
      used_count: counts.reads,
      release_reason: null
    });
    expect(snapshot).toMatchObject({ state: "complete", limitationCode: null });
    expect(snapshot?.characters).toHaveLength(1 + members.length);
    expect(cursor).toBeNull();
  });

  it("fails and publishes nothing when every token is refused", async () => {
    const { counts, thrown, reservation, run, snapshot } = await sweep(
      () => true
    );
    expect(thrown).toMatchObject({ retryable: true });
    expect(counts.exchanges).toBe(2);
    expect(reservation).toEqual({
      used_count: counts.reads,
      release_reason: "sweep_failed"
    });
    expect(run).toMatchObject({ status: "retrying" });
    expect(snapshot).toBeNull();
  });

  it("never calls a sweep complete when the key is withdrawn part-way", async () => {
    // Break caught: candidates that were never read taken for candidates that
    // do not match, and the snapshot published as complete.
    const { counts, thrown, reservation, snapshot, cursor } = await sweep(
      (_token, read) => read > setupReads + 3
    );
    expect(thrown).toBeUndefined();
    expect(counts.exchanges).toBe(2);
    expect(reservation.used_count).toBeGreaterThanOrEqual(counts.reads);
    expect(snapshot).toMatchObject({
      state: "partial",
      limitationCode: "fingerprint_sweep_capped"
    });
    expect(snapshot!.characters.length).toBeLessThan(1 + members.length);
    expect(cursor?.resumeAfter).toEqual(expect.any(String));
  });
});
