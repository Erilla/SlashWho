import type { DiscoveryLogger } from "@slashwho/application";

import { postWebhook } from "./webhook";

/** Announcements one webhook may hold waiting before new ones are dropped. */
export const DEFAULT_ANNOUNCEMENT_CAPACITY = 50;
/**
 * The longest a webhook's `Retry-After` may pause its lane. Discord asks for
 * seconds; anything longer is treated as this, so one odd header cannot park
 * a lane for an hour while its queue fills and drops.
 */
export const MAX_ANNOUNCEMENT_RETRY_AFTER_MS = 60_000;
/**
 * How long a shutdown waits for queued announcements to go out. Short on
 * purpose: it is spent after the job queue's own drain, inside Railway's
 * draining window, and an announcement is never worth a lost run outcome.
 */
export const ANNOUNCEMENT_DRAIN_TIMEOUT_MS = 2_000;

export type Announcement = Readonly<{
  body: unknown;
  /** Logged at warn on a failed delivery; see `postWebhook`. */
  failureRecord: Readonly<Record<string, unknown>>;
  /** Logged at info on a delivered one, with its `durationMs`. */
  deliveredRecord: Readonly<Record<string, unknown>>;
}>;

/**
 * Best-effort chat announcements, sent in the background so a job never
 * waits on Discord (#875). `enqueue` returns at once and never throws.
 */
export type AnnouncementQueue = {
  enqueue(url: string, announcement: Announcement): void;
  /**
   * Stops taking announcements, waits up to `timeoutMs` for the queued ones,
   * then abandons the rest and logs how many were dropped. Never rejects.
   */
  close(timeoutMs?: number): Promise<void>;
};

export type AnnouncementQueueOptions = {
  logger?: DiscoveryLogger | undefined;
  fetch?: typeof globalThis.fetch;
  timeoutMs?: number;
  capacity?: number;
  maxRetryAfterMs?: number;
  monotonic?: () => number;
};

type Queued = Announcement & { enqueuedAt: number; retried: boolean };

type Lane = {
  items: Queued[];
  pumping: Promise<void> | undefined;
  /** Dropped since the last `webhook_announcements_dropped` line. */
  droppedFull: number;
};

/**
 * One lane per webhook URL, each sending one announcement at a time. A
 * webhook's `Retry-After` pauses its own lane only, and a 429'd announcement
 * is tried once more after the pause, then given up. A full lane drops the
 * new announcement rather than block or grow: nothing here may delay a job.
 *
 * Drops are counted, not logged one by one -- a retry storm would otherwise
 * swap 429 lines for drop lines -- and the count is logged once the lane next
 * empties, or at shutdown. No line ever names the URL: a webhook's secret is
 * in its path.
 */
export function createAnnouncementQueue(
  options: AnnouncementQueueOptions = {}
): AnnouncementQueue {
  const capacity = options.capacity ?? DEFAULT_ANNOUNCEMENT_CAPACITY;
  const maxRetryAfterMs =
    options.maxRetryAfterMs ?? MAX_ANNOUNCEMENT_RETRY_AFTER_MS;
  const monotonic = options.monotonic ?? (() => performance.now());
  const lanes = new Map<string, Lane>();
  const abort = new AbortController();
  let closed = false;

  function logDropped(reason: "queue_full" | "shutdown", dropped: number) {
    if (dropped === 0) return;
    options.logger?.warn({
      event: "webhook_announcements_dropped",
      reason,
      dropped
    });
  }

  function pause(milliseconds: number): Promise<void> {
    return new Promise((resolve) => {
      if (abort.signal.aborted) return resolve();
      const timer = setTimeout(done, milliseconds);
      function done() {
        clearTimeout(timer);
        abort.signal.removeEventListener("abort", done);
        resolve();
      }
      abort.signal.addEventListener("abort", done, { once: true });
    });
  }

  async function pump(url: string, lane: Lane): Promise<void> {
    while (lane.items.length > 0 && !abort.signal.aborted) {
      const item = lane.items.shift()!;
      const queueWaitMs = Math.max(
        0,
        Math.round(monotonic() - item.enqueuedAt)
      );
      const delivery = await postWebhook(url, item.body, {
        logger: options.logger,
        ...(options.fetch ? { fetch: options.fetch } : {}),
        ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
        signal: abort.signal,
        monotonic,
        failureRecord: { ...item.failureRecord, queueWaitMs },
        deliveredRecord: { ...item.deliveredRecord, queueWaitMs }
      });
      if (delivery.ok || delivery.retryAfterMs === undefined) continue;
      // Discord's per-webhook bucket: wait as long as it asked before this
      // lane sends anything else, and give a 429 one more go after it.
      if (delivery.status === 429 && !item.retried) {
        lane.items.unshift({ ...item, retried: true });
      }
      await pause(Math.min(delivery.retryAfterMs, maxRetryAfterMs));
    }
    if (!abort.signal.aborted) {
      logDropped("queue_full", lane.droppedFull);
      lane.droppedFull = 0;
    }
  }

  function start(url: string, lane: Lane) {
    lane.pumping = pump(url, lane)
      // `postWebhook` never throws without `throwOnFailure`; this is the
      // backstop that keeps a bug here from becoming an unhandled rejection.
      .catch(() => undefined)
      .finally(() => {
        lane.pumping = undefined;
        // An enqueue that landed between the loop's last check and here.
        if (lane.items.length > 0 && !abort.signal.aborted) start(url, lane);
      });
  }

  return {
    enqueue(url, announcement) {
      if (closed) {
        logDropped("shutdown", 1);
        return;
      }
      let lane = lanes.get(url);
      if (!lane) {
        lane = { items: [], pumping: undefined, droppedFull: 0 };
        lanes.set(url, lane);
      }
      if (lane.items.length >= capacity) {
        lane.droppedFull += 1;
        return;
      }
      lane.items.push({
        ...announcement,
        enqueuedAt: monotonic(),
        retried: false
      });
      if (!lane.pumping) start(url, lane);
    },

    async close(timeoutMs = ANNOUNCEMENT_DRAIN_TIMEOUT_MS) {
      if (closed) return;
      closed = true;
      const pumping = () =>
        [...lanes.values()].flatMap((lane) =>
          lane.pumping ? [lane.pumping] : []
        );
      // Wait for every lane, including one restarted by a late enqueue.
      const settle = async () => {
        for (let busy = pumping(); busy.length > 0; busy = pumping()) {
          await Promise.all(busy);
        }
      };
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        settle(),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, timeoutMs);
        })
      ]);
      clearTimeout(timer);
      // Past the bound: cut any in-flight request and Retry-After pause short.
      abort.abort();
      await Promise.all(pumping());
      let full = 0;
      let abandoned = 0;
      for (const lane of lanes.values()) {
        full += lane.droppedFull;
        abandoned += lane.items.length;
        lane.droppedFull = 0;
        lane.items = [];
      }
      logDropped("queue_full", full);
      logDropped("shutdown", abandoned);
    }
  };
}
