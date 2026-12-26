import {
  searchDossierTier,
  type MeasurementScope
} from "@slashwho/application";
import { beforeEach, describe, expect, it, vi } from "vitest";

const searchCalls: { key: unknown; raidId: unknown; overrides?: unknown }[] =
  [];
const charges: unknown[] = [];
const charge = {
  callerBucketHash: "tier-search:hash",
  limit: 6,
  expiresAt: new Date("2026-09-23T13:00:00.000Z")
};
let signedInAccount: string | null = null;
let passwordChangeRequired = false;
const ryun = { region: "eu", realm: "silvermoon", name: "ryun" } as const;
const alt = { region: "eu", realm: "silvermoon", name: "alt" } as const;
/** One character's outcome, as the service reports it. */
const searched = (...outcomes: readonly unknown[]) => ({
  kind: "searched",
  characters: outcomes.map((outcome, index) => ({
    key: index === 0 ? ryun : alt,
    displayName: index === 0 ? "Ryun" : "Alt",
    outcome
  }))
});
let result: unknown = searched({ kind: "queued" });
/** Answers in place of `result` when set, with the request's own scope. */
let search: ((scope: MeasurementScope) => Promise<unknown>) | null = null;
let authorization: unknown = { allowed: true, charge };

const dossiers = {
  async searchTier(
    key: unknown,
    raidId: unknown,
    scope?: unknown,
    overrides?: unknown,
    slot?: unknown
  ) {
    searchCalls.push({ key, raidId, overrides });
    charges.push(slot);
    return search ? search(scope as MeasurementScope) : result;
  }
};
const searches = {
  async authorizeTierSearch() {
    return authorization;
  }
};

vi.mock("../../../../../../../../../server/container", () => ({
  getContainer: async () => ({
    dossiers,
    searches,
    accountAuth: {
      authenticate: async () => ({
        principal: signedInAccount
          ? {
              kind: "account",
              accountId: signedInAccount,
              passwordChangeRequired
            }
          : null
      })
    },
    accountCredentials: {
      resolve: async (accountId: string, provider: string) =>
        provider === "warcraftlogs"
          ? {
              values: {
                clientId: `${accountId}-id`,
                clientSecret: `${accountId}-key`
              },
              version: 2
            }
          : null
    }
  })
}));

vi.mock("../../../../../../../../../server/config", () => ({
  loadWebConfig: () => ({
    dossier: {
      raiderIoBaseUrl: "https://raider.io",
      raiderIoTimeoutMs: 10_000
    }
  })
}));

import {
  createWebLogger,
  webLogger
} from "../../../../../../../../../server/logger";
import { POST } from "./route";

function context(
  overrides: Partial<
    Record<"region" | "realm" | "name" | "raidId", string>
  > = {}
) {
  return {
    params: Promise.resolve({
      region: "eu",
      realm: "silvermoon",
      name: "ryun",
      raidId: "1179",
      ...overrides
    })
  };
}

function request(headers: Record<string, string> = {}): Request {
  return new Request(
    "https://slashwho.example/api/dossiers/eu/silvermoon/ryun/tiers/1179/search",
    { method: "POST", headers: { "x-real-ip": "203.0.113.8", ...headers } }
  );
}

const visitorKey = {
  "x-wcl-client-id": "visitor-id",
  "x-wcl-client-secret": "visitor-secret"
};

describe("dossier tier search route", () => {
  beforeEach(() => {
    searchCalls.length = 0;
    result = searched({ kind: "queued" });
    search = null;
    charges.length = 0;
    authorization = { allowed: true, charge };
    signedInAccount = null;
    passwordChangeRequired = false;
  });

  it("queues a search of the one tier it names, and says so per character", async () => {
    result = searched({ kind: "queued" }, { kind: "queued" });

    const response = await POST(request(), context());

    expect(response.status).toBe(202);
    expect(response.headers.get("cache-control")).toBe("no-store");
    await expect(response.json()).resolves.toEqual({
      state: "queued",
      searchableAgainAt: null,
      characters: [
        {
          key: ryun,
          displayName: "Ryun",
          outcome: "queued",
          searchableAgainAt: null
        },
        {
          key: alt,
          displayName: "Alt",
          outcome: "queued",
          searchableAgainAt: null
        }
      ]
    });
    expect(searchCalls).toEqual([{ key: ryun, raidId: "1179", overrides: {} }]);
  });

  it("accepts a press that queued one character while another cooled down", async () => {
    // Break caught (#449): a cooling-down or busy character decided the whole
    // answer, so a press that queued the others read as refused.
    result = searched(
      {
        kind: "recent",
        status: "complete",
        searchedAt: new Date("2026-09-23T06:00:00.000Z"),
        searchableAgainAt: new Date("2026-09-24T06:00:00.000Z")
      },
      { kind: "queued" }
    );

    const response = await POST(request(), context());

    expect(response.status).toBe(202);
    await expect(response.json()).resolves.toMatchObject({
      state: "queued",
      characters: [
        { outcome: "searched", searchableAgainAt: "2026-09-24T06:00:00.000Z" },
        { outcome: "queued" }
      ]
    });
  });

  it("refuses a caller over its hourly allowance before reserving anything", async () => {
    authorization = {
      allowed: false,
      limiter: "tier_search",
      retryAfterSeconds: 120
    };

    const response = await POST(request(), context());

    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("120");
    expect(searchCalls).toEqual([]);
  });

  it("refuses a press that lost its last slot to another, with the retry time", async () => {
    // Break caught (#852): the slot is taken after the first check, so the
    // press itself can find none left.
    result = { kind: "rate_limited", retryAfterSeconds: 1_200 };

    const response = await POST(request(), context());

    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("1200");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(charges).toEqual([charge]);
  });

  it("records why each press was refused, through the real logger (#859)", async () => {
    // Break caught: busy and no_evidence are both 409, and none of these
    // answers carries a public error code, so the record gave no cause.
    const lines: string[] = [];
    const written = createWebLogger({ write: (line) => lines.push(line) });
    const info = vi
      .spyOn(webLogger, "info")
      .mockImplementation((record: unknown) => written.info(record));
    const press = async () => {
      lines.length = 0;
      await POST(request(), context());
      expect(lines).toHaveLength(1);
      const record = JSON.parse(lines[0]!) as Record<string, unknown>;
      expect(record).not.toHaveProperty("droppedFields");
      expect(lines[0]).not.toMatch(/ryun|silvermoon|tier-search:|203\.0/i);
      return record;
    };
    try {
      const busy = {
        kind: "busy",
        searchingThisTier: false,
        status: "running"
      };
      for (const [outcomes, status, tierSearchState] of [
        [[busy], 409, "busy"],
        [[{ kind: "no_evidence" }], 409, "no_evidence"],
        [[{ kind: "failed" }, { kind: "no_evidence" }], 503, "failed"]
      ] as const) {
        result = searched(...outcomes);
        expect(await press()).toMatchObject({ status, tierSearchState });
      }

      result = searched({ kind: "queued" });
      expect(await press()).toMatchObject({
        status: 202,
        tierSearchState: "queued"
      });

      result = { kind: "rate_limited", retryAfterSeconds: 1_200 };
      expect(await press()).toMatchObject({
        status: 429,
        code: "rate_limited",
        limiter: "tier_search",
        retryAfterMs: 1_200_000
      });

      authorization = {
        allowed: false,
        limiter: "public_read",
        retryAfterSeconds: 3
      };
      expect(await press()).toMatchObject({
        status: 429,
        limiter: "public_read",
        retryAfterMs: 3_000
      });
    } finally {
      info.mockRestore();
    }
  });

  it("records how many characters met each outcome, through the real logger (#854)", async () => {
    // Break caught: the record carried a status and a character count only,
    // so nothing durable said what a press's characters met.
    const lines: string[] = [];
    const written = createWebLogger({ write: (line) => lines.push(line) });
    const info = vi
      .spyOn(webLogger, "info")
      .mockImplementation((record: unknown) => written.info(record));
    const press = async () => {
      lines.length = 0;
      await POST(request(), context());
      expect(lines).toHaveLength(1);
      const record = JSON.parse(lines[0]!) as Record<string, unknown>;
      expect(record).not.toHaveProperty("droppedFields");
      expect(lines[0]).not.toMatch(/ryun|silvermoon|203\.0/i);
      return record;
    };
    const reservations: Record<string, unknown> = {
      ryun: { kind: "reserved", run: { id: "run-1", origin: "tier_search" } },
      alt: { kind: "no_evidence" }
    };
    search = (scope) =>
      searchDossierTier({
        root: ryun,
        subjects: [ryun, alt].map((key) => ({ key, displayName: key.name })),
        raidId: "1179",
        at: new Date("2026-09-23T12:00:00.000Z"),
        repositories: {
          evidence: {
            reserveTierSearch: async ({ key }: { key: { name: string } }) =>
              reservations[key.name],
            markEnqueued: async () => undefined
          } as never
        },
        queue: {
          enqueueCharacterEvidence: async () => "job-1",
          promoteCharacterEvidence: async () => undefined
        },
        scope
      });
    try {
      expect(await press()).toMatchObject({
        status: 202,
        count: 2,
        tierSearchState: "queued",
        tierSearchQueued: 1,
        tierSearchAlreadyQueued: 0,
        tierSearchRunning: 0,
        tierSearchRecent: 0,
        tierSearchBusy: 0,
        tierSearchNoEvidence: 1,
        tierSearchOverLimit: 0,
        tierSearchFailed: 0,
        tierSearchSettled: 0
      });

      authorization = {
        allowed: false,
        limiter: "tier_search",
        retryAfterSeconds: 120
      };
      const refused = await press();
      expect(refused).toMatchObject({ status: 429, limiter: "tier_search" });
      expect(
        Object.keys(refused).filter((field) => field.startsWith("tierSearch"))
      ).toEqual([]);
    } finally {
      info.mockRestore();
    }
  });

  it("says when a recently searched tier may be searched again", async () => {
    result = searched({
      kind: "recent",
      status: "complete",
      searchedAt: new Date("2026-09-23T06:00:00.000Z"),
      searchableAgainAt: new Date("2026-09-24T06:00:00.000Z")
    });

    const response = await POST(request(), context());

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      state: "searched",
      searchableAgainAt: "2026-09-24T06:00:00.000Z"
    });
  });

  it("answers a settled tier with when it was really searched", async () => {
    result = searched({
      kind: "settled",
      searchedAt: new Date("2026-09-20T06:00:00.000Z"),
      searchableAgainAt: new Date("2026-09-27T06:00:00.000Z")
    });

    const response = await POST(request(), context());

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    await expect(response.json()).resolves.toMatchObject({
      state: "searched",
      searchableAgainAt: "2026-09-27T06:00:00.000Z",
      characters: [
        { outcome: "settled", searchedAt: "2026-09-20T06:00:00.000Z" }
      ]
    });
  });

  it("reports this tier's search in flight, and anything else as busy", async () => {
    result = searched({
      kind: "busy",
      searchingThisTier: true,
      status: "running"
    });
    const running = await POST(request(), context());
    expect(running.status).toBe(200);
    await expect(running.json()).resolves.toMatchObject({ state: "running" });

    result = searched({
      kind: "busy",
      searchingThisTier: false,
      status: "running"
    });
    const busy = await POST(request(), context());
    expect(busy.status).toBe(409);
    await expect(busy.json()).resolves.toMatchObject({ state: "busy" });
  });

  it("asks for a collection first when there is nothing to add to", async () => {
    result = searched({ kind: "no_evidence" });

    const response = await POST(request(), context());

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({
      state: "no_evidence"
    });
  });

  it("reports a press that could queue nothing as failed, with each outcome", async () => {
    result = searched({ kind: "failed" }, { kind: "no_evidence" });

    const response = await POST(request(), context());

    expect(response.status).toBe(503);
    expect(response.headers.get("cache-control")).toBe("no-store");
    await expect(response.json()).resolves.toMatchObject({
      state: "failed",
      characters: [{ outcome: "failed" }, { outcome: "no_evidence" }]
    });
  });

  it("rejects a tier it does not know, and a malformed one unread", async () => {
    result = { kind: "unknown_tier" };
    const unknown = await POST(request(), context());
    expect(unknown.status).toBe(404);

    searchCalls.length = 0;
    const malformed = await POST(
      request(),
      context({ raidId: "..%2F..%2Fadmin" })
    );
    expect(malformed.status).toBe(404);
    expect(searchCalls).toEqual([]);
  });

  it("rejects a non-canonical character URL", async () => {
    const response = await POST(request(), context({ name: "Ryun" }));

    expect(response.status).toBe(400);
    expect(searchCalls).toEqual([]);
  });

  // Break caught (#855): the route resolved keys only for a signed-in
  // account, so a signed-out visitor's search spent the service's allowance.
  it("passes a signed-out visitor's Warcraft Logs key to the search", async () => {
    await POST(request(visitorKey), context());

    expect(searchCalls).toHaveLength(1);
    const overrides = searchCalls[0]!.overrides as Record<string, unknown>;
    expect(overrides.wclCredentials).toEqual({
      clientId: "visitor-id",
      clientSecret: "visitor-secret"
    });
    expect(overrides.wclCredentialRef).toBeUndefined();
  });

  it("passes no Warcraft Logs key when a visitor sends an incomplete pair", async () => {
    for (const headers of [
      {},
      { "x-wcl-client-secret": "visitor-secret" },
      { "x-wcl-client-id": "  ", "x-wcl-client-secret": "visitor-secret" }
    ]) {
      await POST(request(headers), context());
    }

    expect(
      searchCalls.map(
        (call) => (call.overrides as Record<string, unknown>).wclCredentials
      )
    ).toEqual([undefined, undefined, undefined]);
  });

  it("searches with a signed-in account's saved key, not the browser's", async () => {
    signedInAccount = "alice";

    await POST(request(visitorKey), context());

    expect(searchCalls[0]!.overrides).toMatchObject({
      wclCredentialRef: { accountId: "alice", credentialVersion: 2 },
      wclCredentials: { clientId: "alice-id", clientSecret: "alice-key" }
    });
  });

  it("searches for a restricted account with no key at all", async () => {
    signedInAccount = "alice";
    passwordChangeRequired = true;

    await POST(request(visitorKey), context());

    expect(searchCalls[0]!.overrides).toEqual({});
  });
});
