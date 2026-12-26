import {
  applicationConfigSchema,
  createSearchService
} from "@slashwho/application";
import type { Repositories } from "@slashwho/database";
import { beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  const lines: string[] = [];
  const container: Record<string, unknown> = {};
  return { lines, container, now: 0 };
});

// The real web logger, allowlist included, writing where the test can read.
vi.mock("../../../server/logger", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../../server/logger")>();
  return {
    ...actual,
    webLogger: actual.createWebLogger({
      write: (line: string) => mocks.lines.push(line)
    })
  };
});
vi.mock("../../../server/container", () => ({
  getContainer: async () => mocks.container
}));

import { POST } from "./route";

const address = "203.0.113.8";
const valid = {
  viewStart: "load",
  ttfbMs: 120,
  lcpMs: 900.4,
  cls: 0,
  dossierShownMs: 850,
  earlyRead: true,
  fullReads: 1,
  progressReads: 0,
  sizeBucket: "medium",
  characterBucket: "2_to_5"
};

function report(
  body: string = JSON.stringify(valid),
  headers: Record<string, string> = {}
): Request {
  return new Request("https://slashwho.example/api/dossier-loads", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "sec-fetch-site": "same-origin",
      "x-real-ip": address,
      referer:
        "https://slashwho.example/dossiers/eu/inventedrealm/inventedname",
      "user-agent": "InventedBrowser/1.0",
      cookie: "session=inventedcookie",
      ...headers
    },
    body
  });
}

/** The records written since the last call, none of which may identify anyone. */
function records(): Record<string, unknown>[] {
  const lines = mocks.lines.splice(0);
  for (const line of lines) {
    expect(line).not.toMatch(/invented|203\.0\.113|https?:|\/dossiers|"url/i);
    expect(line).not.toContain("droppedFields");
  }
  return lines.map((line) => JSON.parse(line) as Record<string, unknown>);
}

const reserveRead = vi.fn();

beforeEach(() => {
  mocks.lines.length = 0;
  // Each test in a later minute, so none inherits another's log allowance.
  mocks.now += 60 * 60_000;
  vi.spyOn(Date, "now").mockImplementation(() => mocks.now);
  reserveRead.mockReset().mockResolvedValue({ allowed: true, retryAt: null });
  mocks.container.searches = createSearchService({
    repositories: {
      rateLimits: { reserveRead }
    } as unknown as Repositories,
    queue: { enqueue: vi.fn() },
    raiderio: { getCharacter: vi.fn() },
    config: applicationConfigSchema.parse({
      BOT_API_KEY: "b".repeat(32),
      RATE_LIMIT_HASH_SECRET: "r".repeat(32)
    })
  });
});

it("logs a report as one event of known fields and stores nothing (#795)", async () => {
  const response = await POST(
    report(
      JSON.stringify({
        ...valid,
        url: "https://slashwho.example/dossiers/eu/inventedrealm/inventedname",
        name: "inventedname",
        error: "TypeError: inventedname is not defined",
        id: "inventedid"
      })
    )
  );

  expect(response.status).toBe(204);
  expect(response.headers.get("cache-control")).toBe("no-store");
  await expect(response.text()).resolves.toBe("");
  const [event, request, ...rest] = records();
  expect(rest).toEqual([]);
  expect(event).toEqual({
    level: 30,
    time: expect.any(Number),
    event: "client_dossier_load",
    ...valid,
    lcpMs: 900,
    failures: 0,
    suppressed: 0
  });
  expect(request).toMatchObject({
    event: "http_request",
    endpoint: "dossier_load",
    status: 204
  });
});

it("is limited like a public read, from a separate allowance", async () => {
  await POST(report());
  expect(reserveRead).toHaveBeenCalledExactlyOnceWith(
    expect.stringMatching(/^client-report:[0-9a-f]{64}$/),
    300,
    expect.any(Date),
    expect.any(Date)
  );
  records();

  reserveRead.mockResolvedValue({
    allowed: false,
    retryAt: new Date(mocks.now + 30_000)
  });
  const response = await POST(report());
  expect(response.status).toBe(429);
  expect(response.headers.get("retry-after")).not.toBeNull();
  expect(records()).toMatchObject([
    { event: "http_request", status: 429, limiter: "client_report" }
  ]);
});

it.each([
  ["another site", { "sec-fetch-site": "cross-site" }],
  ["a sibling subdomain", { "sec-fetch-site": "same-site" }],
  ["a caller with a key", { authorization: "Bearer inventedkey" }]
])("refuses %s before anything else", async (_case, headers) => {
  const response = await POST(report(undefined, headers));
  expect(response.status).toBe(403);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(reserveRead).not.toHaveBeenCalled();
  expect(records()).toMatchObject([{ reason: "not_same_origin" }]);
});

it("refuses a caller whose browser does not say where it is", async () => {
  const request = report();
  request.headers.delete("sec-fetch-site");
  expect((await POST(request)).status).toBe(403);
});

it.each([
  [
    "a beacon sent as plain text",
    JSON.stringify(valid),
    { "content-type": "text/plain;charset=UTF-8" },
    "invalid_content_type"
  ],
  ["a body that is not JSON", "inventedname", {}, "invalid_json"],
  ["an empty body", "", {}, "invalid_json"],
  [
    "a field of the wrong type",
    JSON.stringify({ ...valid, lcpMs: "inventedname" }),
    {},
    "invalid_payload"
  ],
  [
    "a literal it does not know",
    JSON.stringify({ ...valid, viewStart: "inventedname" }),
    {},
    "invalid_payload"
  ],
  ["a body too large", " ".repeat(2_049), {}, "too_large"]
])("refuses %s with a closed reason", async (_case, body, headers, reason) => {
  const response = await POST(report(body, headers));
  expect(response.status).toBe(400);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(records()).toMatchObject([
    { event: "http_request", endpoint: "dossier_load", status: 400, reason }
  ]);
});

it("does not let a flood of refusals or reports flood the log", async () => {
  // Break caught: one line a request, on a route anyone can call.
  for (let call = 0; call < 200; call += 1) await POST(report("inventedname"));
  expect(records()).toHaveLength(1);

  for (let call = 0; call < 200; call += 1) await POST(report());
  const written = records();
  for (const event of ["client_dossier_load", "http_request"])
    expect(written.filter((line) => line.event === event)).toHaveLength(60);

  mocks.now += 60_000;
  await POST(report("inventedname"));
  await POST(report());
  expect(records().map((line) => [line.event, line.suppressed])).toEqual([
    ["http_request", 199],
    ["client_dossier_load", 140],
    ["http_request", 140]
  ]);
});

it("writes an unexpected failure once a minute, without its message", async () => {
  reserveRead.mockRejectedValue(new Error("inventedname"));
  for (let call = 0; call < 5; call += 1)
    expect((await POST(report())).status).toBe(500);
  expect(records()).toMatchObject([
    { event: "http_request", level: 40, errorName: "Error" }
  ]);
});
