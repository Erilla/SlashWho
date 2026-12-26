import {
  applicationConfigSchema,
  attributeThrottlesTo,
  createSearchService
} from "@slashwho/application";
import type { Repositories } from "@slashwho/database";
import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { createAccountCredentials } from "../../server/account-credentials";
import { createCollectionMonitorService } from "../../server/collection-monitor";
import {
  accountAuthFixture,
  accountEmail,
  operatorCredential,
  operatorMutation,
  operatorOrigin
} from "../../server/operator-auth-test-fixture";

const mocks = vi.hoisted(() => {
  const lines: string[] = [];
  const container: Record<string, unknown> = {};
  return { lines, container };
});

// The real web logger, allowlist included, writing where the test can read.
vi.mock("../../server/logger", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../server/logger")>();
  return {
    ...actual,
    webLogger: actual.createWebLogger({
      write: (line: string) => mocks.lines.push(line)
    })
  };
});
vi.mock("../../server/container", () => ({
  getContainer: async () => mocks.container
}));
vi.mock("../../server/config", () => ({
  loadWebConfig: () => ({ operatorAuth: { origin: operatorOrigin } })
}));

import { proxy } from "../../proxy";
import { webLogger } from "../../server/logger";
import { DELETE, GET as CREDENTIALS, PUT } from "./account/credentials/route";
import { GET as JOB } from "./dossiers/jobs/[jobId]/route";
import { GET as MONITOR } from "./operations/collection-monitor/route";
import { POST as SIGN_IN } from "./operations/session/route";

const runId = "5af14e37-7df7-43db-91d5-21e797d1d14a";
const key = { region: "eu", realm: "silvermoon", name: "privatename" } as const;
const now = new Date("2026-12-24T12:00:00.000Z");

/** Each repository call made, by the label the scope would give it. */
let calls: string[];
let fixture: Awaited<ReturnType<typeof accountAuthFixture>>;
let cookie: string;

function called<T>(name: string, result: T) {
  return vi.fn(async () => {
    calls.push(name);
    return result;
  });
}

/** The single `http_request` record written, which must identify nobody. */
function record(): Record<string, unknown> {
  expect(mocks.lines).toHaveLength(1);
  const line = mocks.lines[0]!;
  expect(line).not.toMatch(/privatename|silvermoon|203\.0\.113|@example|v1\./i);
  const parsed = JSON.parse(line) as Record<string, unknown>;
  expect(parsed).not.toHaveProperty("droppedFields");
  return parsed;
}

function searchService(repositories: Record<string, unknown>) {
  return createSearchService({
    repositories: repositories as unknown as Repositories,
    queue: { enqueue: called("queue.enqueue", "queue-job") },
    raiderio: { getCharacter: vi.fn() },
    config: applicationConfigSchema.parse({
      BOT_API_KEY: "b".repeat(32),
      RATE_LIMIT_HASH_SECRET: "r".repeat(32)
    }),
    now: () => now,
    logger: webLogger
  });
}

beforeEach(async () => {
  calls = [];
  fixture = await accountAuthFixture();
  fixture.setAccount({ role: "admin" });
  cookie = await fixture.cookie();
  for (const [name, method] of Object.entries(fixture.repository)) {
    const original = method.getMockImplementation() as (
      ...args: unknown[]
    ) => unknown;
    (method as ReturnType<typeof vi.fn>).mockImplementation(
      (...args: unknown[]) => {
        calls.push(`accountAuth.${name}`);
        return original(...args);
      }
    );
  }
  for (const field of Object.keys(mocks.container))
    delete mocks.container[field];
  mocks.container.accountAuth = fixture.auth;
  mocks.container.accountOrigin = operatorOrigin;
  mocks.lines.length = 0;
});

describe("http_request counts every database call its route makes (#862)", () => {
  it("dossier_research_status counts the run and suppression reads", async () => {
    mocks.container.searches = searchService({
      rateLimits: {
        reserveRead: called("rateLimits.reserveRead", {
          allowed: true,
          retryAt: null
        })
      },
      runs: {
        find: called("runs.find", {
          id: runId,
          rootKey: key,
          status: "running",
          attempt: 1,
          createdAt: now,
          startedAt: now,
          completedAt: null,
          errorCode: null
        })
      },
      suppressions: { isActive: called("suppressions.isActive", false) }
    });

    const response = await JOB(
      new Request(`${operatorOrigin}/api/dossiers/jobs/${runId}`, {
        headers: { "x-real-ip": "203.0.113.8" }
      }),
      { params: Promise.resolve({ jobId: runId }) }
    );

    expect(response.status).toBe(200);
    expect(calls).toEqual([
      "rateLimits.reserveRead",
      "runs.find",
      "suppressions.isActive"
    ]);
    expect(record()).toMatchObject({
      endpoint: "dossier_research_status",
      dbCalls: 3,
      dbMs: expect.any(Number)
    });
  });

  it("collection_monitor counts both list queries", async () => {
    mocks.container.collectionMonitor = createCollectionMonitorService({
      evidence: { listForMonitor: called("evidence.listForMonitor", []) },
      runs: { listRecent: called("runs.listRecent", []) }
    });

    const response = await MONITOR(
      new Request(`${operatorOrigin}/api/operations/collection-monitor`, {
        headers: { cookie }
      })
    );

    expect(response.status).toBe(200);
    expect(calls).toEqual([
      "accountAuth.useSession",
      "evidence.listForMonitor",
      "runs.listRecent"
    ]);
    expect(record()).toMatchObject({
      endpoint: "collection_monitor",
      dbCalls: 3,
      dbMs: expect.any(Number)
    });
  });

  it("admin_page_session counts the session lookup", async () => {
    const response = await proxy(
      new NextRequest(`${operatorOrigin}/operations/collection-monitor`, {
        headers: { cookie }
      })
    );

    expect(response.headers.get("x-middleware-next")).toBe("1");
    expect(calls).toEqual(["accountAuth.useSession"]);
    expect(record()).toMatchObject({
      endpoint: "admin_page_session",
      dbCalls: 1,
      dbMs: expect.any(Number),
      dbMaxCallName: "accountAuth.useSession"
    });
  });

  it.each([
    [
      "accepted, replacing a session",
      operatorCredential,
      204,
      [
        "admitLoginAttempt",
        "findCredential",
        "useSession",
        "revokeSession",
        "appendEvent",
        "issueSession",
        "appendEvent"
      ]
    ],
    [
      "refused",
      "wrong-password",
      401,
      ["admitLoginAttempt", "findCredential", "appendEvent"]
    ],
    ["malformed", "x", 401, ["appendEvent"]]
  ])(
    "operator_session_login counts every query of a sign-in %s",
    async (_, password, status, expected) => {
      const response = await SIGN_IN(
        operatorMutation({ email: accountEmail, password }, { cookie })
      );

      expect(response.status).toBe(status);
      expect(calls).toEqual(expected.map((name) => `accountAuth.${name}`));
      expect(record()).toMatchObject({
        endpoint: "operator_session_login",
        dbCalls: expected.length,
        dbMs: expect.any(Number)
      });
    }
  );

  it.each([
    ["account_credentials_get", "GET", ["list"]],
    ["account_credentials_put", "PUT", ["list", "replace"]],
    ["account_credentials_delete", "DELETE", ["remove"]]
  ] as const)(
    "%s counts its credential queries",
    async (endpoint, method, expected) => {
      mocks.container.accountCredentials = createAccountCredentials(
        {
          list: called("accountCredentials.list", []),
          get: called("accountCredentials.get", null),
          replace: called("accountCredentials.replace", "saved" as const),
          remove: called("accountCredentials.remove", true)
        },
        Buffer.alloc(32, 1)
      );
      const secret = "PRIVATE_ACCESS_KEY";
      const request = operatorMutation(
        {
          provider: "raiderio",
          values: { accessKey: secret },
          replace: false,
          expectedVersion: method === "DELETE" ? 1 : 0,
          expectedAccountEmail: accountEmail
        },
        { cookie },
        method
      );
      const handler = { GET: CREDENTIALS, PUT, DELETE }[method];

      const response = await handler(request);

      expect(response.status).toBe(200);
      expect(calls).toEqual([
        "accountAuth.useSession",
        ...expected.map((name) => `accountCredentials.${name}`)
      ]);
      expect(record()).toMatchObject({
        endpoint,
        dbCalls: 1 + expected.length,
        dbMs: expect.any(Number)
      });
      expect(mocks.lines[0]).not.toContain(secret);
    }
  );
});

it("fingerprint_sweep_scheduled carries exactly its closed fields (#862)", async () => {
  // Break caught: a field naming the character, the run or the request would
  // let a record of background work be joined to a visitor's lookup.
  const service = searchService({
    groupReads: { read: called("groupReads.read", null) }
  });

  await attributeThrottlesTo({ correlationId: "corr-862" }, () =>
    service.scheduleConnectedCharacterSweep!(key)
  );

  const line = record();
  // `level` and `time` are what the logger puts on every record.
  expect(Object.keys(line).sort()).toEqual([
    "dbCalls",
    "dbMs",
    "due",
    "enqueued",
    "event",
    "level",
    "time"
  ]);
  expect(line).toMatchObject({
    level: 30,
    event: "fingerprint_sweep_scheduled",
    due: false,
    enqueued: false,
    dbCalls: 1
  });
  expect(mocks.lines[0]).not.toContain("corr-862");
});

it("connected_character_sweep_queued names its run and character, and nothing else (#881)", async () => {
  // Break caught: a correlation id would say which request found the sweep due.
  // No run and no sweep of its own, so its sweep is due.
  const dueGroup = {
    graph: { idOf: () => undefined },
    runs: [],
    sweepStates: []
  };
  const service = searchService({
    groupReads: { read: called("groupReads.read", dueGroup) },
    searchReservations: {
      reserve: called("searchReservations.reserve", {
        kind: "reserved",
        run: { id: "run-881", rootKey: key }
      }),
      markEnqueued: called("searchReservations.markEnqueued", undefined)
    }
  });

  await attributeThrottlesTo({ correlationId: "corr-881" }, () =>
    service.scheduleConnectedCharacterSweep!(key)
  );

  const [line] = mocks.lines
    .map((text) => JSON.parse(text) as Record<string, unknown>)
    .filter((entry) => entry.event === "connected_character_sweep_queued");
  expect(line).toEqual({
    level: 30,
    time: expect.any(Number),
    event: "connected_character_sweep_queued",
    runId: "run-881",
    ...key,
    reused: false
  });
});
