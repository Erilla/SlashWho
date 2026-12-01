import {
  safeApiErrorSchema,
  warcraftLogsCharacterResolutionSchema
} from "@slashwho/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { webLogger } from "../../../../../server/logger";
import type {
  CharacterIdResolution,
  CharacterIdResolver
} from "../../../../../server/warcraft-logs-characters";

let resolution: CharacterIdResolution;
let readAllowed:
  { allowed: true } | { allowed: false; retryAfterSeconds: number };
const resolve = vi.fn<CharacterIdResolver["resolve"]>(async () => resolution);

vi.mock("../../../../../server/container", () => ({
  getContainer: async () => ({
    characterIds: { resolve },
    searches: { authorizePublicRead: async () => readAllowed }
  })
}));

vi.mock("../../../../../server/config", () => ({
  loadWebConfig: () => ({
    dossier: {
      raiderIoBaseUrl: "https://raider.io",
      raiderIoTimeoutMs: 10_000,
      blizzardClientId: "blizzard-client-id",
      blizzardClientSecret: "blizzard-client-secret",
      evidenceJobCredentialEncryptionKey: Buffer.alloc(32)
    }
  })
}));

import { WARCRAFT_LOGS_LOOKUP_DEADLINE_MS } from "../../../../../server/warcraft-logs-characters";
import { GET } from "./route";

function request(headers: Record<string, string> = {}): Request {
  return new Request(
    "https://slashwho.example/api/warcraft-logs/characters/40989140",
    { headers: { "x-real-ip": "203.0.113.8", ...headers } }
  );
}

function context(characterId: string) {
  return { params: Promise.resolve({ characterId }) };
}

beforeEach(() => {
  resolve.mockClear();
  readAllowed = { allowed: true };
  resolve.mockImplementation(async () => resolution);
  resolution = {
    kind: "character",
    outcome: "identity",
    character: {
      characterId: 40989140,
      region: "eu",
      realm: "silvermoon",
      name: "Ryun"
    }
  };
});

describe("GET /api/warcraft-logs/characters/:characterId", () => {
  it("answers with the resolved character and never lets it be cached", async () => {
    const response = await GET(request(), context("40989140"));

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(
      warcraftLogsCharacterResolutionSchema.parse(await response.json())
    ).toEqual({
      characterId: 40989140,
      region: "eu",
      realm: "silvermoon",
      name: "Ryun"
    });
    expect(resolve).toHaveBeenCalledWith(
      40989140,
      undefined,
      expect.any(AbortSignal)
    );
  });

  it("times the resolution as a Warcraft Logs call in the request record", async () => {
    // Break caught: an untimed upstream call leaves the http_request record
    // with a durationMs and no breakdown of where it went (#505).
    const info = vi.spyOn(webLogger, "info").mockImplementation(() => {});
    try {
      await GET(request(), context("40989140"));

      expect(info).toHaveBeenCalledWith(
        expect.objectContaining({
          event: "http_request",
          endpoint: "warcraft_logs_character",
          warcraftLogsCalls: 1,
          warcraftLogsMs: expect.any(Number),
          warcraftLogsMaxCallMs: expect.any(Number)
        })
      );
    } finally {
      info.mockRestore();
    }
  });

  it("passes a visitor's own Warcraft Logs credentials through", async () => {
    await GET(
      request({
        "x-wcl-client-id": "visitor-id",
        "x-wcl-client-secret": "visitor-secret"
      }),
      context("40989140")
    );

    expect(resolve).toHaveBeenCalledWith(
      40989140,
      { clientId: "visitor-id", clientSecret: "visitor-secret" },
      expect.any(AbortSignal)
    );
  });

  it.each(["0", "-1", "4.5", "1e6", "abc", "99999999999999999999", "0012"])(
    "rejects the ID %s without spending a request",
    async (characterId) => {
      const response = await GET(request(), context(characterId));

      expect(response.status).toBe(400);
      expect(safeApiErrorSchema.parse(await response.json()).error.code).toBe(
        "invalid_character_url"
      );
      expect(resolve).not.toHaveBeenCalled();
    }
  );

  it("is rate limited as a public read before spending a request", async () => {
    // Break caught: an unthrottled endpoint would let anyone drain the
    // Warcraft Logs hourly allowance the evidence worker depends on.
    readAllowed = { allowed: false, retryAfterSeconds: 7 };

    const response = await GET(request(), context("40989140"));

    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("7");
    expect(resolve).not.toHaveBeenCalled();
  });

  it.each([
    [
      { kind: "not_found", outcome: "not_found" } as const,
      404,
      "character_not_found"
    ],
    [
      { kind: "not_found", outcome: "private" } as const,
      404,
      "character_not_found"
    ],
    [
      { kind: "unavailable", outcome: "auth" } as const,
      503,
      "upstream_unavailable"
    ],
    [
      { kind: "unavailable", outcome: "timeout" } as const,
      503,
      "upstream_unavailable"
    ]
  ])("maps %o to %i, recording its outcome", async (result, status, code) => {
    // Break caught (#894): an unavailable lookup was a bare 503, with no
    // record of whether the token was refused, the request timed out, or
    // Warcraft Logs changed its schema.
    resolution = result;
    const info = vi.spyOn(webLogger, "info").mockImplementation(() => {});
    try {
      const response = await GET(request(), context("40989140"));

      expect(response.status).toBe(status);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(safeApiErrorSchema.parse(await response.json()).error.code).toBe(
        code
      );
      expect(info).toHaveBeenCalledWith(
        expect.objectContaining({
          event: "http_request",
          endpoint: "warcraft_logs_character",
          wclLookupOutcome: result.outcome
        })
      );
    } finally {
      info.mockRestore();
    }
  });

  it("records a resolved identity's outcome", async () => {
    const info = vi.spyOn(webLogger, "info").mockImplementation(() => {});
    try {
      await GET(request(), context("40989140"));
      expect(info).toHaveBeenCalledWith(
        expect.objectContaining({ wclLookupOutcome: "identity" })
      );
    } finally {
      info.mockRestore();
    }
  });

  it("answers a lookup that outlives its deadline as timeout, never not found (#894)", async () => {
    // Break caught: with only the browser's signal, a stalled Warcraft Logs
    // request held the web request open with no bound.
    // AbortSignal.timeout runs on Node's own timers, out of reach of fake
    // timers, so the lookup's deadline is stood in for by one the test fires.
    const lookupDeadline = new AbortController();
    const realTimeout = AbortSignal.timeout.bind(AbortSignal);
    const timeout = vi
      .spyOn(AbortSignal, "timeout")
      .mockImplementation((ms) =>
        ms === WARCRAFT_LOGS_LOOKUP_DEADLINE_MS
          ? lookupDeadline.signal
          : realTimeout(ms)
      );
    const info = vi.spyOn(webLogger, "info").mockImplementation(() => {});
    try {
      let lookupSignal: AbortSignal | undefined;
      resolve.mockImplementation(
        (_id, _credentials, signal) =>
          new Promise((_, reject) => {
            lookupSignal = signal;
            signal?.addEventListener("abort", () => reject(signal.reason));
          })
      );

      const pending = GET(request(), context("40989140"));
      await vi.waitFor(() => expect(lookupSignal).toBeDefined());
      lookupDeadline.abort(new DOMException("Deadline", "TimeoutError"));
      const response = await pending;

      expect(lookupSignal?.aborted).toBe(true);
      expect(response.status).toBe(503);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(safeApiErrorSchema.parse(await response.json()).error.code).toBe(
        "upstream_unavailable"
      );
      expect(info).toHaveBeenCalledWith(
        expect.objectContaining({
          event: "http_request",
          status: 503,
          wclLookupOutcome: "timeout",
          warcraftLogsTimeoutCalls: 1
        })
      );
    } finally {
      info.mockRestore();
      timeout.mockRestore();
    }
  });

  it("does not answer for a visitor who has gone, nor call it a timeout", async () => {
    const controller = new AbortController();
    resolve.mockImplementation(
      (_id, _credentials, signal) =>
        new Promise((_, reject) => {
          signal?.addEventListener("abort", () => reject(signal.reason));
          controller.abort(new Error("visitor_gone"));
        })
    );
    // The lookup threw, so the request record is at warn (#869).
    const warn = vi.spyOn(webLogger, "warn").mockImplementation(() => {});
    try {
      const gone = new Request(request(), { signal: controller.signal });
      await GET(gone, context("40989140"));
      expect(warn).toHaveBeenCalledWith(
        expect.objectContaining({ event: "http_request" })
      );
      expect(warn).toHaveBeenCalledWith(
        expect.not.objectContaining({ wclLookupOutcome: "timeout" })
      );
    } finally {
      warn.mockRestore();
    }
  });
});
