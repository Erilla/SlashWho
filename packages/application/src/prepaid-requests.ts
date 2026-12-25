/** Most requests charged to a sweep's reservation in one write (#841). */
export const PREPAID_BLOCK_SIZE = 20;

/**
 * How long after its charge began a block may still hand out requests. Twenty
 * reads over the sweep's ten slots, each ended by a 15 s deadline, need at most
 * two rounds, so a block is only abandoned when something has stalled.
 */
export const PREPAID_BLOCK_LIFE_MS = 30_000;

/**
 * How long after being handed out a request may still be waiting to be sent.
 *
 * It waits in the Blizzard client's limiter, which admits in arrival order.
 * The sweep has at most ten reads outstanding, so with up to twenty more from
 * other jobs it waits for at most two rounds of requests, and each round ends
 * within one request deadline. Those others are the second sweep discovery may
 * run at once (#842) and an evidence run; the worker's runtime test holds the
 * sum to this margin. The rate window adds nothing to that: it holds
 * a request for under a second, and only when requests are answered fast.
 */
export const PREPAID_SEND_MARGIN_MS = 30_000;

/**
 * Hands out requests against a sweep's reservation, charging them in blocks.
 * Every request is charged before it is handed out, so a worker's crash can
 * only leave requests charged and unsent, never sent and uncharged. A database
 * crash can forget the last charges, whose commit does not wait for the disk
 * (#1029). Those left over when a sweep ends are not refunded.
 *
 * Each charge is stamped with the latest time its requests can be sent, not
 * the time it was made, so none leaves the rolling hour before a full hour has
 * passed since it was sent.
 */
export function createPrepaidRequests(options: {
  cap: number;
  charge: (count: number, countedAt: Date) => Promise<void>;
  now: () => Date;
  capReached: () => Error;
}): { take(wanted: () => number, onTaken?: () => void): Promise<void> } {
  let charged = 0;
  let available = 0;
  let usableUntil = 0;
  let charging: Promise<void> | undefined;

  async function chargeBlock(count: number): Promise<void> {
    const startedAt = options.now().getTime();
    // Counted before the write: one whose answer is lost may have committed.
    charged += count;
    await options.charge(
      count,
      new Date(startedAt + PREPAID_BLOCK_LIFE_MS + PREPAID_SEND_MARGIN_MS)
    );
    available = count;
    usableUntil = startedAt + PREPAID_BLOCK_LIFE_MS;
  }

  return {
    /**
     * Resolves once one request is charged and may be sent. `wanted` answers
     * how many are still needed, this one included. It is asked only when a
     * block is charged, and `onTaken` runs as the request is handed out, so a
     * count kept by the two is never out of date.
     */
    async take(wanted, onTaken) {
      for (;;) {
        if (charging) {
          await charging;
          continue;
        }
        if (available > 0 && options.now().getTime() <= usableUntil) {
          available -= 1;
          onTaken?.();
          return;
        }
        // Whatever an expired block still held is abandoned, and stays charged.
        available = 0;
        const room = options.cap - charged;
        if (room <= 0) throw options.capReached();
        charging = chargeBlock(
          Math.min(PREPAID_BLOCK_SIZE, room, Math.max(1, Math.floor(wanted())))
        ).finally(() => {
          charging = undefined;
        });
        await charging;
      }
    }
  };
}
