import { describe, expect, it, vi } from "vitest";

import { createMeasurementScope } from "./measurement";
import { refreshCharacter } from "./refresh-character";
import { attributeThrottlesTo } from "./throttle-attribution";

const key = { region: "eu" as const, realm: "silvermoon", name: "ryii" };
const at = new Date("2026-09-16T12:00:00.000Z");
const cooldownMs = 15 * 60 * 1000;

function harness(
  lastCompletedAt: Date | null,
  rebuild = false,
  beforeReserve?: () => Promise<
    { allowed: true } | { allowed: false; retryAfterSeconds: number }
  >
) {
  const reserve = vi.fn().mockResolvedValue({
    kind: "reserved",
    run: { id: "run-1", key, status: "queued" }
  });
  const clearTerminalTiers = vi.fn().mockResolvedValue(3);
  const getCompleted = vi
    .fn()
    .mockResolvedValue(
      lastCompletedAt === null
        ? null
        : { run: { id: "run-0", key, completedAt: lastCompletedAt } }
    );
  const markEnqueued = vi.fn().mockResolvedValue(undefined);
  const enqueueCharacterEvidence = vi.fn().mockResolvedValue("job-1");
  const terminalTiers = vi.fn().mockResolvedValue([
    { raidId: "42", domain: "kills" },
    { raidId: "42", domain: "parses" },
    { raidId: "42", domain: "tier_bests" }
  ]);
  const storedEvidenceTiers = vi.fn().mockResolvedValue({
    kills: [
      {
        raidId: "42",
        raidName: "The Tidebound Grotto",
        killedAt: "2026-09-16T10:00:00.000Z"
      }
    ],
    wipes: [],
    lastCleanKillScanAt: "2026-09-16T11:55:00.000Z"
  });
  const hydratedFightUrls = vi
    .fn()
    .mockResolvedValue([
      "https://www.warcraftlogs.com/reports/example#fight=9"
    ]);
  const collectedTierZones = vi
    .fn()
    .mockResolvedValue([["42", "2026-09-16T11:00:00.000Z"]]);
  const listStatus = vi.fn().mockResolvedValue([]);
  return {
    reserve,
    getCompleted,
    markEnqueued,
    enqueueCharacterEvidence,
    clearTerminalTiers,
    terminalTiers,
    storedEvidenceTiers,
    hydratedFightUrls,
    collectedTierZones,
    listStatus,
    run: () =>
      refreshCharacter({
        key,
        origin: rebuild ? "rebuild" : "refresh",
        root: null,
        at,
        cooldownMs,
        ...(rebuild ? { rebuild: true } : {}),
        ...(beforeReserve ? { beforeReserve } : {}),
        repositories: {
          evidence: {
            reserve,
            getCompleted,
            markEnqueued,
            clearTerminalTiers,
            terminalTiers,
            storedEvidenceTiers,
            hydratedFightUrls,
            collectedTierZones,
            listStatus
          }
        } as never,
        queue: { enqueueCharacterEvidence }
      })
  };
}

describe("refreshCharacter", () => {
  it("collects everything when the character is outside its cooldown", async () => {
    const h = harness(new Date("2026-09-16T11:00:00.000Z"));

    await expect(h.run()).resolves.toMatchObject({ mode: "full" });

    // A cutoff of `at` leaves nothing fresh, which is what forces a new run
    // without touching the shared freshness window.
    expect(h.reserve).toHaveBeenCalledWith(
      expect.objectContaining({
        key,
        origin: "refresh",
        root: null,
        freshnessCutoff: at,
        lightRefresh: false
      })
    );
    expect(h.enqueueCharacterEvidence).toHaveBeenCalledWith(
      "run-1",
      expect.objectContaining({ mode: "full", priority: 0 })
    );
  });

  it("only looks for new kills when pressed inside the cooldown", async () => {
    const h = harness(new Date("2026-09-16T11:55:00.000Z"));

    await expect(h.run()).resolves.toMatchObject({ mode: "light" });

    expect(h.enqueueCharacterEvidence).toHaveBeenCalledWith(
      "run-1",
      expect.objectContaining({ mode: "light", priority: 0 })
    );
    // The run records it too, so the dossier does not take a one-page read
    // for a collection that re-reads the last full run's shortfalls (#526).
    expect(h.reserve).toHaveBeenCalledWith(
      expect.objectContaining({ lightRefresh: true })
    );
  });

  it("skips a light collection when every persisted domain is fresh and terminal", async () => {
    const h = harness(new Date("2026-09-16T11:55:00.000Z"));
    h.getCompleted.mockResolvedValue({
      run: {
        id: "run-0",
        key,
        completedAt: new Date("2026-09-16T11:55:00.000Z"),
        limitationCode: null,
        parseLimitationCode: null
      },
      kills: [
        {
          raidId: "42",
          raidName: "The Tidebound Grotto",
          killedAt: "2026-09-16T10:00:00.000Z",
          fightUrl: "https://www.warcraftlogs.com/reports/example#fight=9"
        }
      ]
    });

    await expect(h.run()).resolves.toMatchObject({ mode: "light" });

    expect(h.reserve).not.toHaveBeenCalled();
    expect(h.enqueueCharacterEvidence).not.toHaveBeenCalled();
  });

  it("does not charge a light collection it skips", async () => {
    const beforeReserve = vi.fn().mockResolvedValue({ allowed: true as const });
    const h = harness(
      new Date("2026-09-16T11:55:00.000Z"),
      false,
      beforeReserve
    );
    h.getCompleted.mockResolvedValue({
      run: {
        id: "run-0",
        key,
        completedAt: new Date("2026-09-16T11:55:00.000Z"),
        limitationCode: null,
        parseLimitationCode: null
      },
      kills: [
        {
          raidId: "42",
          raidName: "The Tidebound Grotto",
          killedAt: "2026-09-16T10:00:00.000Z",
          fightUrl: "https://www.warcraftlogs.com/reports/example#fight=9"
        }
      ]
    });

    await expect(h.run()).resolves.toMatchObject({
      mode: "light",
      queued: false
    });
    expect(beforeReserve).not.toHaveBeenCalled();
    expect(h.reserve).not.toHaveBeenCalled();
  });

  it("refuses before reserving when the charge gate says no", async () => {
    const beforeReserve = vi.fn().mockResolvedValue({
      allowed: false as const,
      retryAfterSeconds: 7
    });
    const h = harness(
      new Date("2026-09-16T11:00:00.000Z"),
      false,
      beforeReserve
    );

    await expect(h.run()).resolves.toMatchObject({
      queued: false,
      rateLimited: { retryAfterSeconds: 7 }
    });
    expect(h.reserve).not.toHaveBeenCalled();
  });

  it("logs only a static reason when it skips a light collection", async () => {
    const h = harness(new Date("2026-09-16T11:55:00.000Z"));
    h.getCompleted.mockResolvedValue({
      run: {
        id: "run-0",
        key,
        completedAt: new Date("2026-09-16T11:55:00.000Z"),
        limitationCode: null,
        parseLimitationCode: null
      },
      kills: [
        {
          raidId: "42",
          raidName: "The Tidebound Grotto",
          killedAt: "2026-09-16T10:00:00.000Z",
          fightUrl: "https://www.warcraftlogs.com/reports/example#fight=9"
        }
      ]
    });
    const info = vi.fn();

    await refreshCharacter({
      key,
      origin: "refresh",
      root: null,
      at,
      cooldownMs,
      repositories: { evidence: h } as never,
      queue: { enqueueCharacterEvidence: h.enqueueCharacterEvidence },
      logger: { info }
    });

    expect(info).toHaveBeenCalledWith({
      event: "light_collection_skipped",
      reason: "all_domains_fresh_terminal"
    });
  });

  it("joins an active collection instead of skipping its light refresh", async () => {
    const h = harness(new Date("2026-09-16T11:55:00.000Z"));
    h.getCompleted.mockResolvedValue({
      run: {
        id: "run-0",
        key,
        completedAt: new Date("2026-09-16T11:55:00.000Z"),
        limitationCode: null,
        parseLimitationCode: null
      },
      kills: [
        {
          raidId: "42",
          raidName: "The Tidebound Grotto",
          killedAt: "2026-09-16T10:00:00.000Z",
          fightUrl: "https://www.warcraftlogs.com/reports/example#fight=9"
        }
      ]
    });
    h.listStatus.mockResolvedValue([{ status: "running" }]);
    h.reserve.mockResolvedValue({
      kind: "active",
      run: { id: "run-active", key, status: "running" }
    });

    await h.run();

    expect(h.reserve).toHaveBeenCalled();
    expect(h.enqueueCharacterEvidence).not.toHaveBeenCalled();
  });

  it.each([
    {
      name: "a newly persisted kill has no terminal marks",
      change: (h: ReturnType<typeof harness>) =>
        h.getCompleted.mockResolvedValue({
          run: {
            id: "run-0",
            key,
            completedAt: new Date("2026-09-16T11:55:00.000Z"),
            limitationCode: null,
            parseLimitationCode: null
          },
          kills: [
            {
              raidId: "43",
              raidName: "The Tidebound Grotto",
              killedAt: "2026-09-16T10:00:00.000Z",
              fightUrl: "https://www.warcraftlogs.com/reports/new#fight=10"
            }
          ]
        })
    },
    {
      name: "a catalogue change invalidates a terminal domain",
      change: (h: ReturnType<typeof harness>) =>
        h.terminalTiers.mockResolvedValue([
          { raidId: "42", domain: "kills" },
          { raidId: "42", domain: "parses" }
        ])
    },
    {
      name: "a content-window change reopens a historical tier",
      change: (h: ReturnType<typeof harness>) => {
        h.terminalTiers.mockResolvedValue([
          { raidId: "42", domain: "kills" },
          { raidId: "42", domain: "parses" }
        ]);
        h.getCompleted.mockResolvedValue({
          run: {
            id: "run-0",
            key,
            completedAt: new Date("2026-09-16T11:55:00.000Z"),
            limitationCode: null,
            parseLimitationCode: null
          },
          kills: [
            {
              raidId: "42",
              raidName: "The Eternal Palace",
              killedAt: "2019-08-01T21:31:40.000Z",
              fightUrl: "https://www.warcraftlogs.com/reports/example#fight=9"
            }
          ]
        });
      }
    },
    {
      name: "the clean kill scan has expired",
      change: (h: ReturnType<typeof harness>) =>
        h.storedEvidenceTiers.mockResolvedValue({
          kills: [],
          wipes: [],
          lastCleanKillScanAt: "2026-09-16T11:44:59.999Z"
        })
    },
    {
      name: "a scan limitation is still disclosed",
      change: (h: ReturnType<typeof harness>) =>
        h.getCompleted.mockResolvedValue({
          run: {
            id: "run-0",
            key,
            completedAt: new Date("2026-09-16T11:55:00.000Z"),
            limitationCode: "request_cap",
            parseLimitationCode: null
          },
          kills: []
        })
    },
    {
      name: "a parse limitation leaves kill collection open",
      change: (h: ReturnType<typeof harness>) =>
        h.getCompleted.mockResolvedValue({
          run: {
            id: "run-0",
            key,
            completedAt: new Date("2026-09-16T11:55:00.000Z"),
            limitationCode: null,
            parseLimitationCode: "parse_request_cap"
          },
          kills: []
        })
    },
    {
      name: "an unhydrated exact fight remains",
      change: (h: ReturnType<typeof harness>) =>
        h.hydratedFightUrls.mockResolvedValue([])
    },
    {
      name: "a tier best collected before its newest kill remains",
      change: (h: ReturnType<typeof harness>) =>
        h.collectedTierZones.mockResolvedValue([
          ["42", "2026-09-16T09:59:59.999Z"]
        ])
    }
  ])("queues a light collection when $name", async ({ change }) => {
    const h = harness(new Date("2026-09-16T11:55:00.000Z"));
    h.getCompleted.mockResolvedValue({
      run: {
        id: "run-0",
        key,
        completedAt: new Date("2026-09-16T11:55:00.000Z"),
        limitationCode: null,
        parseLimitationCode: null
      },
      kills: [
        {
          raidId: "42",
          raidName: "The Tidebound Grotto",
          killedAt: "2026-09-16T10:00:00.000Z",
          fightUrl: "https://www.warcraftlogs.com/reports/example#fight=9"
        }
      ]
    });
    change(h);

    await h.run();

    expect(h.enqueueCharacterEvidence).toHaveBeenCalledWith(
      "run-1",
      expect.objectContaining({ mode: "light", priority: 0 })
    );
  });

  it("reports the collection it refreshed from", async () => {
    const lastCompletedAt = new Date("2026-09-16T11:00:00.000Z");
    const h = harness(lastCompletedAt);

    await expect(h.run()).resolves.toMatchObject({
      lastCollectedAt: lastCompletedAt
    });
  });

  it("measures the database work it does", async () => {
    // Break caught: refresh is the one path a reader can trigger collection
    // from, so an unmeasured one leaves the load it causes invisible in the
    // logs while every other endpoint reports its breakdown.
    const h = harness(new Date("2026-09-16T11:00:00.000Z"));
    let ticks = 0;
    const scope = createMeasurementScope(() => (ticks += 5));

    await refreshCharacter({
      key,
      origin: "refresh",
      root: null,
      at,
      cooldownMs,
      scope,
      repositories: {
        evidence: {
          reserve: h.reserve,
          getCompleted: h.getCompleted,
          markEnqueued: h.markEnqueued
        }
      } as never,
      queue: { enqueueCharacterEvidence: h.enqueueCharacterEvidence }
    });

    expect(scope.totals()).toMatchObject({ dbCalls: 3 });
  });

  it("joins a collection already running rather than queuing a second", async () => {
    // Break caught: a refresh pressed while collection is in flight must not
    // stack another run against a rate-limited upstream.
    const h = harness(new Date("2026-09-16T11:00:00.000Z"));
    h.reserve.mockResolvedValue({
      kind: "active",
      run: { id: "run-active", key, status: "running" }
    });

    await expect(h.run()).resolves.toMatchObject({ mode: "full" });

    expect(h.enqueueCharacterEvidence).not.toHaveBeenCalled();
  });

  it("clears every terminal mark before reserving a rebuild", async () => {
    const h = harness(new Date("2026-09-16T11:00:00.000Z"), true);

    await expect(h.run()).resolves.toMatchObject({
      mode: "rebuild",
      clearedTiers: 3
    });

    expect(h.clearTerminalTiers).toHaveBeenCalledWith(key);
  });

  it("does not clear terminal marks on an ordinary refresh", async () => {
    // The reader-facing control must never re-collect a character's history.
    const h = harness(new Date("2026-09-16T11:00:00.000Z"));

    await h.run();

    expect(h.clearTerminalTiers).not.toHaveBeenCalled();
  });

  it("does not clear terminal marks inside the cooldown either", async () => {
    const h = harness(new Date("2026-09-16T11:55:00.000Z"));

    await expect(h.run()).resolves.toMatchObject({ mode: "light" });

    expect(h.clearTerminalTiers).not.toHaveBeenCalled();
  });

  it("queues a rebuild as one ordinary run, not a whole history at once", async () => {
    // The flag is the whole mechanism. One character spans 353 reports and no
    // single run can afford that, so the backlog drains across as many runs as
    // the budget allows.
    const h = harness(new Date("2026-09-16T11:00:00.000Z"), true);

    await h.run();

    expect(h.enqueueCharacterEvidence).toHaveBeenCalledTimes(1);
    expect(h.enqueueCharacterEvidence).toHaveBeenCalledWith(
      "run-1",
      expect.objectContaining({ mode: "full", priority: 0 })
    );
  });

  it("reserves with the origin its caller names", async () => {
    // Three callers share this function and nothing in it can tell them
    // apart, so the run records what the caller said it was (#708).
    const h = harness(new Date("2026-09-16T11:00:00.000Z"), true);

    await h.run();

    expect(h.reserve).toHaveBeenCalledWith(
      expect.objectContaining({ origin: "rebuild" })
    );
  });
});

describe("refreshCharacter correlation id (#866)", () => {
  const requestId = "0f8fad5b-d9cb-469f-a165-70867728950e";

  it("records the request's id on the run it reserves and the job it queues", async () => {
    const h = harness(null);

    await attributeThrottlesTo({ correlationId: requestId }, h.run);

    expect(h.reserve).toHaveBeenCalledWith(
      expect.objectContaining({ correlationId: requestId })
    );
    expect(h.enqueueCharacterEvidence).toHaveBeenCalledWith(
      "run-1",
      expect.objectContaining({ correlationId: requestId })
    );
  });

  it("passes no id outside a request", async () => {
    const h = harness(null);

    await attributeThrottlesTo({ runId: "run-0" }, h.run);

    expect(h.reserve.mock.calls[0]![0].correlationId).toBeUndefined();
    expect(
      h.enqueueCharacterEvidence.mock.calls[0]![1].correlationId
    ).toBeUndefined();
  });
});
