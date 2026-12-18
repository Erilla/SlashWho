import { afterEach, describe, expect, it, vi } from "vitest";

import { webLogger } from "../../../server/logger";
import { POST } from "./route";

function request(body: string, headers: Record<string, string> = {}): Request {
  return new Request("https://slashwho.example/api/page-views", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-real-ip": "203.0.113.8",
      ...headers
    },
    body
  });
}

const valid = JSON.stringify({
  page: "dossier",
  ttfbMs: 130.4,
  domContentLoadedMs: 412,
  loadMs: 900
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("page views route (#860)", () => {
  it("records a page view on its http_request record, uncached", async () => {
    const info = vi.spyOn(webLogger, "info").mockImplementation(() => {});

    const response = await POST(request(valid));

    expect(response.status).toBe(204);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(info).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        event: "http_request",
        endpoint: "page_view",
        status: 204,
        pageType: "dossier",
        navTtfbMs: 130,
        navDomContentLoadedMs: 412,
        navLoadMs: 900
      })
    );
    const serialized = JSON.stringify(info.mock.calls);
    expect(serialized).not.toContain("203.0.113.8");
    expect(serialized).not.toContain("page-views");
  });

  it.each([
    [
      "an unknown page",
      JSON.stringify({ ...JSON.parse(valid), page: "admin" }),
      "invalid_payload"
    ],
    [
      "a path for the page",
      JSON.stringify({ ...JSON.parse(valid), page: "/dossiers/eu/a/ryii" }),
      "invalid_payload"
    ],
    [
      "a non-numeric timing",
      JSON.stringify({ ...JSON.parse(valid), loadMs: "900" }),
      "invalid_payload"
    ],
    [
      "an extra field",
      JSON.stringify({ ...JSON.parse(valid), name: "ryii" }),
      "invalid_payload"
    ],
    ["a body that is not JSON", "page=dossier", "invalid_json"],
    ["an oversized body", " ".repeat(600) + valid, "too_large"]
  ])("rejects %s with a closed reason", async (_case, body, reason) => {
    const info = vi.spyOn(webLogger, "info").mockImplementation(() => {});

    const response = await POST(request(body));

    expect(response.status).toBe(400);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const record = info.mock.calls[0]![0] as unknown as Record<string, unknown>;
    expect(record).toMatchObject({
      event: "http_request",
      endpoint: "page_view",
      status: 400,
      reason
    });
    expect(record).not.toHaveProperty("pageType");
    expect(JSON.stringify(record)).not.toContain("ryii");
  });

  it("refuses a declared oversized body without reading it", async () => {
    const info = vi.spyOn(webLogger, "info").mockImplementation(() => {});

    const response = await POST(
      request(valid, { "content-length": "100000" })
    );

    expect(response.status).toBe(400);
    expect(info.mock.calls[0]![0]).toMatchObject({ reason: "too_large" });
  });
});
