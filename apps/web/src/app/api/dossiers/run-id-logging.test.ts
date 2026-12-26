import type { CreateSearchResult } from "@slashwho/application";
import { discoveryRunStatusSchema } from "@slashwho/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  lines: [] as string[],
  start: vi.fn(),
  addConnectedCharacter: vi.fn(),
  authorizePublicRead: vi.fn(),
  getRun: vi.fn()
}));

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
  getContainer: async () => ({
    dossiers: {
      start: mocks.start,
      addConnectedCharacter: mocks.addConnectedCharacter
    },
    searches: {
      authorizePublicRead: mocks.authorizePublicRead,
      getRun: mocks.getRun
    }
  })
}));

import { POST as CONNECT } from "./[region]/[realm]/[name]/connected-characters/route";
import { GET } from "./jobs/[jobId]/route";
import { POST } from "./route";

const runId = "5af14e37-7df7-43db-91d5-21e797d1d14a";
const characterUrl = "https://raider.io/characters/eu/silvermoon/privatename";
const newFields = ["runId", "startResult", "jobStatus"];

function record(): Record<string, unknown> {
  expect(mocks.lines).toHaveLength(1);
  const line = mocks.lines[0]!;
  // No character, realm, URL or address, whatever the outcome.
  expect(line).not.toMatch(/privatename|silvermoon|https?:|203\.0\.113/i);
  const parsed = JSON.parse(line) as Record<string, unknown>;
  expect(parsed).not.toHaveProperty("droppedFields");
  return parsed;
}

function post(body: unknown): Request {
  return new Request("https://slashwho.example/api/dossiers", {
    method: "POST",
    headers: { "content-type": "application/json", "x-real-ip": "203.0.113.8" },
    body: JSON.stringify(body)
  });
}

function poll(
  jobId: string,
  headers: Record<string, string> = {}
): Promise<Response> {
  return GET(
    new Request("https://slashwho.example/api/dossiers/jobs/x", { headers }),
    { params: Promise.resolve({ jobId }) }
  );
}

function job(joinedExistingRun: boolean) {
  return {
    kind: "job",
    jobId: runId,
    status: "queued",
    statusUrl: `/api/v1/searches/${runId}`,
    characterUrl: "/characters/eu/silvermoon/privatename",
    staleCharacter: null,
    joinedExistingRun,
    profile: {}
  } as unknown as CreateSearchResult;
}

function storedRun(status: string) {
  return {
    jobId: runId,
    status,
    characterUrl: "/characters/eu/silvermoon/privatename",
    createdAt: "2026-09-11T12:00:00.000Z",
    startedAt: null,
    completedAt: null,
    retryAt: null,
    error: null
  };
}

beforeEach(() => {
  mocks.lines.length = 0;
  for (const mock of [
    mocks.start,
    mocks.addConnectedCharacter,
    mocks.authorizePublicRead,
    mocks.getRun
  ])
    mock.mockReset();
  mocks.authorizePublicRead.mockResolvedValue({ allowed: true });
});

describe("dossier_start's run id and start result (#885)", () => {
  it.each([
    ["job", false],
    ["joined", true]
  ] as const)("logs the run a %s start is for", async (startResult, joined) => {
    // Break caught: a joined run carries its creator's correlation id, so the
    // press that joined it could not be matched to any run.
    mocks.start.mockResolvedValue(job(joined));
    const response = await POST(post({ characterUrl }));
    const line = record();
    expect(line).toMatchObject({
      endpoint: "dossier_start",
      status: 202,
      startResult,
      runId
    });
    expect(line.runJoined).toBe(joined ? true : undefined);
    expect([...response.headers.keys()].sort()).toEqual([
      "cache-control",
      "content-type",
      "location",
      "x-request-id"
    ]);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({
      kind: "job",
      jobId: runId,
      status: "queued"
    });
  });

  const settled: ReadonlyArray<[string, CreateSearchResult, number]> = [
    [
      "ready",
      { kind: "character", character: {} } as unknown as CreateSearchResult,
      200
    ],
    [
      "ready",
      {
        kind: "group_ready",
        key: { region: "eu", realm: "silvermoon", name: "privatename" }
      },
      200
    ],
    ["refused", { kind: "not_found", code: "character_not_found" }, 404],
    ["refused", { kind: "not_found", code: "suppressed_character" }, 404],
    ["refused", { kind: "rejected", code: "connection_rejected" }, 409],
    ["refused", { kind: "invalid", code: "invalid_character_url" }, 400],
    ["refused", { kind: "unauthorized", code: "unauthorized" }, 401],
    [
      "refused",
      {
        kind: "client_ip_unavailable",
        code: "trusted_client_ip_unavailable"
      },
      400
    ],
    [
      "refused",
      { kind: "rate_limited", limiter: "public_read", retryAfterSeconds: 7 },
      429
    ],
    ["failed", { kind: "failed", code: "search_failed" }, 500],
    ["failed", { kind: "failed", code: "upstream_unavailable" }, 503]
  ];
  it.each(settled)("logs %s, and no run, for %j", async (name, result) => {
    mocks.start.mockResolvedValue(result);
    const response = await POST(post({ characterUrl }));
    const line = record();
    expect(line).toMatchObject({
      startResult: name,
      status: response.status
    });
    expect(line).not.toHaveProperty("runId");
    // Only a ready result may stand beside a success status here.
    expect(response.ok).toBe(name === "ready");
  });

  it("logs a body that names no character as refused", async () => {
    await POST(post({ characterUrl: "privatename" }));
    expect(record()).toMatchObject({
      status: 400,
      startResult: "refused",
      code: "invalid_character_url"
    });
    expect(mocks.start).not.toHaveBeenCalled();
  });

  it("logs a start that threw as failed", async () => {
    mocks.start.mockRejectedValue(new Error(characterUrl));
    await POST(post({ characterUrl }));
    const line = record();
    expect(line).toMatchObject({ status: 500, startResult: "failed" });
    expect(line).not.toHaveProperty("runId");
  });
});

describe("dossier_research_status's run id and job status (#885)", () => {
  it.each(discoveryRunStatusSchema.options)(
    "logs a poll that saw the run %s",
    async (status) => {
      mocks.getRun.mockResolvedValue(storedRun(status));
      const response = await poll(runId);
      expect(record()).toMatchObject({
        endpoint: "dossier_research_status",
        status: 200,
        runId,
        jobStatus: status
      });
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(await response.json()).toEqual({ status, error: null });
      expect(mocks.getRun).toHaveBeenCalledTimes(1);
    }
  );

  it.each([
    [{ "sec-fetch-site": "same-origin" }, true],
    [{ "sec-fetch-site": "same-origin", authorization: "Bearer key" }, false],
    [{ authorization: "Bearer key" }, false],
    [{ "sec-fetch-site": "cross-site" }, false],
    // The address opened by hand, and a script.
    [{ "sec-fetch-site": "none" }, false],
    [{}, false]
  ] as Array<[Record<string, string>, boolean]>)(
    "tells a page's poll from another caller's: %j (#886)",
    async (headers, seenByPage) => {
      mocks.getRun.mockResolvedValue(storedRun("complete"));
      await poll(runId, headers);
      expect(mocks.getRun).toHaveBeenCalledExactlyOnceWith(
        runId,
        expect.anything(),
        { seenByPage }
      );
    }
  );

  it("logs the stored run's id, not the caller's spelling of it", async () => {
    mocks.getRun.mockResolvedValue(storedRun("running"));
    await poll(runId.toUpperCase());
    expect(record().runId).toBe(runId);
    expect(mocks.lines[0]).not.toContain(runId.toUpperCase());
  });

  it.each([
    "privatename",
    "https://raider.io/characters/eu/silvermoon/privatename",
    `${runId}\nprivatename`,
    `${runId}x`
  ])("logs nothing of the malformed id %j", async (jobId) => {
    await poll(jobId);
    const line = record();
    expect(line).toMatchObject({ status: 404, code: "character_not_found" });
    for (const field of newFields) expect(line).not.toHaveProperty(field);
    expect(mocks.lines[0]).not.toContain(runId);
    expect(mocks.getRun).not.toHaveBeenCalled();
  });

  it("logs nothing of a well-formed id that matched no run", async () => {
    mocks.getRun.mockResolvedValue(null);
    await poll(runId);
    const line = record();
    expect(line).toMatchObject({ status: 404, code: "character_not_found" });
    for (const field of newFields) expect(line).not.toHaveProperty(field);
    expect(mocks.lines[0]).not.toContain(runId);
  });

  it("logs no run for a refused, failed or unreadable poll", async () => {
    mocks.authorizePublicRead.mockResolvedValueOnce({
      allowed: false,
      limiter: "public_read",
      retryAfterSeconds: 7
    });
    mocks.getRun.mockRejectedValueOnce(new Error("boom"));
    mocks.getRun.mockResolvedValueOnce(storedRun("privatename"));
    for (const status of [429, 500, 500]) {
      mocks.lines.length = 0;
      await poll(runId);
      const line = record();
      expect(line).toMatchObject({ status });
      for (const field of newFields) expect(line).not.toHaveProperty(field);
      expect(mocks.lines[0]).not.toContain(runId);
    }
  });
});

it("leaves the other endpoint that starts a search with its own fields", async () => {
  mocks.addConnectedCharacter.mockResolvedValue(job(true));
  await CONNECT(post({ characterUrl }), {
    params: Promise.resolve({
      region: "eu",
      realm: "silvermoon",
      name: "privatename"
    })
  });
  const line = record();
  expect(line).toMatchObject({
    endpoint: "dossier_connection",
    status: 202,
    runJoined: true
  });
  for (const field of newFields) expect(line).not.toHaveProperty(field);
});
