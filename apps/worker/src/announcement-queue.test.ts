import { afterEach, describe, expect, it, vi } from "vitest";

import { createAnnouncementQueue } from "./announcement-queue";
import type { WorkerConfig } from "./config";
import { createEvidenceRunNotifier } from "./notifiers";

const url = "https://discord.com/api/webhooks/000000000000000000/secret";

function announcement(content: string) {
  return {
    body: { content },
    failureRecord: { event: "test_announcement_delivery_failed" }
  };
}

function recordingLogger() {
  return { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
}

type FetchCall = { url: string; content: string };

/** A fetch whose answers the test releases one at a time, aborts honoured. */
function controlledFetch() {
  const calls: FetchCall[] = [];
  const pending: Array<(response: Response) => void> = [];
  const fetch = vi.fn(
    (input: string | URL | Request, init?: RequestInit) =>
      new Promise<Response>((resolve, reject) => {
        calls.push({
          url: String(input),
          content: (JSON.parse(String(init?.body)) as { content: string })
            .content
        });
        pending.push(resolve);
        init?.signal?.addEventListener("abort", () =>
          reject(init.signal?.reason)
        );
      })
  );
  return {
    fetch: fetch as unknown as typeof globalThis.fetch,
    calls,
    answer(response = new Response(null, { status: 204 })) {
      pending.shift()?.(response);
    }
  };
}

/** Lets the queue's own promise chains run. */
async function settle() {
  for (let index = 0; index < 10; index += 1) await Promise.resolve();
}

afterEach(() => {
  vi.useRealTimers();
});

describe("announcement queue", () => {
  it("never makes a run wait for the webhook (#875)", async () => {
    // Break caught: an evidence run awaited each announcement inline, up to
    // the 5 s webhook timeout, while holding the only evidence worker slot.
    const upstream = controlledFetch();
    const announcements = createAnnouncementQueue({ fetch: upstream.fetch });
    const notifier = createEvidenceRunNotifier(
      { discoveryWebhookUrl: url } as WorkerConfig,
      announcements
    );

    // Synchronous: nothing to await, though Discord has not answered.
    const returned = notifier.started({
      runId: "run-1",
      region: "eu",
      realm: "silvermoon",
      name: "rinn",
      attempt: 1
    });
    expect(returned).toBeUndefined();
    expect(upstream.calls).toHaveLength(1);

    upstream.answer();
    await announcements.close(1_000);
  });

  it("drops and counts what a full queue cannot hold, never blocking (#875)", async () => {
    // Break caught: an unbounded backlog behind a rate-limited webhook would
    // grow for as long as a retry storm lasts.
    const upstream = controlledFetch();
    const logger = recordingLogger();
    const announcements = createAnnouncementQueue({
      fetch: upstream.fetch,
      logger,
      capacity: 2
    });

    // The first goes straight out; two wait; two are dropped.
    for (const content of ["a", "b", "c", "d", "e"]) {
      announcements.enqueue(url, announcement(content));
    }
    expect(upstream.calls.map((call) => call.content)).toEqual(["a"]);

    for (let index = 0; index < 3; index += 1) {
      upstream.answer();
      await settle();
    }

    expect(upstream.calls.map((call) => call.content)).toEqual(["a", "b", "c"]);
    // Once per episode, when the lane empties: not once per drop.
    expect(logger.warn).toHaveBeenCalledOnce();
    expect(logger.warn).toHaveBeenCalledWith({
      event: "webhook_announcements_dropped",
      reason: "queue_full",
      dropped: 2
    });
    // A delivery is counted, never logged on its own.
    expect(logger.info).not.toHaveBeenCalled();
    await announcements.close(1_000);
    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "webhook_announcements_summary",
        delivered: 3,
        failed: 0,
        dropped: 2
      })
    );
  });

  it("caps a webhook's Retry-After pause (#875)", async () => {
    // Break caught: an hour-long Retry-After would park the lane for an hour
    // while everything behind it filled the queue and was dropped.
    vi.useFakeTimers();
    const upstream = controlledFetch();
    const announcements = createAnnouncementQueue({
      fetch: upstream.fetch,
      maxRetryAfterMs: 1_000
    });

    announcements.enqueue(url, announcement("a"));
    upstream.answer(
      new Response(null, { status: 429, headers: { "Retry-After": "30" } })
    );
    await settle();
    await vi.advanceTimersByTimeAsync(999);
    expect(upstream.calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(upstream.calls.map((call) => call.content)).toEqual(["a", "a"]);

    upstream.answer();
    await settle();
    await announcements.close(1_000);
  });

  it("summarises each hour in one line, and again on close (#875)", async () => {
    // Break caught: a line per delivered announcement shrank what one capped
    // log fetch covers; the counts belong in one line an hour.
    vi.useFakeTimers();
    const logger = recordingLogger();
    let call = 0;
    const fetch = vi.fn(async () => {
      call += 1;
      return new Response(null, { status: call === 2 ? 500 : 204 });
    });
    const clock = { now: 0 };
    const announcements = createAnnouncementQueue({
      fetch,
      logger,
      monotonic: () => clock.now,
      summaryIntervalMs: 60 * 60_000
    });

    for (const content of ["a", "b", "c"]) {
      announcements.enqueue(url, announcement(content));
    }
    await settle();
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(logger.info).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(logger.info).toHaveBeenCalledOnce();
    expect(logger.info).toHaveBeenCalledWith({
      event: "webhook_announcements_summary",
      delivered: 2,
      failed: 1,
      dropped: 0,
      maxDurationMs: 0,
      maxQueueWaitMs: 0
    });

    // A quiet hour logs nothing.
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(logger.info).toHaveBeenCalledOnce();

    announcements.enqueue(url, announcement("d"));
    await settle();
    vi.useRealTimers();
    await announcements.close(1_000);
    expect(logger.info).toHaveBeenLastCalledWith(
      expect.objectContaining({
        event: "webhook_announcements_summary",
        delivered: 1,
        failed: 0
      })
    );
  });

  it("counts and reports a lane that throws, without escaping (#875)", async () => {
    // Break caught: the backstop dropped the in-flight announcement silently.
    const logger = {
      info: vi.fn(),
      warn: vi.fn(() => {
        throw new Error("logger down");
      }),
      error: vi.fn()
    };
    const fetch = vi.fn(async () => new Response(null, { status: 500 }));
    const announcements = createAnnouncementQueue({ fetch, logger });

    announcements.enqueue(url, announcement("a"));
    await expect(announcements.close(1_000)).resolves.toBeUndefined();

    // The failure line threw, so the backstop tried to report it too.
    expect(logger.warn).toHaveBeenLastCalledWith({
      event: "webhook_announcement_queue_failed",
      errorName: "Error",
      errorCode: null
    });
    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "webhook_announcements_summary",
        delivered: 0,
        failed: 1
      })
    );
  });

  it("waits out a webhook's Retry-After, then tries the 429 once more (#875)", async () => {
    // Break caught: a 429 was logged and dropped, and the next announcement
    // went straight back into the same rate limit.
    vi.useFakeTimers();
    const upstream = controlledFetch();
    const logger = recordingLogger();
    const announcements = createAnnouncementQueue({
      fetch: upstream.fetch,
      logger
    });
    const limited = () =>
      new Response(null, { status: 429, headers: { "Retry-After": "3" } });

    announcements.enqueue(url, announcement("a"));
    announcements.enqueue(url, announcement("b"));
    upstream.answer(limited());
    await settle();

    expect(logger.warn).toHaveBeenCalledWith({
      event: "test_announcement_delivery_failed",
      failure: "http_status",
      status: 429,
      retryAfterMs: 3_000,
      durationMs: expect.any(Number),
      queueWaitMs: expect.any(Number)
    });
    await vi.advanceTimersByTimeAsync(2_999);
    expect(upstream.calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    // The same announcement, once more, before anything queued behind it.
    expect(upstream.calls.map((call) => call.content)).toEqual(["a", "a"]);

    // Refused again: given up, and the lane still waits before "b".
    upstream.answer(limited());
    await settle();
    await vi.advanceTimersByTimeAsync(2_999);
    expect(upstream.calls).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(upstream.calls.map((call) => call.content)).toEqual(["a", "a", "b"]);

    upstream.answer();
    await settle();
    await announcements.close(1_000);
  });

  it("paces each webhook on its own Retry-After (#875)", async () => {
    // Break caught: one webhook's rate limit must not hold back another's.
    vi.useFakeTimers();
    const upstream = controlledFetch();
    const announcements = createAnnouncementQueue({ fetch: upstream.fetch });
    const other = "https://discord.com/api/webhooks/1/other";

    announcements.enqueue(url, announcement("a"));
    upstream.answer(
      new Response(null, { status: 429, headers: { "Retry-After": "30" } })
    );
    await settle();
    announcements.enqueue(url, announcement("b"));
    announcements.enqueue(other, announcement("x"));

    // "b" waits behind its own webhook's pause; "x" goes out at once.
    expect(upstream.calls.map((call) => call.content)).toEqual(["a", "x"]);
    upstream.answer();
    await settle();
    // Closing cuts the first lane's 30 s pause short; its bound is real time.
    vi.useRealTimers();
    await announcements.close(0);
  });

  it("drains briefly on shutdown, then counts what it gave up (#875)", async () => {
    // Break caught: a shutdown either lost queued outcomes silently or
    // waited on a stalled webhook past the container's draining window.
    const upstream = controlledFetch();
    const logger = recordingLogger();
    const announcements = createAnnouncementQueue({
      fetch: upstream.fetch,
      logger
    });

    announcements.enqueue(url, announcement("a"));
    announcements.enqueue(url, announcement("b"));
    announcements.enqueue(url, announcement("c"));

    // Discord never answers; the bound, not the webhook, ends the wait.
    const startedAt = Date.now();
    await announcements.close(50);
    expect(Date.now() - startedAt).toBeLessThan(2_000);

    // The one in flight was aborted and logged as a failed delivery.
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "test_announcement_delivery_failed",
        failure: "network_or_timeout"
      })
    );
    expect(logger.warn).toHaveBeenCalledWith({
      event: "webhook_announcements_dropped",
      reason: "shutdown",
      dropped: 2
    });

    // Anything announced after closing is counted, never sent.
    announcements.enqueue(url, announcement("d"));
    expect(upstream.calls).toHaveLength(1);
    expect(logger.warn).toHaveBeenLastCalledWith({
      event: "webhook_announcements_dropped",
      reason: "shutdown",
      dropped: 1
    });
  });

  it("sends everything queued when the drain fits the bound", async () => {
    const fetch = vi.fn(async () => new Response(null, { status: 204 }));
    const logger = recordingLogger();
    const announcements = createAnnouncementQueue({ fetch, logger });

    announcements.enqueue(url, announcement("a"));
    announcements.enqueue(url, announcement("b"));
    await announcements.close(1_000);

    expect(fetch).toHaveBeenCalledTimes(2);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("never logs the webhook URL (#875)", async () => {
    // Break caught: a webhook's secret is in its path, so any record that
    // carried the URL -- or an error message holding it -- leaks the secret.
    vi.useFakeTimers();
    const logger = recordingLogger();
    let call = 0;
    const fetch = vi.fn(async () => {
      call += 1;
      if (call === 1) throw new TypeError(`fetch failed: ${url}`);
      if (call === 2)
        return new Response(null, {
          status: 429,
          headers: { "Retry-After": "1" }
        });
      return new Response(null, { status: 204 });
    });
    const announcements = createAnnouncementQueue({
      fetch,
      logger,
      capacity: 2
    });

    for (const content of ["a", "b", "c", "d"]) {
      announcements.enqueue(url, announcement(content));
    }
    await vi.advanceTimersByTimeAsync(5_000);
    await announcements.close(0);
    announcements.enqueue(url, announcement("e"));

    const logged = JSON.stringify([
      ...logger.info.mock.calls,
      ...logger.warn.mock.calls,
      ...logger.error.mock.calls
    ]);
    expect(logger.warn).toHaveBeenCalled();
    expect(logger.info).toHaveBeenCalled();
    expect(logged).not.toContain("secret");
    expect(logged).not.toContain("discord.com");
  });
});
