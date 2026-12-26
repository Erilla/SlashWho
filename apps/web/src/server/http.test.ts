import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import {
  createWorkTracker,
  WORK_MEMORY_FIELDS,
  recordDatabasePoolCheckout,
  recordDatabasePoolExhaustion,
  upstreamThrottleRecord
} from "@slashwho/application";
import { DatabasePoolExhaustedError } from "@slashwho/database";
import { describe, expect, it, vi } from "vitest";

import {
  dossierStartResponseSchema,
  parseApplicantDossier,
  publicErrorCodeSchema,
  publicErrorHttpStatus,
  publicErrorMessages
} from "@slashwho/contracts";

import {
  apiError,
  dossierResponse,
  etagOf,
  ifNoneMatch,
  jsonNoStore,
  notModified,
  publicReadAuthorizationResponse,
  resolveCharacterRoute,
  sharedRequestTracker,
  startResultResponse,
  withHttpRequest,
  type HttpRequestOptions
} from "./http";
import { errorName } from "./error-name";
import { createWebLogger } from "./logger";

const silentLogger = { info: () => {}, warn: () => {} };
/** Opts a request into Server-Timing with the gate on. */
const timed = { serverTiming: () => true };

async function errorCode(response: Response): Promise<string> {
  return ((await response.json()) as { error: { code: string } }).error.code;
}

describe("resolveCharacterRoute", () => {
  const context = (params: {
    region: string;
    realm: string;
    name: string;
  }) => ({
    params: Promise.resolve(params)
  });

  it("refuses a non-canonical spelling when the route requires one", async () => {
    const result = await resolveCharacterRoute(
      context({ region: "EU", realm: "Silvermoon", name: "Ryii" }),
      { requireCanonical: true }
    );
    expect("refusal" in result).toBe(true);
    if (!("refusal" in result)) return;
    expect(result.refusal.status).toBe(400);
    expect(await errorCode(result.refusal)).toBe("invalid_character_url");
  });

  it("hands a non-canonical spelling back to a route that redirects it", async () => {
    const result = await resolveCharacterRoute(
      context({ region: "EU", realm: "Silvermoon", name: "Ryii" }),
      { requireCanonical: false }
    );
    expect(result).toEqual({
      key: { region: "eu", realm: "silvermoon", name: "ryii" },
      canonical: false
    });
  });

  it("refuses a name that cannot be decoded", async () => {
    const result = await resolveCharacterRoute(
      context({ region: "eu", realm: "silvermoon", name: "%E0%A4%A" }),
      { requireCanonical: false }
    );
    expect("refusal" in result).toBe(true);
  });
});

describe("jsonNoStore", () => {
  it("validates the body and marks it no-store alongside the caller's headers", async () => {
    const response = jsonNoStore(
      dossierStartResponseSchema,
      { kind: "ready" },
      { status: 201, headers: { location: "/elsewhere" } }
    );
    expect(response.status).toBe(201);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("location")).toBe("/elsewhere");
    expect(await response.json()).toEqual({ kind: "ready" });
  });

  it("refuses a body its contract does not allow", () => {
    expect(() =>
      jsonNoStore(dossierStartResponseSchema, { kind: "ready", extra: 1 })
    ).toThrow();
  });
});

describe("startResultResponse", () => {
  const jobId = "54f14e37-7df7-43db-91d5-21e797d1d145";

  it("points a queued job at its status endpoint", async () => {
    const response = startResultResponse({
      kind: "job",
      jobId,
      status: "queued",
      statusUrl: `/api/dossiers/jobs/${jobId}`,
      characterUrl: "/characters/eu/silvermoon/ryii",
      staleCharacter: null,
      joinedExistingRun: false,
      profile: {
        key: { region: "eu", realm: "silvermoon", name: "ryii" },
        displayName: "Ryii",
        className: "Mage",
        level: 80,
        guild: null,
        ownerId: null,
        profileGuess: null,
        declaredMain: null
      }
    });
    expect(response.status).toBe(202);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("location")).toBe(
      `/api/dossiers/jobs/${jobId}`
    );
    expect(await response.json()).toEqual({
      kind: "job",
      jobId,
      status: "queued"
    });
  });

  it("carries a throttle's retry delay", async () => {
    const response = startResultResponse({
      kind: "rate_limited",
      limiter: "public_read",
      retryAfterSeconds: 7
    });
    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("7");
  });

  it("maps a refusal to its public error", async () => {
    const response = startResultResponse({
      kind: "not_found",
      code: "suppressed_character"
    });
    expect(await errorCode(response)).toBe("suppressed_character");
  });
});

describe("refusal causes on http_request (#859)", () => {
  /** The record as the real web logger writes it, allowlist included. */
  async function recorded(action: () => Promise<Response>) {
    const lines: string[] = [];
    const response = await withHttpRequest(
      "dossier_start",
      action,
      createWebLogger({ write: (line: string) => lines.push(line) })
    );
    expect(lines).toHaveLength(1);
    const record = JSON.parse(lines[0]!) as Record<string, unknown>;
    expect(record).not.toHaveProperty("droppedFields");
    return { response, record };
  }

  it("records every public error code, and answers exactly as before", async () => {
    // Break caught: 404, 409 and 503 each cover several codes, and the
    // record carried the status alone.
    for (const code of publicErrorCodeSchema.options) {
      const { response, record } = await recorded(async () => apiError(code));
      expect(record).toMatchObject({
        code,
        status: publicErrorHttpStatus[code]
      });
      expect(record).not.toHaveProperty("limiter");
      expect(record).not.toHaveProperty("retryAfterMs");
      expect(response.status).toBe(publicErrorHttpStatus[code]);
      expect([...response.headers.keys()].sort()).toEqual([
        "cache-control",
        "content-type",
        "x-request-id"
      ]);
      expect(await response.json()).toEqual({
        error: { code, message: publicErrorMessages[code] }
      });
    }
  });

  it("records which limiter refused a start, and for how long", async () => {
    for (const limiter of ["public_read", "search_reservation"] as const) {
      const { response, record } = await recorded(async () =>
        startResultResponse({
          kind: "rate_limited",
          limiter,
          retryAfterSeconds: 7
        })
      );
      expect(record).toMatchObject({
        status: 429,
        code: "rate_limited",
        limiter,
        retryAfterMs: 7_000
      });
      expect(response.headers.get("retry-after")).toBe("7");
      expect(await response.text()).not.toContain(limiter);
    }
  });

  it("records which limiter an authorisation was refused by", async () => {
    const { record } = await recorded(async () =>
      publicReadAuthorizationResponse({
        allowed: false,
        limiter: "tier_search",
        retryAfterSeconds: 90
      })!
    );
    expect(record).toMatchObject({
      code: "rate_limited",
      limiter: "tier_search",
      retryAfterMs: 90_000
    });
  });

  it("records the code of the fixed error a thrown request is answered with", async () => {
    const thrown = await recorded(async () => {
      throw new Error("boom");
    });
    expect(thrown.record).toMatchObject({ status: 500, code: "search_failed" });
    const unreadable = await recorded(
      async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.error(new Error("boom"));
            }
          }),
          { headers: { "content-type": "application/json" } }
        )
    );
    expect(unreadable.record).toMatchObject({
      status: 500,
      code: "search_failed"
    });
  });

  it("records no code for a request that was not refused", async () => {
    const { record } = await recorded(async () => Response.json({ ok: true }));
    for (const field of ["code", "limiter", "retryAfterMs"]) {
      expect(record).not.toHaveProperty(field);
    }
  });
});

describe("withHttpRequest", () => {
  it("marks a response that names no caching policy no-store", async () => {
    // Break caught: a handler that forgets the header would let a proxy or
    // browser cache a dossier (CLAUDE.md: assembled dossiers are no-store).
    const json = await withHttpRequest(
      "dossier",
      async () => Response.json({ ok: true }),
      silentLogger
    );
    const redirect = await withHttpRequest(
      "dossier",
      async () =>
        new Response(null, {
          status: 308,
          headers: { location: "/elsewhere" }
        }),
      silentLogger
    );
    expect(json.headers.get("cache-control")).toBe("no-store");
    expect(redirect.headers.get("cache-control")).toBe("no-store");
  });

  it("keeps a caching policy the handler chose", async () => {
    const response = await withHttpRequest(
      "dossier",
      async () =>
        Response.json(
          { ok: true },
          { headers: { "cache-control": "private, max-age=5" } }
        ),
      silentLogger
    );
    expect(response.headers.get("cache-control")).toBe("private, max-age=5");
  });

  it("reports the request's timing buckets as Server-Timing", async () => {
    // Issue #646: the profiler and browser devtools attribute server time
    // from this header, because the log records do not outlive a deployment.
    let now = 0;
    const clock = () => now;
    const response = await withHttpRequest(
      "dossier",
      async (scope) => {
        await scope.time("db", async () => {
          now += 40;
        });
        await scope.time("blizzard", async () => {
          now += 25;
        });
        scope.observe("limiterWaitMs", 5);
        now += 10;
        return Response.json({ ok: true });
      },
      silentLogger,
      clock,
      timed
    );

    expect(response.headers.get("server-timing")).toBe(
      "total;dur=75, db;dur=40, blizzard;dur=25, limiterWait;dur=5, respond;dur=0"
    );
  });

  it("times reading the body back as respond, inside the Server-Timing total", async () => {
    // Issue #687: `countedResponse` reads a dossier's body a second time to
    // count it, which no bucket covered and which ran after the header had
    // already been written, so the header could not show it.
    let now = 0;
    const records: Record<string, unknown>[] = [];
    const response = await withHttpRequest(
      "dossier",
      async (scope) => {
        const body = new ReadableStream<Uint8Array>({
          pull(controller) {
            now += 30;
            controller.enqueue(new TextEncoder().encode('{"ok":true}'));
            controller.close();
          }
        });
        return scope.time(
          "respond",
          async () =>
            new Response(body, {
              headers: { "content-type": "application/json" }
            })
        );
      },
      {
        info: (value) => records.push(value),
        warn: (value) => records.push(value)
      },
      () => now,
      timed
    );

    expect(await response.json()).toEqual({ ok: true });
    expect(response.headers.get("server-timing")).toBe(
      "total;dur=30, respond;dur=30"
    );
    expect(records[0]).toMatchObject({
      durationMs: 30,
      respondMs: 30,
      respondCalls: 2
    });
  });

  it("sends no Server-Timing from an endpoint that did not opt in", async () => {
    // Break caught (#670 review): account recovery answers neutrally whether
    // or not an address has an account, but only an active account costs the
    // outbox write, so an exact server duration would let anyone tell them
    // apart. Only the dossier read opts in.
    const response = await withHttpRequest(
      "account_recovery",
      async (scope) => {
        await scope.time("db", async () => "ok");
        return Response.json({ ok: true });
      },
      silentLogger
    );
    expect(response.headers.has("server-timing")).toBe(false);
  });

  it("sends no Server-Timing while the flag that gates it is off", async () => {
    // Break caught (#670 review): on a production dossier read the header
    // would show any visitor the shared limiter's wait and whether another
    // visitor's read had warmed the cache.
    const off = await withHttpRequest(
      "dossier",
      async () => Response.json({ ok: true }),
      silentLogger,
      undefined,
      { serverTiming: () => false }
    );
    const unreadable = await withHttpRequest(
      "dossier",
      async () => Response.json({ ok: true }),
      silentLogger,
      undefined,
      {
        serverTiming: () => {
          throw new Error("invalid_configuration");
        }
      }
    );
    expect(off.headers.has("server-timing")).toBe(false);
    expect(unreadable.headers.has("server-timing")).toBe(false);
  });

  it("times a request that failed as well as one that succeeded", async () => {
    const response = await withHttpRequest(
      "dossier",
      async () => {
        throw new Error("boom");
      },
      silentLogger,
      () => 0,
      timed
    );
    expect(response.status).toBe(500);
    expect(response.headers.get("server-timing")).toBe(
      "total;dur=0, respond;dur=0"
    );
  });

  it("puts durations alone in Server-Timing, never a call's name", async () => {
    // Break caught: the header is readable by anyone who can load the page,
    // so a label such as dbMaxCallName or a count must not leak into it.
    const response = await withHttpRequest(
      "dossier",
      async (scope) => {
        await scope.time("db", async () => "ok", "evidence.reserve");
        await scope.time("raiderIoRankings", async () => "ok", "rankings");
        scope.increment("cacheHits");
        scope.mark("runJoined");
        return Response.json({ ok: true });
      },
      silentLogger,
      undefined,
      timed
    );

    const header = response.headers.get("server-timing") ?? "";
    const metrics = header.split(", ").map((entry) => entry.split(";")[0]);
    expect(metrics).toEqual(["total", "db", "raiderIoRankings", "respond"]);
    for (const entry of header.split(", ")) {
      expect(entry).toMatch(/^[A-Za-z]+;dur=\d+$/);
    }
  });

  it("reports only total and the count when nothing else was timed", async () => {
    const response = await withHttpRequest(
      "dossier",
      async () => Response.json({ ok: true }),
      silentLogger,
      () => 0,
      timed
    );
    expect(response.headers.get("server-timing")).toBe(
      "total;dur=0, respond;dur=0"
    );
  });

  it("folds the scope's totals into the emitted record", async () => {
    const records: Record<string, unknown>[] = [];
    const logger = {
      info: (value: Record<string, unknown>) => records.push(value),
      warn: (value: Record<string, unknown>) => records.push(value)
    };

    await withHttpRequest(
      "dossier",
      async (scope) => {
        scope.increment("cacheHits");
        await scope.time("blizzard", async () => "ok");
        return Response.json({ ok: true });
      },
      logger
    );

    expect(records[0]).toMatchObject({
      cacheHits: 1,
      blizzardCalls: 1
    });
  });

  it("records the fast end of Blizzard's successful calls", async () => {
    // Issue #696: the worker's fast end was measured with 10 reads in flight;
    // nothing showed whether the web's dossier reads, at lower concurrency,
    // see a faster Blizzard.
    const records: Record<string, unknown>[] = [];
    const logger = {
      info: (value: Record<string, unknown>) => records.push(value),
      warn: (value: Record<string, unknown>) => records.push(value)
    };
    let now = 0;

    const response = await withHttpRequest(
      "dossier",
      async (scope) => {
        await scope.time("blizzard", async () => {
          now += 240;
        });
        await scope.time("blizzard", async () => {
          now += 60;
        });
        // A quick failure says nothing about how fast Blizzard answers.
        await scope
          .time("blizzard", async () => {
            now += 5;
            throw new Error("not_found");
          })
          .catch(() => undefined);
        return Response.json({ ok: true });
      },
      logger,
      () => now,
      timed
    );

    expect(records[0]).toMatchObject({
      blizzardCalls: 3,
      blizzardMinCallMs: 60,
      blizzardFastCalls: 1,
      blizzardFastCallThresholdMs: 100
    });
    // A per-request header, not a record: it keeps durations of buckets
    // alone, and the fast end is read from the records.
    const header = response.headers.get("server-timing") ?? "";
    expect(header).toContain("blizzard;dur=305");
    expect(header).not.toMatch(/MinCall|FastCall/);
  });

  it("charges an upstream throttle to the request that hit it", async () => {
    // Break caught: the shared clients' onThrottle hook runs with no scope in
    // hand, so without the request's attribution the throttle would reach
    // only the standalone line and never this record (#508).
    const records: Record<string, unknown>[] = [];
    const logger = {
      info: (value: Record<string, unknown>) => records.push(value),
      warn: (value: Record<string, unknown>) => records.push(value)
    };
    let throttleLine: Record<string, unknown> | undefined;

    await withHttpRequest(
      "dossier",
      async () => {
        throttleLine = upstreamThrottleRecord("blizzard", {
          retryAfterMs: 1_500
        });
        return Response.json({ ok: true });
      },
      logger
    );

    expect(records[0]).toMatchObject({
      blizzardThrottles: 1,
      blizzardRetryAfterMaxMs: 1_500
    });
    expect(throttleLine).toMatchObject({
      correlationId: records[0]!.correlationId
    });
  });

  it("marks a joined run as runJoined: true on the emitted record", async () => {
    const records: Record<string, unknown>[] = [];
    const logger = {
      info: (value: Record<string, unknown>) => records.push(value),
      warn: (value: Record<string, unknown>) => records.push(value)
    };

    await withHttpRequest(
      "dossier_start",
      async (scope) => {
        scope.mark("runJoined");
        return Response.json({ ok: true });
      },
      logger
    );

    expect(records[0]).toMatchObject({ runJoined: true });
  });

  it("omits runJoined entirely when the run was not joined", async () => {
    const records: Record<string, unknown>[] = [];
    const logger = {
      info: (value: Record<string, unknown>) => records.push(value),
      warn: (value: Record<string, unknown>) => records.push(value)
    };

    await withHttpRequest(
      "dossier_start",
      async () => Response.json({ ok: true }),
      logger
    );

    expect(records[0]).not.toHaveProperty("runJoined");
  });

  it("returns a body the caller can still read after garbage collection", async () => {
    // Node's bundled undici ties a cloned response's finaliser to the
    // original's tee branch: collecting a discarded clone cancels the body
    // the caller has yet to read.
    setFlagsFromString("--expose-gc");
    const gc = runInNewContext("gc") as () => void;
    const logger = { info: () => {}, warn: () => {} };

    const response = await withHttpRequest(
      "register",
      async () => Response.json({ items: [1, 2] }, { status: 202 }),
      logger
    );
    gc();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(response.status).toBe(202);
    expect(await response.json()).toEqual({ items: [1, 2] });
  });

  it("keeps the status, headers and counted items of a JSON response", async () => {
    const records: Record<string, unknown>[] = [];
    const logger = {
      info: (value: Record<string, unknown>) => records.push(value),
      warn: (value: Record<string, unknown>) => records.push(value)
    };
    const headers = new Headers({ "cache-control": "no-store" });
    headers.append("set-cookie", "a=1; Path=/");
    headers.append("set-cookie", "b=2; Path=/");

    const response = await withHttpRequest(
      "list",
      async () =>
        Response.json(
          { items: [1, 2, 3] },
          { status: 201, statusText: "Created", headers }
        ),
      logger
    );

    expect(records[0]).toMatchObject({ status: 201, count: 3 });
    expect(response.status).toBe(201);
    expect(response.statusText).toBe("Created");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("x-request-id")).toBe(
      records[0]?.correlationId
    );
    expect(response.headers.getSetCookie()).toEqual([
      "a=1; Path=/",
      "b=2; Path=/"
    ]);
    expect(await response.json()).toEqual({ items: [1, 2, 3] });
  });

  it("records the response body's UTF-8 byte length, never in Server-Timing (#863)", async () => {
    // Multi-byte characters, so a character count would come out short.
    const body = { items: ["Ærí", "ÿ"], note: "名前" };
    const records: Record<string, unknown>[] = [];
    const response = await withHttpRequest(
      "dossier",
      async () => Response.json(body),
      {
        info: (value) => records.push(value),
        warn: (value) => records.push(value)
      },
      () => 0,
      timed
    );

    const text = await response.text();
    expect(records[0]?.responseBytes).toBe(Buffer.byteLength(text, "utf8"));
    expect(records[0]?.responseBytes).toBeGreaterThan(text.length);
    expect(Number.isInteger(records[0]?.responseBytes)).toBe(true);
    expect(response.headers.get("server-timing")).not.toMatch(/bytes/i);
  });

  it("records a dossier's count and size as reading its body back would (#828)", async () => {
    // The two must agree, or `count` and `responseBytes` change meaning for
    // the dossier alone. Multi-byte names, so a string length would fall short.
    const key = (name: string) =>
      ({ region: "eu", realm: "silvermoon", name }) as const;
    const dossier = parseApplicantDossier({
      root: key("ærí"),
      publishedVersion: "g.test",
      research: { state: "complete", message: "名前" },
      characters: ["ærí", "ÿ"].map((name) => ({
        key: key(name),
        displayName: name,
        className: null,
        raiderIoUrl: "https://raider.io/characters/eu/silvermoon/x",
        source: "submitted"
      })),
      raids: [],
      cuttingEdges: [],
      limitations: []
    });
    const records: Record<string, unknown>[] = [];
    const logger = {
      info: (value: Record<string, unknown>) => records.push(value),
      warn: (value: Record<string, unknown>) => records.push(value)
    };
    const sent = await withHttpRequest(
      "dossier",
      async () => dossierResponse(dossier, { connectionsPending: false }),
      logger
    );
    const readBack = await withHttpRequest(
      "dossier",
      async () => Response.json(dossier),
      logger
    );

    expect(records[0]).toMatchObject({ count: 2 });
    expect(records[0]?.count).toBe(records[1]?.count);
    expect(records[0]?.responseBytes).toBe(records[1]?.responseBytes);
    const body = await sent.text();
    expect(body).toBe(await readBack.text());
    expect(records[0]?.responseBytes).toBe(Buffer.byteLength(body, "utf8"));
    expect(sent.headers.get("content-type")).toBe(
      readBack.headers.get("content-type")
    );
    expect(sent.headers.get("cache-control")).toBe("no-store");

    // A type test: a copy with a field added is no longer a validated one.
    dossierResponse(
      // @ts-expect-error -- the spread drops the mark
      { ...dossier, groupStale: true },
      { connectionsPending: false }
    );
  });

  it("records an empty response as zero bytes", async () => {
    const records: Record<string, unknown>[] = [];
    await withHttpRequest(
      "dossier",
      async () => new Response(null, { status: 308 }),
      {
        info: (value) => records.push(value),
        warn: (value) => records.push(value)
      }
    );

    expect(records[0]).toMatchObject({ status: 308, responseBytes: 0 });
  });

  it("records the size of the error body a failed request sends", async () => {
    const records: Record<string, unknown>[] = [];
    const response = await withHttpRequest(
      "dossier",
      async () => {
        throw new Error("boom");
      },
      {
        info: (value) => records.push(value),
        warn: (value) => records.push(value)
      }
    );

    expect(records[0]?.responseBytes).toBe(
      Buffer.byteLength(await response.text(), "utf8")
    );
  });

  it("reports a JSON body that fails mid-read as a failed request", async () => {
    const records: Record<string, unknown>[] = [];
    const logger = {
      info: (value: Record<string, unknown>) => records.push(value),
      warn: (value: Record<string, unknown>) => records.push(value)
    };
    const broken = new ReadableStream({
      pull(controller) {
        controller.error(new TypeError("upstream reset"));
      }
    });

    const response = await withHttpRequest(
      "list",
      async () =>
        new Response(broken, {
          headers: { "content-type": "application/json" }
        }),
      logger
    );

    expect(response.status).toBe(500);
    expect(response.headers.get("x-request-id")).toBe(
      records[0]?.correlationId
    );
    expect(records[0]).toMatchObject({ status: 500, errorName: "TypeError" });
  });

  it("writes a failed request at warn and every other at info, never the message (#869)", async () => {
    // Break caught: every request record was at info, so a level filter
    // could not tell a failed request from the thousands that succeeded.
    const logger = { info: vi.fn(), warn: vi.fn() };

    await withHttpRequest(
      "list",
      async () => Response.json({ items: [] }),
      logger
    );
    await withHttpRequest(
      "list",
      async () => {
        throw new TypeError("Fakename#1234 https://raider.io/x?access_key=k");
      },
      logger
    );

    expect(logger.info).toHaveBeenCalledOnce();
    expect(logger.info.mock.calls[0]![0]).not.toHaveProperty("errorName");
    expect(logger.warn).toHaveBeenCalledOnce();
    expect(logger.warn.mock.calls[0]![0]).toMatchObject({
      event: "http_request",
      status: 500,
      errorName: "TypeError",
      errorCode: null
    });
    expect(JSON.stringify(logger.warn.mock.calls)).not.toMatch(
      /Fakename|raider\.io|access_key/
    );
  });
});
it("returns a retryable no-store response when a web transaction times out on a lock", async () => {
  const response = await withHttpRequest(
    "dossier_connection",
    async () => {
      throw Object.assign(new Error("lock timeout"), { code: "55P03" });
    },
    { info: () => undefined, warn: () => undefined }
  );
  expect(response.status).toBe(503);
  expect(response.headers.get("retry-after")).toBe("5");
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(await errorCode(response)).toBe("upstream_unavailable");
});

describe("database pool exhaustion (#819)", () => {
  function capture() {
    const records: Record<string, unknown>[] = [];
    return {
      records,
      logger: {
        info: (r: Record<string, unknown>) => void records.push(r),
        warn: (r: Record<string, unknown>) => void records.push(r)
      }
    };
  }

  it("fails the whole request as a retryable no-store 503 and counts it", async () => {
    const { records, logger } = capture();
    const response = await withHttpRequest(
      "dossier",
      async () => {
        // The pool counts its own timed-out checkout, then the read rejects.
        recordDatabasePoolExhaustion();
        throw new DatabasePoolExhaustedError();
      },
      logger
    );
    expect(response.status).toBe(503);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("retry-after")).toBe("5");
    expect(await errorCode(response)).toBe("upstream_unavailable");
    expect(records[0]).toMatchObject({
      status: 503,
      errorName: "DatabasePoolExhaustedError",
      errorCode: "db_pool_exhausted",
      dbPoolExhausted: 1
    });
  });

  it("recognises the typed error as a cause and counts a rejection the pool did not count here", async () => {
    // A read shared with another request rejects without this request's
    // own checkout having timed out, so nothing was counted on its scope.
    const { records, logger } = capture();
    const response = await withHttpRequest(
      "dossier",
      async () => {
        throw new Error("evidence_read_failed", {
          cause: new DatabasePoolExhaustedError()
        });
      },
      logger
    );
    expect(response.status).toBe(503);
    expect(records[0]).toMatchObject({
      errorCode: "db_pool_exhausted",
      dbPoolExhausted: 1
    });
  });

  it("fails a whole read whose timed-out checkout was swallowed, never sending what is left", async () => {
    const { records, logger } = capture();
    const response = await withHttpRequest(
      "dossier",
      async () => {
        recordDatabasePoolExhaustion();
        recordDatabasePoolExhaustion();
        // A tolerant step fell back, so the read would otherwise succeed.
        return Response.json({ partial: true });
      },
      logger,
      undefined,
      { wholeRead: true }
    );
    expect(response.status).toBe(503);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await errorCode(response)).toBe("upstream_unavailable");
    expect(records[0]).toMatchObject({
      status: 503,
      errorCode: "db_pool_exhausted",
      dbPoolExhausted: 2
    });
  });

  it("still counts a swallowed timeout on a request that is not a whole read", async () => {
    const { records, logger } = capture();
    const response = await withHttpRequest(
      "dossier_recent_searches",
      async () => {
        recordDatabasePoolExhaustion();
        return Response.json({ items: [] });
      },
      logger
    );
    expect(response.status).toBe(200);
    expect(records[0]).toMatchObject({ status: 200, dbPoolExhausted: 1 });
    expect(records[0]).not.toHaveProperty("errorCode");
  });

  it("leaves the counter off a request that never waited out the pool", async () => {
    const { records, logger } = capture();
    await withHttpRequest(
      "dossier",
      async () => Response.json({}),
      logger,
      undefined,
      {
        wholeRead: true
      }
    );
    expect(records[0]).not.toHaveProperty("dbPoolExhausted");
  });
});

describe("database pool checkout wait (#879)", () => {
  it("puts the request's pool wait on its http_request record, beside dbMs", async () => {
    // Break caught: the pool records into the request's scope through the
    // attribution slot; a request that does not open one loses every wait.
    const records: Record<string, unknown>[] = [];
    await withHttpRequest(
      "dossier",
      async (scope) => {
        await scope.time("db", async () => {
          recordDatabasePoolCheckout({
            waitMs: 40,
            waitingCount: 3,
            totalCount: 12
          });
        });
        recordDatabasePoolCheckout({
          waitMs: 0,
          waitingCount: 0,
          totalCount: 12
        });
        return Response.json({});
      },
      { info: (r) => void records.push(r), warn: (r) => void records.push(r) }
    );
    expect(records[0]).toMatchObject({
      event: "http_request",
      dbPoolWaitMs: 40,
      dbPoolWaitMaxMs: 40,
      dbPoolWaitCalls: 2,
      dbPoolWaitingPeak: 3,
      dbPoolTotalPeak: 12
    });
  });

  it("leaves the fields off a request that never checked out a client", async () => {
    const records: Record<string, unknown>[] = [];
    await withHttpRequest("dossier", async () => Response.json({}), {
      info: (r) => void records.push(r),
      warn: (r) => void records.push(r)
    });
    expect(records[0]).not.toHaveProperty("dbPoolWaitCalls");
  });
});

it("logs the explicit name and registered code of a renamed constructor", async () => {
  class Stable extends Error {
    override readonly name = "RankingLookupFailure";
  }
  Object.defineProperty(Stable, "name", { value: "te" });
  const error = new Stable("rankings_unavailable");
  expect(errorName(error)).toBe("RankingLookupFailure");
  const records: Record<string, unknown>[] = [];
  const response = await withHttpRequest(
    "dossier",
    async () => {
      throw error;
    },
    {
      info: (record) => records.push(record),
      warn: (record) => records.push(record)
    }
  );
  expect(response.status).toBe(500);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(records[0]).toMatchObject({
    errorName: "RankingLookupFailure",
    errorCode: "rankings_unavailable"
  });
  expect(records[0]).not.toHaveProperty("message");
});

it("records a driver's code when response counting fails", async () => {
  const records: Record<string, unknown>[] = [];
  const body = new ReadableStream({
    start(controller) {
      controller.error(
        Object.assign(new Error("PRIVATE_ROW https://private"), {
          code: "40P01"
        })
      );
    }
  });
  const response = await withHttpRequest(
    "dossier",
    async () =>
      new Response(body, { headers: { "content-type": "application/json" } }),
    {
      info: (record) => records.push(record),
      warn: (record) => records.push(record)
    }
  );
  expect(response.status).toBe(500);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(records[0]).toMatchObject({ errorName: "Error", errorCode: "40P01" });
  expect(JSON.stringify(records)).not.toContain("PRIVATE_ROW");
});

it("preserves the first cause if the error response also fails counting", async () => {
  const records: Record<string, unknown>[] = [];
  const read = vi
    .spyOn(Response.prototype, "text")
    .mockRejectedValueOnce(
      Object.assign(new Error("private second cause"), { code: "40P01" })
    );
  try {
    await withHttpRequest(
      "dossier",
      async () => {
        throw Object.assign(new Error("rankings_unavailable"), {
          name: "RankingLookupFailure"
        });
      },
      {
        info: (record) => records.push(record),
        warn: (record) => records.push(record)
      }
    );
    expect(records[0]).toMatchObject({
      errorName: "RankingLookupFailure",
      errorCode: "rankings_unavailable"
    });
  } finally {
    read.mockRestore();
  }
});

describe("etag helpers", () => {
  it("quotes a deterministic hash of the body", () => {
    expect(etagOf({ a: 1 })).toBe(etagOf({ a: 1 }));
    expect(etagOf({ a: 1 })).not.toBe(etagOf({ a: 2 }));
    expect(etagOf({ a: 1 })).toMatch(/^"[0-9a-f]{64}"$/);
  });

  it("matches a list of tags and a wildcard", () => {
    const etag = etagOf({ a: 1 });
    expect(
      ifNoneMatch(
        new Request("https://slashwho.example", {
          headers: { "if-none-match": `"other", ${etag}` }
        }),
        etag
      )
    ).toBe(true);
    expect(
      ifNoneMatch(
        new Request("https://slashwho.example", {
          headers: { "if-none-match": "*" }
        }),
        etag
      )
    ).toBe(true);
    expect(
      ifNoneMatch(
        new Request("https://slashwho.example", {
          headers: { "if-none-match": '"other"' }
        }),
        etag
      )
    ).toBe(false);
  });

  it("keeps a 304 no-store and carries the tag", () => {
    const etag = etagOf({ a: 1 });
    const response = notModified(etag);
    expect(response.status).toBe(304);
    expect(response.headers.get("etag")).toBe(etag);
    expect(response.headers.get("cache-control")).toBe("no-store");
  });
});

describe("withHttpRequest process usage (#878)", () => {
  it("records CPU, loop use and overlapping requests, never in Server-Timing", async () => {
    // Break caught: no http_request record said whether a dossier assembly
    // was CPU-bound, or whether another request shared the process with it.
    const requests = createWorkTracker();
    const records: Record<string, unknown>[] = [];
    const logger = {
      info: (value: Record<string, unknown>) => records.push(value),
      warn: (value: Record<string, unknown>) => records.push(value)
    };
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });

    const slow = withHttpRequest(
      "dossier",
      async () => {
        await held;
        return Response.json({ ok: true });
      },
      logger,
      undefined,
      { ...timed, requests }
    );
    const quick = await withHttpRequest(
      "dossier",
      async () => Response.json({ ok: true }),
      logger,
      undefined,
      { ...timed, requests }
    );
    release();
    await slow;

    expect(records).toHaveLength(2);
    for (const record of records) {
      expect(record).toMatchObject({
        cpuUserMs: expect.any(Number),
        cpuSystemMs: expect.any(Number),
        eventLoopUtilization: expect.any(Number),
        eventLoopActiveMs: expect.any(Number),
        eventLoopDelayMaxMs: expect.any(Number),
        overlappingRequests: 1
      });
      expect(record).not.toHaveProperty("overlapping");
    }
    const header = quick.headers.get("server-timing") ?? "";
    expect(header).toMatch(/^total;dur=/);
    expect(header).not.toMatch(/cpu|eventLoop|overlapping/i);
  });

  it("counts a request alone as overlapping none", async () => {
    const records: Record<string, unknown>[] = [];
    await withHttpRequest(
      "dossier",
      async () => Response.json({ ok: true }),
      {
        info: (value) => records.push(value),
        warn: (value) => records.push(value)
      },
      undefined,
      { requests: createWorkTracker() }
    );
    expect(records[0]?.overlappingRequests).toBe(0);
  });

  it("records memory only for a request that asks, never in Server-Timing (#880)", async () => {
    const records: Record<string, unknown>[] = [];
    const logger = {
      info: (value: Record<string, unknown>) => records.push(value),
      warn: (value: Record<string, unknown>) => records.push(value)
    };
    const read = (options: HttpRequestOptions) =>
      withHttpRequest(
        "dossier",
        async () => Response.json({ ok: true }),
        logger,
        undefined,
        { ...timed, ...options, requests: createWorkTracker() }
      );
    const response = await read({ memory: true });
    await read({});
    expect(records[0]).toMatchObject({
      heapUsedStartBytes: expect.any(Number),
      heapUsedPeakBytes: expect.any(Number),
      rssPeakGrowthBytes: expect.any(Number)
    });
    for (const field of WORK_MEMORY_FIELDS)
      expect(records[1]).not.toHaveProperty(field);
    expect(response.headers.get("server-timing")).not.toMatch(/heap|rss/i);
  });

  it("shares one tracker across copies of this module", () => {
    // Next loads the proxy with its own copy of this module (#819); a
    // tracker per copy would miss the proxy's requests from the count.
    const target = {};
    expect(sharedRequestTracker(target)).toBe(sharedRequestTracker(target));
  });
});
