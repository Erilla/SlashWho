import { BLIZZARD_REQUEST_DEADLINE_MS } from "@slashwho/blizzard";
import { describe, expect, it } from "vitest";

import {
  PREPAID_BLOCK_LIFE_MS,
  PREPAID_BLOCK_SIZE,
  PREPAID_SEND_MARGIN_MS,
  createPrepaidRequests
} from "./prepaid-requests";

function prepaid(cap = 300) {
  const state = {
    time: 1_000_000,
    charges: [] as { count: number; countedAt: number }[],
    charge: async () => {}
  };
  const requests = createPrepaidRequests({
    cap,
    now: () => new Date(state.time),
    capReached: () => new Error("cap_reached"),
    charge: async (count, countedAt) => {
      state.charges.push({ count, countedAt: countedAt.getTime() });
      await state.charge();
    }
  });
  const counts = () => state.charges.map((charge) => charge.count);
  return { state, requests, counts };
}

describe("createPrepaidRequests", () => {
  it("shares one charge between the requests that arrive while it is written", async () => {
    const { requests, counts } = prepaid();
    await Promise.all(
      Array.from({ length: 20 }, () => requests.take(() => 100))
    );
    expect(counts()).toEqual([PREPAID_BLOCK_SIZE]);
    await requests.take(() => 80);
    expect(counts()).toEqual([PREPAID_BLOCK_SIZE, PREPAID_BLOCK_SIZE]);
  });

  it("hands out nothing until its charge is written", async () => {
    const { state, requests } = prepaid();
    let written = () => {};
    state.charge = () => new Promise((resolve) => (written = resolve));
    let handedOut = false;
    const taking = requests.take(() => 5).then(() => (handedOut = true));
    await new Promise((resolve) => setTimeout(resolve));
    expect(handedOut).toBe(false);
    written();
    await taking;
    expect(handedOut).toBe(true);
  });

  it("refuses every waiting request when a charge fails", async () => {
    // Break caught: a waiter treating a failed shared charge as its own, or a
    // rejection nobody handles, which would end the worker.
    const { state, requests } = prepaid();
    state.charge = async () => {
      throw new Error("write_failed");
    };
    const settled = await Promise.allSettled(
      Array.from({ length: 3 }, () => requests.take(() => 3))
    );
    expect(settled.map((result) => result.status)).toEqual([
      "rejected",
      "rejected",
      "rejected"
    ]);
  });

  it("charges one, never zero, when more is needed than was expected", async () => {
    // Break caught: the retry of the last candidate asking for a block of 0.
    const { requests, counts } = prepaid();
    await requests.take(() => 1);
    await requests.take(() => 0);
    expect(counts()).toEqual([1, 1]);
  });

  it("never charges past the cap", async () => {
    const { requests, counts } = prepaid(25);
    for (let index = 0; index < 25; index += 1) await requests.take(() => 100);
    await expect(requests.take(() => 1)).rejects.toThrow("cap_reached");
    expect(counts()).toEqual([20, 5]);
  });

  it("abandons an old block, leaving it charged", async () => {
    const { state, requests, counts } = prepaid(30);
    await requests.take(() => 100);
    state.time += PREPAID_BLOCK_LIFE_MS;
    await requests.take(() => 100);
    expect(counts()).toEqual([20]);
    state.time += 1;
    await requests.take(() => 100);
    expect(counts()).toEqual([20, 10]);
  });

  it("measures a block's age from before its charge was written", async () => {
    const { state, requests, counts } = prepaid();
    state.charge = async () => {
      // A write that stalls past the block's life on the first attempt only.
      if (state.charges.length === 1) state.time += PREPAID_BLOCK_LIFE_MS + 1;
    };
    await requests.take(() => 100);
    expect(counts()).toEqual([20, 20]);
  });

  it("stamps a charge no earlier than its last request can be sent", async () => {
    // Break caught: a request leaving the rolling hour before it is an hour old
    // because its slot was handed out late and then queued for the limiter.
    const { state, requests } = prepaid();
    const startedAt = state.time;
    await requests.take(() => 100);
    state.time += PREPAID_BLOCK_LIFE_MS;
    await requests.take(() => 100); // the last moment it can be handed out
    expect(state.charges).toHaveLength(1);
    expect(state.charges[0]!.countedAt).toBe(
      state.time + PREPAID_SEND_MARGIN_MS
    );
    expect(state.charges[0]!.countedAt).toBeGreaterThan(startedAt);
    // Two rounds of requests ahead of it in the limiter, each ended by its
    // deadline, for the block and for the wait after it.
    expect(PREPAID_BLOCK_LIFE_MS).toBeGreaterThanOrEqual(
      2 * BLIZZARD_REQUEST_DEADLINE_MS
    );
    expect(PREPAID_SEND_MARGIN_MS).toBeGreaterThanOrEqual(
      2 * BLIZZARD_REQUEST_DEADLINE_MS
    );
  });
});
