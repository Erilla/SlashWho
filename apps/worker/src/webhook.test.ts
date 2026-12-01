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
      status: 404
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
    ).resolves.toBeUndefined();

    // At warn, with the error's class: a timeout and a dropped connection
    // differ there (#869, #870). Never the message, which holds the URL.
    expect(logger.warn).toHaveBeenCalledWith({
      ...failureRecord,
      failure: "network_or_timeout",
      errorName: "TypeError",
      errorCode: null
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
});
