import { describe, expect, it, vi } from "vitest";

import { startApplicantCollection } from "./start-applicant-collection";

const key = { region: "eu" as const, realm: "silvermoon", name: "rinn" };

describe("startApplicantCollection", () => {
  it("admits discovery without placing the upstream root in the job", async () => {
    // Break caught: applicant submissions persisted private upstream identity.
    const enqueue = vi.fn().mockResolvedValue("discovery-job");
    const reserve = vi.fn().mockResolvedValue({
      kind: "reserved",
      run: { id: "discovery-run" }
    });
    const getCharacter = vi.fn().mockResolvedValue({
      key,
      displayName: "Rinn",
      className: "Mage",
      level: 80,
      guild: null,
      declaredMain: null,
      ownerId: "private-owner",
      profileGuess: "private-discord-profile"
    });
    await expect(
      startApplicantCollection({
        key,
        observedAt: new Date("2026-09-27T12:00:00.000Z"),
        discoveryFreshnessHours: 24,
        evidenceFreshnessHours: 24,
        repositories: {
          suppressions: { isActive: vi.fn().mockResolvedValue(false) },
          searchReservations: {
            reserve,
            markEnqueued: vi.fn(),
            cancel: vi.fn()
          },
          evidence: { reserve: vi.fn().mockResolvedValue({ kind: "fresh" }) }
        } as never,
        queue: {
          enqueue,
          enqueueCharacterEvidence: vi.fn(),
          promoteCharacterEvidence: vi.fn()
        },
        raiderio: { getCharacter }
      })
    ).resolves.toBe("started");
    // Told apart from the bot's own searches, which share its caller class.
    expect(reserve.mock.calls[0]![0]).toMatchObject({
      callerClass: "bot",
      startedFrom: "applicant_sheet"
    });
    expect(getCharacter).toHaveBeenCalledExactlyOnceWith(key);
    expect(enqueue.mock.calls).toEqual([
      [
        {
          runId: "discovery-run",
          key,
          enqueuedAt: expect.any(String)
        }
      ]
    ]);
  });

  it("reserves evidence as an applicant sheet submission", async () => {
    // Break caught: nothing recorded why a run was queued, so a queue backed
    // up by applicant submissions could not be told from one backed up by
    // readers (#708).
    const enqueueCharacterEvidence = vi.fn().mockResolvedValue("job-1");
    const reserve = vi.fn().mockResolvedValue({
      kind: "reserved",
      run: { id: "evidence-run" }
    });

    await startApplicantCollection({
      key,
      observedAt: new Date("2026-09-27T12:00:00.000Z"),
      discoveryFreshnessHours: 24,
      evidenceFreshnessHours: 24,
      repositories: {
        suppressions: { isActive: vi.fn().mockResolvedValue(false) },
        searchReservations: {
          reserve: vi.fn().mockResolvedValue({ kind: "fresh" })
        },
        evidence: { reserve, markEnqueued: vi.fn() }
      } as never,
      queue: {
        enqueue: vi.fn(),
        promoteCharacterEvidence: vi.fn(),
        enqueueCharacterEvidence
      },
      raiderio: { getCharacter: vi.fn() }
    });

    expect(enqueueCharacterEvidence).toHaveBeenCalledWith(
      "evidence-run",
      expect.objectContaining({ priority: 30 })
    );
    expect(reserve).toHaveBeenCalledWith(
      // The applicant is the root of its own discovery.
      expect.objectContaining({ key, origin: "applicant_sheet", root: key })
    );
  });
});

it.each(["active", "fresh"] as const)(
  "applicant reader promotes a joined %s background run and preserves light repairs",
  async (kind) => {
    const run = {
      id: "background-run",
      origin: "refresh",
      status: "queued",
      queueJobId: "background-job" as string | null,
      lightRefresh: true
    };
    const reserve = vi
      .fn()
      .mockImplementation(async () => ({ kind, run, active: run }));
    const queue = {
      enqueue: vi.fn(),
      enqueueCharacterEvidence: vi.fn().mockResolvedValue("repaired-job"),
      promoteCharacterEvidence: vi.fn()
    };
    const markEnqueued = vi.fn();
    const input = {
      key,
      observedAt: new Date(),
      discoveryFreshnessHours: 24,
      evidenceFreshnessHours: 24,
      repositories: {
        suppressions: { isActive: vi.fn().mockResolvedValue(false) },
        searchReservations: {
          reserve: vi.fn().mockResolvedValue({ kind: "fresh" })
        },
        evidence: { reserve, markEnqueued }
      } as never,
      queue,
      raiderio: { getCharacter: vi.fn() }
    };
    await startApplicantCollection(input);
    expect(queue.promoteCharacterEvidence).toHaveBeenCalledWith(
      "background-job",
      30
    );
    expect(queue.enqueueCharacterEvidence).not.toHaveBeenCalled();
    run.queueJobId = null;
    await startApplicantCollection(input);
    expect(queue.enqueueCharacterEvidence).toHaveBeenCalledWith(
      "background-run",
      expect.objectContaining({ mode: "light", priority: 30 })
    );
    expect(run.origin).toBe("refresh");
  }
);

describe("why a collection is unavailable (#872)", () => {
  const upstream = new Error("raiderio_down");
  const queueDown = new Error("queue_down");
  const start = (
    kind: string,
    failing: "getCharacter" | "enqueue" | null,
    onUnavailable?: Parameters<
      typeof startApplicantCollection
    >[0]["onUnavailable"]
  ) => {
    const cancel = vi.fn();
    const result = startApplicantCollection({
      key,
      observedAt: new Date("2026-09-27T12:00:00.000Z"),
      discoveryFreshnessHours: 24,
      evidenceFreshnessHours: 24,
      repositories: {
        suppressions: { isActive: vi.fn().mockResolvedValue(false) },
        searchReservations: {
          reserve: vi.fn().mockResolvedValue({ kind, run: { id: "run" } }),
          markEnqueued: vi.fn(),
          cancel
        },
        evidence: { reserve: vi.fn().mockResolvedValue({ kind: "fresh" }) }
      } as never,
      queue: {
        enqueue: vi.fn(async () => {
          if (failing === "enqueue") throw queueDown;
          return "job";
        }),
        enqueueCharacterEvidence: vi.fn(),
        promoteCharacterEvidence: vi.fn()
      },
      raiderio: {
        getCharacter: vi.fn(async () => {
          if (failing === "getCharacter") throw upstream;
          return {} as never;
        })
      },
      ...(onUnavailable ? { onUnavailable } : {})
    });
    return { result, cancel };
  };

  it.each([
    ["rate_limited", null, "reservation_refused", undefined, 0],
    ["negative", null, "reservation_refused", undefined, 0],
    ["not_due", null, "reservation_refused", undefined, 0],
    ["reserved", "getCharacter", "raiderio_failed", upstream, 1],
    ["reserved", "enqueue", "queue_failed", queueDown, 0]
  ] as const)(
    "tells a %s reservation failing at %s as %s",
    async (kind, failing, reason, error, cancels) => {
      const onUnavailable = vi.fn();
      const { result, cancel } = start(kind, failing, onUnavailable);
      await expect(result).resolves.toBe("unavailable");
      expect(onUnavailable).toHaveBeenCalledExactlyOnceWith(reason, error);
      expect(cancel).toHaveBeenCalledTimes(cancels);

      // Break caught: an observer that throws must not turn a deferral into
      // an error, nor skip the cancellation.
      const throwing = start(kind, failing, () => {
        throw new Error("observer_failed");
      });
      await expect(throwing.result).resolves.toBe("unavailable");
      expect(throwing.cancel).toHaveBeenCalledTimes(cancels);
    }
  );

  it("says nothing when the collection starts", async () => {
    const onUnavailable = vi.fn();
    await expect(start("reserved", null, onUnavailable).result).resolves.toBe(
      "started"
    );
    expect(onUnavailable).not.toHaveBeenCalled();
  });
});
