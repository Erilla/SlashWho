import type { BlizzardGateway } from "@slashwho/blizzard";
import {
  discoverFingerprintMatches,
  type CharacterKey,
  type FingerprintGateway
} from "@slashwho/domain";
import { describe, expect, it } from "vitest";

import { createBlizzardFingerprintAdapter } from "./blizzard-fingerprint-adapter";
import { PREPAID_BLOCK_LIFE_MS } from "./prepaid-requests";

function key(name: string): CharacterKey {
  return { region: "eu", realm: "silvermoon", name };
}

describe("createBlizzardFingerprintAdapter", () => {
  it("reserves concurrent reads in call order and never beyond the cap", async () => {
    // Break caught: reads in flight together each passing the cap check before
    // any of them had recorded, overspending the reservation; or a later
    // candidate taking the last request ahead of an earlier one, which leaves
    // the sweep's resume cursor either skipping or re-reading a candidate.
    const answered: string[] = [];
    let recorded = 0;
    const gateway = {
      async getAchievementFingerprint(
        target: CharacterKey,
        _signal?: AbortSignal,
        onProfileRequest?: () => Promise<void> | void
      ) {
        // Later calls reach the client first, as they can under a limiter.
        const turns = 10 - Number(target.name.slice(1));
        for (let tick = 0; tick < turns; tick += 1) await Promise.resolve();
        await onProfileRequest?.();
        answered.push(target.name);
        return new Map<number, number>();
      }
    } as unknown as BlizzardGateway;
    const adapter = createBlizzardFingerprintAdapter(gateway, {
      requestCap: 3,
      now: () => new Date(0),
      chargeRequests: async (count) => {
        await Promise.resolve();
        recorded += count;
      }
    });

    const results = await Promise.allSettled(
      ["c0", "c1", "c2", "c3", "c4"].map((name) =>
        adapter.getAchievementFingerprint(key(name))
      )
    );

    expect(results.map((result) => result.status)).toEqual([
      "fulfilled",
      "fulfilled",
      "fulfilled",
      "rejected",
      "rejected"
    ]);
    expect(results[3]).toMatchObject({
      reason: { kind: "fingerprint_cap_reached" }
    });
    expect(recorded).toBe(3);
    expect(answered.sort()).toEqual(["c0", "c1", "c2"]);
  });

  it("charges a call's further requests against the same cap", async () => {
    // Break caught: the prepaid first request letting a multi-request call run
    // past the cap on its later requests.
    let recorded = 0;
    const gateway = {
      async getAchievementFingerprint(
        _target: CharacterKey,
        _signal?: AbortSignal,
        onProfileRequest?: () => Promise<void> | void
      ) {
        await onProfileRequest?.();
        await onProfileRequest?.();
        return new Map<number, number>();
      }
    } as unknown as BlizzardGateway;
    const adapter = createBlizzardFingerprintAdapter(gateway, {
      requestCap: 3,
      now: () => new Date(0),
      chargeRequests: async (count) => {
        recorded += count;
      }
    });

    await expect(adapter.getAchievementFingerprint(key("c0"))).resolves.toEqual(
      new Map()
    );
    await expect(
      adapter.getAchievementFingerprint(key("c1"))
    ).rejects.toMatchObject({ kind: "fingerprint_cap_reached" });
    expect(recorded).toBe(3);
  });

  describe("driving a sweep", () => {
    const root = key("root");
    const names = Array.from(
      { length: 30 },
      (_unused, index) =>
        `member${String.fromCharCode(97 + index / 10)}${index % 10}`
    );
    const fingerprint = new Map(
      Array.from({ length: 200 }, (_unused, index) => [index + 1, index])
    );

    /**
     * Candidate reads reach the client newest first within each window, and so
     * draw on the budget and settle out of candidate order.
     */
    function blizzard(sent: string[], onSent: () => void = () => {}) {
      return {
        async getGuildRoster(
          _root: CharacterKey,
          _signal?: AbortSignal,
          onProfileRequest?: () => Promise<void> | void
        ) {
          await onProfileRequest?.();
          return names.map((name) => ({
            key: key(name),
            displayName: name,
            className: "Mage",
            level: 80,
            guild: null
          }));
        },
        async getAchievementFingerprint(
          target: CharacterKey,
          _signal?: AbortSignal,
          onProfileRequest?: () => Promise<void> | void
        ) {
          const turns = 20 * (10 - (names.indexOf(target.name) % 10));
          for (let tick = 0; tick < turns; tick += 1) await Promise.resolve();
          await onProfileRequest?.();
          if (target.name !== root.name) {
            sent.push(target.name);
            onSent();
          }
          return fingerprint;
        }
      } as unknown as BlizzardGateway;
    }

    function sweep(
      gateway: FingerprintGateway,
      resumeAfter?: string,
      signal?: AbortSignal
    ) {
      return discoverFingerprintMatches(root, gateway, {
        requestCap: Number.MAX_SAFE_INTEGER,
        minimumCommon: 200,
        minimumIdenticalPercent: 20,
        findSuppressed: async () => [],
        readConcurrency: 10,
        retryDelayMs: () => 0,
        ...(signal ? { signal } : {}),
        ...(resumeAfter === undefined ? {} : { resumeAfter })
      });
    }

    it("charges no more than a sweep can use, in blocks", async () => {
      const charges: number[] = [];
      const adapter = createBlizzardFingerprintAdapter(blizzard([]), {
        requestCap: 300,
        now: () => new Date(0),
        chargeRequests: async (count) => {
          charges.push(count);
        }
      });
      await expect(sweep(adapter)).resolves.toMatchObject({
        kind: "matched",
        requestsUsed: 32
      });
      expect(charges).toEqual([1, 1, 20, 10]);
    });

    it("charges one request to retry the last candidate", async () => {
      // Break caught: a retry drawing after no read was left to come, and so
      // charging a block of none, which the repository refuses.
      const charges: number[] = [];
      const sent: string[] = [];
      const adapter = createBlizzardFingerprintAdapter(
        blizzard(sent, () => {
          const last = names.at(-1)!;
          if (sent.at(-1) !== last) return;
          if (sent.filter((name) => name === last).length > 1) return;
          throw Object.assign(new Error("blizzard_transient"), {
            kind: "transient",
            status: 503
          });
        }),
        {
          requestCap: 300,
          now: () => new Date(0),
          chargeRequests: async (count) => {
            charges.push(count);
          }
        }
      );
      await expect(sweep(adapter)).resolves.toMatchObject({
        kind: "matched",
        requestsUsed: 33
      });
      expect(charges).toEqual([1, 1, 20, 10, 1]);
    });

    it("waits for a pending charge before an aborted sweep returns", async () => {
      // Break caught: the caller releasing the reservation while a charge for
      // it is still being written.
      const controller = new AbortController();
      const reason = new DOMException("drain timeout", "AbortError");
      let write = () => {};
      let begun = () => {};
      const charging = new Promise<void>((resolve) => (begun = resolve));
      let settled = false;
      const sent: string[] = [];
      const adapter = createBlizzardFingerprintAdapter(blizzard(sent), {
        requestCap: 300,
        now: () => new Date(0),
        chargeRequests: (count) => {
          if (count === 1) return Promise.resolve();
          begun();
          return new Promise((resolve) => (write = resolve));
        }
      });
      const sweeping = sweep(adapter, undefined, controller.signal).finally(
        () => {
          settled = true;
        }
      );
      const rejected = expect(sweeping).rejects.toBe(reason);
      await charging;
      controller.abort(reason);
      await new Promise((resolve) => setTimeout(resolve));
      expect(settled).toBe(false);
      write();
      await rejected;
    });

    it("skips no candidate when an abandoned block uses up the cap", async () => {
      // Break caught: a candidate reserved in order but refused once the cap is
      // gone, while later ones were read, with the cursor moving past it.
      let time = 0;
      let charged = 0;
      const sent: string[] = [];
      const adapter = createBlizzardFingerprintAdapter(
        // Room for all thirty candidates, had no block been abandoned.
        blizzard(sent, () => {
          if (sent.length === 5) time += PREPAID_BLOCK_LIFE_MS + 1;
        }),
        {
          requestCap: 36,
          now: () => new Date(time),
          chargeRequests: async (count) => {
            charged += count;
          }
        }
      );

      const first = await sweep(adapter);

      expect(charged).toBe(36);
      expect(sent).toHaveLength(19);
      expect(first.kind).toBe("capped");
      if (first.kind !== "capped") return;
      const unread = names.findIndex((name) => !sent.includes(name));
      // Later candidates were read, or this proves nothing about the order.
      expect(names.slice(unread).some((name) => sent.includes(name))).toBe(
        true
      );
      expect(first.characters.map((match) => match.key.name)).toEqual(
        names.slice(0, unread)
      );
      expect(first.resumeAfter).toBe(
        JSON.stringify(["eu", "silvermoon", names[unread - 1]])
      );

      const second = await sweep(
        createBlizzardFingerprintAdapter(blizzard([]), {
          requestCap: 300,
          now: () => new Date(time),
          chargeRequests: async () => {}
        }),
        first.resumeAfter
      );
      expect(second).toMatchObject({ kind: "matched" });
      expect(
        second.kind === "matched" &&
          second.characters.map((match) => match.key.name)
      ).toEqual(names.slice(unread));
    });
  });
});
