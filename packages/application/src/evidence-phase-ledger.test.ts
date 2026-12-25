import { describe, expect, it, vi } from "vitest";

import {
  createEvidencePhaseLedger,
  evidencePhasePlans,
  type EvidencePhaseId,
  type EvidencePhaseState
} from "./evidence-phase-ledger";

describe("evidence phase ledger", () => {
  it("refines a completed phase when a later identity encounters a limitation", async () => {
    const persist = vi.fn().mockResolvedValue(undefined);
    const ledger = createEvidencePhaseLedger({
      plan: evidencePhasePlans.warcraftLogs({
        scan: true,
        tierBests: false,
        fightParses: true
      }),
      now: () => new Date("2026-09-22T10:00:00.000Z"),
      persist
    });
    await ledger.transition("warcraft_logs_identity_resolution", "skipped");
    await ledger.transition("warcraft_logs_history", "active");
    await ledger.transition("warcraft_logs_history", "completed");
    await ledger.transition("warcraft_logs_ranking_identities", "active");
    await ledger.transition(
      "warcraft_logs_history",
      "limited",
      "history_limit"
    );
    expect(persist).toHaveBeenLastCalledWith([
      expect.objectContaining({
        id: "warcraft_logs_history",
        state: "limited",
        limitationCode: "history_limit"
      })
    ]);
  });
  it("skips unrequested earlier phases when a later request starts", async () => {
    const persist = vi.fn().mockResolvedValue(undefined);
    const ledger = createEvidencePhaseLedger({
      plan: evidencePhasePlans.warcraftLogs({
        scan: true,
        tierBests: true,
        fightParses: true
      }),
      now: () => new Date("2026-09-22T10:00:00.000Z"),
      persist
    });
    await ledger.seed();
    await ledger.transition("warcraft_logs_identity_resolution", "skipped");
    await ledger.transition("warcraft_logs_history", "active");
    await ledger.transition("warcraft_logs_history", "completed");
    await ledger.transition("warcraft_logs_fight_parses", "active");
    await ledger.transition("warcraft_logs_fight_parses", "completed");

    expect(persist).toHaveBeenCalledWith([
      expect.objectContaining({
        id: "warcraft_logs_tier_bests",
        state: "skipped"
      }),
      expect.objectContaining({
        id: "warcraft_logs_fight_parses",
        state: "active"
      })
    ]);
  });
  it("seeds only an applicable plan and coalesces repeated active notices", async () => {
    // Break caught: an impossible provider phase could remain pending forever,
    // or a history scan could write once per page instead of once per state.
    const persist = vi.fn().mockResolvedValue(undefined);
    const ledger = createEvidencePhaseLedger({
      plan: evidencePhasePlans.warcraftLogs({
        scan: true,
        tierBests: false,
        fightParses: true
      }),
      now: () => new Date("2026-09-22T10:00:00.000Z"),
      persist
    });

    await ledger.seed();
    await ledger.transition("warcraft_logs_identity_resolution", "active");
    await ledger.transition("warcraft_logs_identity_resolution", "completed");
    await ledger.transition("warcraft_logs_history", "active");
    await ledger.transition("warcraft_logs_history", "active");

    expect(persist).toHaveBeenCalledTimes(4);
    expect(persist).toHaveBeenNthCalledWith(1, [
      { id: "warcraft_logs_identity_resolution", state: "pending" },
      { id: "warcraft_logs_history", state: "pending" },
      { id: "warcraft_logs_fight_parses", state: "pending" },
      { id: "warcraft_logs_ranking_identities", state: "pending" },
      { id: "publication", state: "pending" }
    ]);
    expect(persist).toHaveBeenNthCalledWith(4, [
      {
        id: "warcraft_logs_history",
        state: "active",
        startedAt: new Date("2026-09-22T10:00:00.000Z")
      }
    ]);
  });

  it("rejects out-of-order and arbitrary transitions", async () => {
    // Break caught: callers could fabricate a completed publication or write
    // a row outside the approved phase plan.
    const ledger = createEvidencePhaseLedger({
      plan: evidencePhasePlans.warcraftLogs({
        scan: true,
        tierBests: false,
        fightParses: false
      }),
      now: () => new Date("2026-09-22T10:00:00.000Z"),
      persist: async () => undefined
    });
    await ledger.seed();

    await expect(ledger.transition("publication", "completed")).rejects.toThrow(
      "evidence_phase_transition_invalid"
    );
    await expect(
      ledger.transition("blizzard_achievements", "active")
    ).rejects.toThrow("evidence_phase_unknown");
  });

  it("retains active work on an unknown stop and marks known cancellation", async () => {
    // Break caught: interruption could be presented as either finished or
    // resumable when neither fact is known.
    const persist = vi.fn().mockResolvedValue(undefined);
    const ledger = createEvidencePhaseLedger({
      plan: evidencePhasePlans.warcraftLogs({
        scan: true,
        tierBests: false,
        fightParses: false
      }),
      now: () => new Date("2026-09-22T10:00:00.000Z"),
      persist
    });
    await ledger.seed();
    await ledger.transition("warcraft_logs_identity_resolution", "skipped");
    await ledger.transition("warcraft_logs_history", "active");
    await ledger.unknownStop();
    await ledger.cancelActive();

    expect(persist).toHaveBeenLastCalledWith([
      {
        id: "warcraft_logs_history",
        state: "cancelled",
        startedAt: new Date("2026-09-22T10:00:00.000Z"),
        completedAt: new Date("2026-09-22T10:00:00.000Z")
      }
    ]);
  });

  describe("saving (#1026)", () => {
    // The storage rule of `recordPhaseTransitions`: all of a write or none.
    const storable: Record<string, readonly string[]> = {
      pending: ["active", "skipped"],
      active: ["completed", "limited", "failed", "cancelled"],
      completed: ["limited"],
      limited: ["active"]
    };
    function storedLedger(
      initial: Partial<Record<EvidencePhaseId, EvidencePhaseState>> = {}
    ) {
      const plan = evidencePhasePlans.warcraftLogs({
        scan: true,
        tierBests: true,
        fightParses: true
      });
      const stored = new Map<string, EvidencePhaseState>(
        plan.map((id) => [id, initial[id] ?? "pending"])
      );
      const writes: string[][] = [];
      const failing = { next: 0 };
      const ledger = createEvidencePhaseLedger({
        plan,
        initialPhases: plan.map((id) => ({
          id,
          state: stored.get(id)!,
          startedAt: null,
          completedAt: null,
          limitationCode: null
        })),
        now: () => new Date("2026-09-22T10:00:00.000Z"),
        persist: async (phases) => {
          writes.push(phases.map(({ id, state }) => `${id}:${state}`));
          if (failing.next > 0) {
            failing.next -= 1;
            throw new Error("write_failed");
          }
          for (const { id, state } of phases) {
            const current = stored.get(id)!;
            if (current !== state && !storable[current]?.includes(state))
              throw new Error("character_evidence_phase_not_found");
          }
          for (const { id, state } of phases) stored.set(id, state);
        },
        reload: async () => [...stored].map(([id, state]) => ({ id, state }))
      });
      return { ledger, stored, writes, failing };
    }

    it("writes only what changed, however many phases have finished", async () => {
      const { ledger, writes } = storedLedger();
      await ledger.transition("warcraft_logs_identity_resolution", "active");
      await ledger.transition("warcraft_logs_identity_resolution", "completed");
      await ledger.transition("warcraft_logs_history", "active");
      expect(writes).toEqual([
        ["warcraft_logs_identity_resolution:active"],
        ["warcraft_logs_identity_resolution:completed"],
        ["warcraft_logs_history:active"]
      ]);
    });

    it("saves moves made together in one write", async () => {
      const { ledger, writes } = storedLedger({
        warcraft_logs_identity_resolution: "completed",
        warcraft_logs_history: "active"
      });
      await ledger.transitionAll([
        { id: "warcraft_logs_history", state: "completed" },
        { id: "warcraft_logs_fight_parses", state: "active" }
      ]);
      await ledger.transition("warcraft_logs_fight_parses", "completed");
      expect(writes).toEqual([
        [
          "warcraft_logs_history:completed",
          "warcraft_logs_tier_bests:skipped",
          "warcraft_logs_fight_parses:active"
        ],
        ["warcraft_logs_fight_parses:completed"]
      ]);
    });

    it("still saves the legal moves beside a refused one", async () => {
      const { ledger, stored } = storedLedger({
        warcraft_logs_identity_resolution: "completed",
        warcraft_logs_history: "cancelled"
      });
      await expect(
        ledger.transitionAll([
          { id: "warcraft_logs_history", state: "completed" },
          { id: "warcraft_logs_tier_bests", state: "active" }
        ])
      ).rejects.toThrow("evidence_phase_transition_invalid");
      expect(stored.get("warcraft_logs_history")).toBe("cancelled");
      expect(stored.get("warcraft_logs_tier_bests")).toBe("active");
    });

    it("stores overlapping calls' moves in order", async () => {
      const { ledger, writes } = storedLedger();
      await Promise.all([
        ledger.transition("warcraft_logs_identity_resolution", "active"),
        ledger.transition("warcraft_logs_identity_resolution", "completed")
      ]);
      expect(writes).toEqual([
        ["warcraft_logs_identity_resolution:active"],
        ["warcraft_logs_identity_resolution:completed"]
      ]);
    });

    it("skips every pending phase in one write", async () => {
      const { ledger, writes } = storedLedger();
      await ledger.skipPendingBefore("warcraft_logs_fight_parses");
      await ledger.skipPending();
      await ledger.skipPending();
      expect(writes).toEqual([
        [
          "warcraft_logs_identity_resolution:skipped",
          "warcraft_logs_history:skipped",
          "warcraft_logs_tier_bests:skipped"
        ],
        [
          "warcraft_logs_fight_parses:skipped",
          "warcraft_logs_ranking_identities:skipped"
        ]
      ]);
    });

    it("carries a failed write in the next transition", async () => {
      const { ledger, stored, writes, failing } = storedLedger({
        warcraft_logs_identity_resolution: "active"
      });
      failing.next = 1;
      await expect(
        ledger.transition("warcraft_logs_identity_resolution", "completed")
      ).rejects.toThrow("write_failed");
      await ledger.transition("warcraft_logs_history", "active");
      expect(writes.at(-1)).toEqual([
        "warcraft_logs_identity_resolution:completed",
        "warcraft_logs_history:active"
      ]);
      expect(stored.get("warcraft_logs_identity_resolution")).toBe("completed");
    });

    it("stores the start it missed before an end storage would refuse", async () => {
      // Break caught: `pending` straight to `completed` is refused, and since
      // a write is all or nothing it would block every later phase too.
      const { ledger, stored, writes, failing } = storedLedger();
      failing.next = 1;
      await expect(
        ledger.transition("warcraft_logs_identity_resolution", "active")
      ).rejects.toThrow("write_failed");
      await ledger.transition("warcraft_logs_identity_resolution", "completed");
      expect(writes.slice(1)).toEqual([
        ["warcraft_logs_identity_resolution:active"],
        ["warcraft_logs_identity_resolution:completed"]
      ]);
      expect(stored.get("warcraft_logs_identity_resolution")).toBe("completed");
    });

    it("carries a lost last write even when nothing is left to skip", async () => {
      const { ledger, stored, failing } = storedLedger({
        warcraft_logs_identity_resolution: "completed",
        warcraft_logs_history: "completed",
        warcraft_logs_tier_bests: "completed",
        warcraft_logs_fight_parses: "completed",
        warcraft_logs_ranking_identities: "active"
      });
      failing.next = 1;
      await expect(
        ledger.transition("warcraft_logs_ranking_identities", "completed")
      ).rejects.toThrow("write_failed");
      await ledger.skipPending();
      expect(stored.get("warcraft_logs_ranking_identities")).toBe("completed");
    });

    it("sends again what a database crash made storage forget (#1029)", async () => {
      // Break caught: phase writes do not wait for the disk. With one start
      // forgotten, storage refused its end and every later phase with it, so
      // a run could publish Cutting Edges and still read as never collected.
      const { ledger, stored } = storedLedger();
      await ledger.transition("warcraft_logs_identity_resolution", "active");
      await ledger.transition("warcraft_logs_identity_resolution", "completed");
      await ledger.transition("warcraft_logs_history", "active");
      stored.set("warcraft_logs_identity_resolution", "pending");
      stored.set("warcraft_logs_history", "pending");

      await ledger.transitionAll([
        { id: "warcraft_logs_history", state: "limited", limitationCode: "x" },
        { id: "warcraft_logs_tier_bests", state: "active" }
      ]);
      await ledger.transition("warcraft_logs_tier_bests", "completed");

      expect(Object.fromEntries(stored)).toMatchObject({
        warcraft_logs_identity_resolution: "completed",
        warcraft_logs_history: "limited",
        warcraft_logs_tier_bests: "completed"
      });
    });

    it("does not notice when a phase's last move is forgotten", async () => {
      // Accepted (#1029): nothing later touches the phase, so nothing is
      // refused, and the progress shown stays a step behind. The one step read
      // after publication, `blizzard_achievements` completed, is stored with a
      // commit that waits for the disk instead.
      const { ledger, stored } = storedLedger();
      await ledger.transition("warcraft_logs_identity_resolution", "active");
      await ledger.transition("warcraft_logs_identity_resolution", "completed");
      stored.set("warcraft_logs_identity_resolution", "active");

      await ledger.transition("warcraft_logs_history", "active");
      await ledger.transition("warcraft_logs_history", "completed");
      expect(Object.fromEntries(stored)).toMatchObject({
        warcraft_logs_identity_resolution: "active",
        warcraft_logs_history: "completed"
      });
    });

    it("gives up when storage holds a state nothing may follow", async () => {
      const { ledger, stored, writes } = storedLedger();
      await ledger.transition("warcraft_logs_identity_resolution", "active");
      // Nothing may follow `failed`, so storage refuses the second try too.
      stored.set("warcraft_logs_identity_resolution", "failed");
      await expect(
        ledger.transition("warcraft_logs_identity_resolution", "completed")
      ).rejects.toThrow("evidence_phase_storage_diverged");
      expect(writes).toHaveLength(2);
    });

    it("resumes from stored phases, reopening a limited one", async () => {
      const { ledger, stored, writes } = storedLedger({
        warcraft_logs_identity_resolution: "limited",
        warcraft_logs_history: "completed"
      });
      await ledger.transition("warcraft_logs_identity_resolution", "active");
      await ledger.transition("warcraft_logs_identity_resolution", "completed");
      await ledger.transition("warcraft_logs_history", "active");
      await ledger.transition("warcraft_logs_history", "limited", "x");
      expect(writes).toHaveLength(3);
      expect(stored.get("warcraft_logs_history")).toBe("limited");
    });

    it("refuses to skip a phase stored as active, as storage does", async () => {
      // Break caught: a move storage never accepts would be carried for ever
      // and take every later phase's write down with it.
      const { ledger, stored, writes } = storedLedger({
        warcraft_logs_identity_resolution: "active"
      });
      await expect(
        ledger.transition("warcraft_logs_identity_resolution", "skipped")
      ).rejects.toThrow("evidence_phase_transition_invalid");
      expect(writes).toEqual([]);
      await ledger.transition("warcraft_logs_identity_resolution", "completed");
      expect(stored.get("warcraft_logs_identity_resolution")).toBe("completed");
    });
  });
});
