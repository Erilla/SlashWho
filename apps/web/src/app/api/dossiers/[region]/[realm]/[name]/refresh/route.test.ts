import { beforeEach, describe, expect, it, vi } from "vitest";

const refreshCalls: { key: unknown; scope: unknown; overrides: unknown }[] = [];
const rebuildCalls: unknown[] = [];
let signedInAccount: string | null = null;
let passwordChangeRequired = false;
let removed = false;

const dossiers = {
  async refreshCharacter(key: unknown, scope: unknown, overrides?: unknown) {
    refreshCalls.push({ key, scope, overrides });
    return {
      mode: "full" as const,
      lastCollectedAt: null,
      clearedTiers: 0,
      ...(removed ? { removed } : {})
    };
  },
  async rebuildCharacter(key: unknown) {
    rebuildCalls.push({ key });
    return { mode: "rebuild" as const, lastCollectedAt: null, clearedTiers: 9 };
  }
};

vi.mock("../../../../../../../server/container", () => ({
  getContainer: async () => ({
    dossiers,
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

vi.mock("../../../../../../../server/config", () => ({
  loadWebConfig: () => ({
    dossier: {
      raiderIoBaseUrl: "https://raider.io",
      raiderIoTimeoutMs: 10_000
    }
  })
}));

import { POST } from "./route";

const characterContext = {
  params: Promise.resolve({ region: "eu", realm: "silvermoon", name: "ryii" })
};

function request(body?: string, headers: Record<string, string> = {}): Request {
  return new Request(
    "https://slashwho.example/api/dossiers/eu/silvermoon/ryii/refresh",
    {
      method: "POST",
      headers: { "x-real-ip": "203.0.113.8", ...headers },
      ...(body === undefined ? {} : { body })
    }
  );
}

const visitorKey = {
  "x-wcl-client-id": "visitor-id",
  "x-wcl-client-secret": "visitor-secret"
};

describe("dossier refresh route", () => {
  beforeEach(() => {
    refreshCalls.length = 0;
    rebuildCalls.length = 0;
    signedInAccount = null;
    passwordChangeRequired = false;
    removed = false;
  });

  it("answers a removed character as one that is not there", async () => {
    removed = true;

    const response = await POST(request(), characterContext);

    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({
      error: { code: "character_not_found" }
    });
  });

  // Hard requirement. The endpoint is unauthenticated, which is tolerable at
  // one run per press and would not be if a press could re-collect a whole
  // history -- anyone could burn the Warcraft Logs allowance on demand.
  it("never produces a rebuild, whatever it is sent", async () => {
    for (const body of [
      undefined,
      JSON.stringify({ mode: "rebuild" }),
      JSON.stringify({ rebuild: true }),
      "rebuild"
    ]) {
      const response = await POST(request(body), characterContext);

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({ mode: "full" });
    }

    expect(rebuildCalls).toEqual([]);
    expect(refreshCalls).toHaveLength(4);
  });

  it("reports the collection it refreshed from", async () => {
    const response = await POST(request(), characterContext);

    await expect(response.json()).resolves.toEqual({
      mode: "full",
      lastCollectedAt: null
    });
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  // Break caught (#855): the route resolved keys only for a signed-in
  // account, so a signed-out visitor's refresh spent the service's allowance.
  it("passes a signed-out visitor's Warcraft Logs key to the refresh", async () => {
    await POST(request(undefined, visitorKey), characterContext);

    expect(refreshCalls).toHaveLength(1);
    const overrides = refreshCalls[0]!.overrides as Record<string, unknown>;
    expect(overrides.wclCredentials).toEqual({
      clientId: "visitor-id",
      clientSecret: "visitor-secret"
    });
    expect(overrides.wclCredentialRef).toBeUndefined();
  });

  it("passes no Warcraft Logs key when a visitor sends an incomplete pair", async () => {
    for (const headers of [
      {},
      { "x-wcl-client-id": "visitor-id" },
      { "x-wcl-client-id": "visitor-id", "x-wcl-client-secret": "   " }
    ]) {
      await POST(request(undefined, headers), characterContext);
    }

    expect(
      refreshCalls.map(
        (call) => (call.overrides as Record<string, unknown>).wclCredentials
      )
    ).toEqual([undefined, undefined, undefined]);
  });

  it("refreshes with a signed-in account's saved key, not the browser's", async () => {
    signedInAccount = "alice";

    await POST(request(undefined, visitorKey), characterContext);

    expect(refreshCalls[0]!.overrides).toMatchObject({
      wclCredentialRef: { accountId: "alice", credentialVersion: 2 },
      wclCredentials: { clientId: "alice-id", clientSecret: "alice-key" }
    });
  });

  it("refreshes a restricted account with no key at all", async () => {
    signedInAccount = "alice";
    passwordChangeRequired = true;

    await POST(request(undefined, visitorKey), characterContext);

    expect(refreshCalls[0]!.overrides).toEqual({});
  });
});
