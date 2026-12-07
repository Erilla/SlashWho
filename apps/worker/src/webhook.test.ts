import { describe, expect, it, vi } from "vitest";

import { postWebhook } from "./webhook";

const failureRecord = { event: "test_delivery_failed", alertEvent: "x" };

describe("postWebhook", () => {
  it("posts the body as JSON under a timeout", async () => {
    const fetch = vi
      .fn()
      .mockResolvedValue(new Response(null, { status: 204 }));
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

    await postWebhook(
      "https://example.test/hook",
      { content: "hello" },
      { fetch, logger, failureRecord }
    );

    expect(fetch).toHaveBeenCalledWith("https://example.test/hook", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content: "hello" }),
      signal: expect.any(AbortSignal)
    });
    expect(logger.info).not.toHaveBeenCalled();
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("logs a refusal with its status, and never the URL", async () => {
    const fetch = vi
      .fn()
      .mockResolvedValue(new Response(null, { status: 404 }));
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

    await postWebhook(
      "https://example.test/hook/secret",
      {},
      { fetch, logger, failureRecord }
    );

    expect(logger.warn).toHaveBeenCalledWith({
      ...failureRecord,
      failure: "http_status",
      status: 404,
      durationMs: expect.any(Number)
    });
    expect(logger.info).not.toHaveBeenCalled();
    expect(JSON.stringify(logger.warn.mock.calls)).not.toContain("secret");
  });

  it("logs a network failure or timeout rather than throwing", async () => {
    const fetch = vi
      .fn()
      .mockRejectedValue(
        new TypeError("fetch failed: https://example.test/hook/secret")
      );
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

    await expect(
      postWebhook(
        "https://example.test/hook",
        {},
        { fetch, logger, failureRecord }
      )
    ).resolves.toMatchObject({ ok: false });

    // At warn, with the error's class: a timeout and a dropped connection
    // differ there (#869, #870). Never the message, which holds the URL.
    expect(logger.warn).toHaveBeenCalledWith({
      ...failureRecord,
      failure: "network_or_timeout",
      errorName: "TypeError",
      errorCode: null,
      durationMs: expect.any(Number)
    });
    expect(JSON.stringify(logger.warn.mock.calls)).not.toContain("secret");
  });

  it("throws after logging when asked to, for an alert job that must retry (#903)", async () => {
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    for (const fetch of [
      vi.fn().mockResolvedValue(new Response(null, { status: 500 })),
      vi.fn().mockRejectedValue(new TypeError("fetch failed"))
    ]) {
      await expect(
        postWebhook(
          "https://example.test/hook",
          {},
          { fetch, logger, failureRecord, throwOnFailure: true }
        )
      ).rejects.toMatchObject({ code: "webhook_delivery_failed" });
    }
    expect(logger.warn).toHaveBeenCalledTimes(2);
  });

  it("times a delivery and logs a success only when asked to (#875)", async () => {
    // Break caught: a successful delivery logged nothing and no delivery was
    // timed, so neither the failure rate nor the latency was knowable.
    const fetch = vi
      .fn()
      .mockResolvedValue(new Response(null, { status: 204 }));
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const clock = [100, 342];
    const monotonic = () => clock.shift()!;

    await expect(
      postWebhook(
        "https://example.test/hook/secret",
        { content: "hello" },
        {
          fetch,
          logger,
          monotonic,
          failureRecord,
          deliveredRecord: { event: "test_delivered" }
        }
      )
    ).resolves.toEqual({ ok: true, durationMs: 242 });

    expect(logger.info).toHaveBeenCalledWith({
      event: "test_delivered",
      durationMs: 242
    });
    expect(JSON.stringify(logger.info.mock.calls)).not.toContain("secret");
  });

  it("reports a refusal's Retry-After with its duration (#875)", async () => {
    // Break caught: a 429 was logged without its Retry-After and dropped, so
    // nothing could wait as long as Discord asked.
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const clock: number[] = [];
    for (const [header, expected] of [
      ["2", 2_000],
      ["0.35", 350]
    ] as const) {
      clock.push(0, 40);
      const fetch = vi.fn().mockResolvedValue(
        new Response(null, {
          status: 429,
          headers: { "Retry-After": header }
        })
      );
      await expect(
        postWebhook(
          "https://example.test/hook",
          {},
          { fetch, logger, failureRecord, monotonic: () => clock.shift()! }
        )
      ).resolves.toEqual({
        ok: false,
        durationMs: 40,
        status: 429,
        retryAfterMs: expected
      });
      expect(logger.warn).toHaveBeenLastCalledWith({
        ...failureRecord,
        failure: "http_status",
        status: 429,
        durationMs: 40,
        retryAfterMs: expected
      });
    }
  });
});
