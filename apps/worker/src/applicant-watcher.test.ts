import type { Pool } from "pg";
import type { DiscoveryQueue, Repositories } from "@slashwho/database";
import { describe, expect, it, vi } from "vitest";
import {
  drainApplicantIntents,
  isApplicantPollDue,
  type ApplicantDrainStopReason
} from "./applicant-watcher";
import type { WorkerConfig } from "./config";

describe("isApplicantPollDue", () => {
  const minute = 60_000;
  const last = new Date("2026-10-13T12:00:00.000Z");
  const at = (ms: number) => last.getTime() + ms;

  it("polls a tick that starts a little before a full cadence has passed", () => {
    // Break caught: last_polled_at was stamped after the read, so a tick that
    // started a few hundred ms early skipped a whole period, and a five-minute
    // cadence polled every ten.
    expect(
      isApplicantPollDue({
        now: at(minute - 800),
        lastPolledAt: last,
        nextAttemptAt: 0,
        cadenceMs: minute
      })
    ).toBe(true);
  });

  it("does not poll twice inside one cadence", () => {
    expect(
      isApplicantPollDue({
        now: at(minute - 15_001),
        lastPolledAt: last,
        nextAttemptAt: 0,
        cadenceMs: minute
      })
    ).toBe(false);
  });

  it("polls when nothing has been polled yet", () => {
    expect(
      isApplicantPollDue({
        now: at(0),
        lastPolledAt: null,
        nextAttemptAt: 0,
        cadenceMs: minute
      })
    ).toBe(true);
  });

  it("waits out a failure back-off even when the cadence has passed", () => {
    expect(
      isApplicantPollDue({
        now: at(10 * minute),
        lastPolledAt: last,
        nextAttemptAt: at(11 * minute),
        cadenceMs: minute
      })
    ).toBe(false);
  });

  it("allows a tick a few seconds before the back-off deadline", () => {
    // Break caught: the back-off compared with no tolerance, so a retry whose
    // tick started 10 s early slipped a whole extra minute.
    expect(
      isApplicantPollDue({
        now: at(11 * minute - 10_000),
        lastPolledAt: last,
        nextAttemptAt: at(11 * minute),
        cadenceMs: minute
      })
    ).toBe(true);
    expect(
      isApplicantPollDue({
        now: at(11 * minute - 16_000),
        lastPolledAt: last,
        nextAttemptAt: at(11 * minute),
        cadenceMs: minute
      })
    ).toBe(false);
  });

  it("reads last_polled_at as the string pg may return", () => {
    expect(
      isApplicantPollDue({
        now: at(minute),
        lastPolledAt: last.toISOString(),
        nextAttemptAt: 0,
        cadenceMs: minute
      })
    ).toBe(true);
  });
});

describe("drainApplicantIntents stopReason (#873)", () => {
  type Script = {
    waiting?: number;
    queueDepth?: number;
    allowance?: "available" | "unavailable";
    claimed?: boolean;
    earlierState?: "done";
    spentToday?: number;
    identity?: string;
  };

  /**
   * A pool that answers each statement the drain makes by its shape, so every
   * gate can be reached without PostgreSQL. Anything unrecognised is empty.
   */
  function scriptedPool(script: Script): Pool {
    const answer = async (sql: string) => {
      const count = (value: number) => ({ rows: [{ count: String(value) }] });
      if (sql.includes("FOR UPDATE SKIP LOCKED"))
        return {
          rows:
            script.claimed === false
              ? []
              : [
                  {
                    sequence: 1,
                    identity:
                      script.identity ?? 'character:["eu","example","aria"]',
                    observed_at: new Date(0),
                    attempts: 0
                  }
                ]
        };
      if (sql.includes("sequence < $4"))
        return {
          rows: script.earlierState ? [{ state: script.earlierState }] : []
        };
      if (sql.startsWith("SELECT charged_at"))
        return { rows: [{ charged_at: null }] };
      if (sql.includes("charged_at >= ")) return count(script.spentToday ?? 0);
      if (sql.includes("pgboss.job")) return count(script.queueDepth ?? 0);
      if (sql.includes("character_evidence_run_costs"))
        return { rows: [{ reserve: null }] };
      if (sql.includes("FROM character_evidence_runs")) return count(0);
      if (
        sql.startsWith("SELECT count(*)::text AS count FROM applicant_source")
      )
        return count(script.waiting ?? 1);
      return { rows: [] };
    };
    const client = { query: answer, release() {} };
    return { query: answer, connect: async () => client } as unknown as Pool;
  }

  async function drain(
    script: Script,
    perTick = 2,
    overrides: Partial<Parameters<typeof drainApplicantIntents>[0]> = {}
  ) {
    return drainApplicantIntents({
      pool: scriptedPool(script),
      config: {
        applicantWatcher: {
          enabled: true,
          perTick,
          perDay: 5,
          backlog: 100,
          queueDepth: 10,
          minimumPoints: 3500,
          linkingEnabled: false
        }
      } as WorkerConfig,
      repositories: {} as Repositories,
      queue: {} as DiscoveryQueue,
      raiderio: {
        getCharacter: async () => {
          throw new Error("should_not_collect");
        }
      },
      warcraftlogs: {
        resolveCharacterById: async () => {
          throw new Error("should_not_resolve");
        },
        getRateLimit: async () =>
          script.allowance === "unavailable"
            ? ({ kind: "unavailable" } as never)
            : {
                kind: "rate_limit" as const,
                limitPerHour: 18_000,
                pointsSpentThisHour: 0,
                pointsResetInSeconds: 3600
              }
      },
      ...overrides
    });
  }

  // Break caught: the drain broke silently at every gate, so
  // applicant_sheet_drain showed admitted=0 without saying which held it.
  it.each<[string, Script, number, ApplicantDrainStopReason]>([
    ["nothing is waiting", { waiting: 0 }, 2, "empty"],
    ["the queues are full", { queueDepth: 10 }, 2, "queue_depth"],
    [
      "the allowance cannot cover a run",
      { allowance: "unavailable" },
      2,
      "points"
    ],
    // Counted as waiting, but another worker claimed it first.
    ["the claim finds nothing", { claimed: false }, 2, "empty"],
    ["the daily cap is reached", { spentToday: 5 }, 2, "daily_limit"],
    // Every pass ended in `continue`, so the loop ran out on its own.
    ["the tick's passes run out", { earlierState: "done" }, 2, "per_tick"]
  ])("names the gate when %s", async (_, script, perTick, stopReason) => {
    const result = await drain(script, perTick);

    expect(result.stopReason).toBe(stopReason);
    expect(result.pointsBlocked).toBe(stopReason === "points");
    expect(result.admitted).toBe(0);
  });

  describe("deferredReasons (#872)", () => {
    const none = {
      identity_unavailable: 0,
      reservation_refused: 0,
      raiderio_failed: 0,
      queue_failed: 0,
      error: 0
    };
    const allowance = async () => ({
      kind: "rate_limit" as const,
      limitPerHour: 18_000,
      pointsSpentThisHour: 0,
      pointsResetInSeconds: 3600
    });
    const reserving = (kind: string, enqueueFails = false) => ({
      repositories: {
        suppressions: { isActive: async () => false },
        searchReservations: {
          reserve: async () => ({ kind, run: { id: "run" } }),
          cancel: async () => undefined,
          markEnqueued: async () => undefined
        }
      } as unknown as Repositories,
      queue: {
        enqueue: async () => {
          if (enqueueFails) throw new RangeError("queue_down");
          return "job";
        }
      } as unknown as DiscoveryQueue
    });

    // Break caught: every deferral was one count, so an outage looked the
    // same as a character Warcraft Logs simply could not name.
    it.each<
      [
        keyof typeof none,
        string | null,
        Script,
        Partial<Parameters<typeof drainApplicantIntents>[0]>
      ]
    >([
      [
        "identity_unavailable",
        null,
        { identity: "warcraftlogs_id:42" },
        {
          warcraftlogs: {
            getRateLimit: allowance,
            resolveCharacterById: async () => ({
              kind: "limitation",
              code: "unavailable"
            })
          }
        }
      ],
      ["reservation_refused", null, {}, reserving("not_due")],
      [
        "raiderio_failed",
        "TypeError",
        {},
        {
          ...reserving("reserved"),
          raiderio: {
            getCharacter: async () => {
              throw new TypeError("raiderio_down");
            }
          }
        }
      ],
      [
        "queue_failed",
        "RangeError",
        {},
        {
          ...reserving("reserved", true),
          raiderio: { getCharacter: async () => ({}) as never }
        }
      ],
      [
        "error",
        "SyntaxError",
        { identity: "warcraftlogs_id:42" },
        {
          warcraftlogs: {
            getRateLimit: allowance,
            resolveCharacterById: async () => {
              throw new SyntaxError("broken");
            }
          }
        }
      ]
    ])(
      "counts %s and reports the error behind it (%s)",
      async (reason, errorName, script, overrides) => {
        const onDeferralError = vi.fn();
        const result = await drain(script, 2, {
          ...overrides,
          onDeferralError
        });

        expect(result.deferred).toBe(2);
        expect(result.admitted).toBe(0);
        expect(result.deferredReasons).toEqual({ ...none, [reason]: 2 });
        expect(
          onDeferralError.mock.calls.map(([why, error]) => [
            why,
            (error as Error).name
          ])
        ).toEqual(errorName ? Array(2).fill([reason, errorName]) : []);
      }
    );

    it("still puts the intent back when the observer throws", async () => {
      const result = await drain({}, 1, {
        ...reserving("reserved"),
        onDeferralError: () => {
          throw new Error("observer_failed");
        }
      });
      expect(result.deferredReasons).toEqual({ ...none, raiderio_failed: 1 });
    });

    it("counts no reason for a drain that defers nothing", async () => {
      const result = await drain({ earlierState: "done" });
      expect(result.deferred).toBe(0);
      expect(result.deferredReasons).toEqual(none);
    });
  });
});
