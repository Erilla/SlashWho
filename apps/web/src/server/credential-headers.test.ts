import {
  attributeThrottlesTo,
  bindThrottleScope,
  createMeasurementScope
} from "@slashwho/application";
import { describe, expect, it, vi } from "vitest";

import {
  readCredentialOverrides,
  resolveCredentialOverrides
} from "./credential-headers";
import { loadWebConfig } from "./config";
import { webLogger } from "./logger";

const config = loadWebConfig({
  DATABASE_URL: "postgresql://slashwho:secret@db.internal/slashwho",
  BOT_API_KEY: "b".repeat(32),
  RATE_LIMIT_HASH_SECRET: "r".repeat(32),
  OPERATOR_ORIGIN: "https://operators.example.test",
  OPERATOR_SESSION_HASH_SECRET: "s".repeat(32),
  BLIZZARD_CLIENT_ID: "blizzard-client-id",
  BLIZZARD_CLIENT_SECRET: "blizzard-client-secret",
  EVIDENCE_JOB_CREDENTIAL_ENCRYPTION_KEY: "a".repeat(64)
});

describe("resolveCredentialOverrides", () => {
  it("uses shared gateways for a restricted account and ignores its browser keys", async () => {
    const request = new Request("https://example.test/api/dossiers", {
      headers: {
        "x-wcl-client-id": "stale",
        "x-wcl-client-secret": "stale-key"
      }
    });
    const credentials = {
      resolve: vi.fn().mockResolvedValue({
        values: { clientId: "saved", clientSecret: "saved-key" },
        version: 2
      })
    };
    const overrides = await resolveCredentialOverrides(
      request,
      { kind: "account", accountId: "alice", passwordChangeRequired: true },
      credentials,
      config
    );
    expect(overrides).toEqual({});
    expect(credentials.resolve).not.toHaveBeenCalled();
  });
  it("uses the active account's saved keys and ignores stale browser headers", async () => {
    const request = new Request("https://example.test/api/dossiers", {
      headers: {
        "x-wcl-client-id": "stale",
        "x-wcl-client-secret": "other-account"
      }
    });
    const credentials = {
      resolve: vi.fn(async (accountId: string) => ({
        values: { clientId: accountId, clientSecret: `${accountId}-key` },
        version: 3
      }))
    };
    const alice = await resolveCredentialOverrides(
      request,
      { kind: "account", accountId: "alice" },
      credentials,
      config
    );
    const bob = await resolveCredentialOverrides(
      request,
      { kind: "account", accountId: "bob" },
      credentials,
      config
    );
    expect(alice.wclCredentials?.clientSecret).toBe("alice-key");
    expect(bob.wclCredentials?.clientSecret).toBe("bob-key");
    expect(alice.wclCredentialRef).toEqual({
      accountId: "alice",
      credentialVersion: 3
    });
  });
  it("forwards the request's scope to every credential lookup", async () => {
    // Break caught: dropping the scope here puts the lookups back in
    // durationMs only, however the service below measures them.
    const credentials = { resolve: vi.fn().mockResolvedValue(null) };
    const scope = createMeasurementScope();
    await resolveCredentialOverrides(
      new Request("https://example.test/api/dossiers"),
      { kind: "account", accountId: "alice" },
      credentials,
      config,
      scope
    );
    expect(credentials.resolve).toHaveBeenCalledTimes(3);
    for (const call of credentials.resolve.mock.calls) {
      expect(call[2]).toBe(scope);
    }
  });
});

describe("a visitor's Blizzard token (#857)", () => {
  /** One web request: its own overrides, read and measured on its own scope. */
  async function visit(
    secret: string,
    source: "headers" | "account" = "headers"
  ) {
    const scope = createMeasurementScope();
    const values = { clientId: "reuse-id", clientSecret: secret };
    const request = new Request("https://example.test/api/dossiers", {
      headers:
        source === "headers"
          ? {
              "x-blizzard-client-id": values.clientId,
              "x-blizzard-client-secret": values.clientSecret
            }
          : {}
    });
    let failed = false;
    await attributeThrottlesTo({ correlationId: "c-1" }, async () => {
      bindThrottleScope(scope);
      const overrides = await resolveCredentialOverrides(
        request,
        source === "account" ? { kind: "account", accountId: "alice" } : null,
        {
          resolve: async (_account, provider) =>
            provider === "blizzard" ? { values, version: 1 } : null
        },
        config,
        scope
      );
      await overrides
        .blizzard!.getCompletedAchievements({
          region: "eu",
          realm: "silvermoon",
          name: "sentinel"
        })
        .catch(() => {
          failed = true;
        });
    });
    const { visitorTokenExchanges, visitorTokenReuses } = scope.totals();
    return { failed, visitorTokenExchanges, visitorTokenReuses };
  }

  it("is reused by the visitor's next request, and never for another secret", async () => {
    const records: unknown[] = [];
    const keep = (record: unknown) => void records.push(record);
    vi.spyOn(webLogger, "info").mockImplementation(keep);
    vi.spyOn(webLogger, "warn").mockImplementation(keep);
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      if (!String(input).endsWith("/token")) {
        return Response.json({ achievements: [] });
      }
      const basic = new Headers(init?.headers).get("authorization")!.slice(6);
      return Buffer.from(basic, "base64").toString() === "reuse-id:good-secret"
        ? Response.json({ access_token: "reuse-token", expires_in: 86_400 })
        : new Response("", { status: 401 });
    });
    try {
      await expect(visit("good-secret")).resolves.toEqual({
        failed: false,
        visitorTokenExchanges: 1,
        visitorTokenReuses: undefined
      });
      const reused = {
        failed: false,
        visitorTokenExchanges: undefined,
        visitorTokenReuses: 1
      };
      await expect(visit("good-secret")).resolves.toEqual(reused);
      // A key saved to an account takes the same path.
      await expect(visit("good-secret", "account")).resolves.toEqual(reused);
      for (let attempt = 0; attempt < 2; attempt += 1) {
        await expect(visit("bad-secret")).resolves.toEqual({
          failed: true,
          visitorTokenExchanges: 1,
          visitorTokenReuses: undefined
        });
      }
      expect(records).toHaveLength(2);
      expect(JSON.stringify(records)).not.toMatch(
        /reuse-(id|token)|(good|bad)-secret|[A-Za-z0-9+/]{43}=/
      );
    } finally {
      vi.restoreAllMocks();
    }
  });
});

describe("readCredentialOverrides", () => {
  it("returns no overrides when no credential headers are present", () => {
    // Break caught: a route could construct gateways even when a visitor
    // supplied no credentials, spending unnecessary work per request.
    const overrides = readCredentialOverrides(new Headers(), config);
    expect(overrides.blizzard).toBeUndefined();
    expect(overrides.raiderio).toBeUndefined();
    expect(overrides.wclCredentials).toBeUndefined();
  });

  it("builds a Blizzard gateway when both header values are present", () => {
    // Break caught: a visitor-supplied Blizzard client id/secret pair could
    // be silently ignored instead of overriding the shared gateway.
    const headers = new Headers({
      "x-blizzard-client-id": "user-id",
      "x-blizzard-client-secret": "user-secret"
    });
    const overrides = readCredentialOverrides(headers, config);
    expect(overrides.blizzard).toBeDefined();
  });

  it("ignores a Blizzard header pair with only one value present", () => {
    // Break caught: a partial credential pair could be treated as complete
    // and used to build a gateway with an undefined secret.
    const headers = new Headers({ "x-blizzard-client-id": "user-id" });
    const overrides = readCredentialOverrides(headers, config);
    expect(overrides.blizzard).toBeUndefined();
  });

  it("passes the Raider.IO access key through unchanged", () => {
    // Break caught: a visitor-supplied Raider.IO access key could be dropped
    // instead of being attached to outgoing requests.
    const headers = new Headers({ "x-raiderio-access-key": "user-key" });
    const overrides = readCredentialOverrides(headers, config);
    expect(overrides.raiderio).toBeDefined();
  });

  it("reports an upstream throttle from a visitor's own gateway without naming the credential", async () => {
    // Break caught: a per-request client built from a visitor's own key could
    // be constructed without the throttle callback the shared clients carry,
    // making throttling of a visitor's key invisible. The record must also
    // never carry the key that provoked it.
    const records: Array<Record<string, unknown>> = [];
    const infoSpy = vi
      .spyOn(webLogger, "info")
      .mockImplementation((record: unknown) => {
        records.push(record as Record<string, unknown>);
      });
    try {
      // The client captures globalThis.fetch at construction, so the stub has
      // to be in place before the override is built.
      vi.spyOn(globalThis, "fetch").mockResolvedValue(
        new Response("", { status: 429, headers: { "Retry-After": "3" } })
      );
      const headers = new Headers({ "x-raiderio-access-key": "user-key" });
      const overrides = readCredentialOverrides(headers, config);

      // Reporting the throttle must not change the limitation returned to the
      // caller.
      await expect(
        overrides.raiderio!.getMythicBossRankings({
          raidSlug: "nerubar-palace",
          bossSlug: "queen-ansurek"
        })
      ).resolves.toEqual({
        kind: "limitation",
        code: "rate_limited",
        retryAfterMs: 3000
      });

      expect(records).toContainEqual(
        expect.objectContaining({
          event: "upstream_throttle",
          provider: "raiderio",
          retryAfterMs: 3000
        })
      );
      expect(JSON.stringify(records)).not.toContain("user-key");
    } finally {
      infoSpy.mockRestore();
      vi.restoreAllMocks();
    }
  });

  it("logs a visitor's refused key as theirs, at info and without the key (#895)", async () => {
    // Break caught: a visitor's expired key would read as ours being refused.
    const records: unknown[] = [];
    const info = vi
      .spyOn(webLogger, "info")
      .mockImplementation((record: unknown) => void records.push(record));
    const warn = vi.spyOn(webLogger, "warn");
    vi.spyOn(globalThis, "fetch").mockImplementation(
      async () => new Response("", { status: 401 })
    );
    try {
      const overrides = readCredentialOverrides(
        new Headers({
          "x-raiderio-access-key": "user-key",
          "x-blizzard-client-id": "user-id",
          "x-blizzard-client-secret": "user-secret"
        }),
        config
      );
      await overrides.raiderio!.getMythicBossRankings({
        raidSlug: "nerubar-palace",
        bossSlug: "queen-ansurek"
      });
      await overrides
        .blizzard!.getCompletedAchievements({
          region: "eu",
          realm: "silvermoon",
          name: "sentinel"
        })
        .catch(() => undefined);
      expect(records).toEqual(
        ["raiderio", "blizzard"].map((provider) =>
          expect.objectContaining({
            event: "upstream_failure",
            provider,
            keySource: "visitor",
            failureKind: "auth_rejected",
            status: 401
          })
        )
      );
      expect(warn).not.toHaveBeenCalled();
      expect(JSON.stringify(records)).not.toMatch(/user-(key|id|secret)/);
    } finally {
      info.mockRestore();
      vi.restoreAllMocks();
    }
  });

  it("prefers a visitor's Raider.IO key over the server's configured key", async () => {
    // Break caught: a visitor who supplies their own key could still spend the
    // server's rate-limit budget, defeating the point of visitor-supplied
    // credentials. The visitor key wins; the server key is only the fallback.
    const configWithServerKey = loadWebConfig({
      DATABASE_URL: "postgresql://slashwho:secret@db.internal/slashwho",
      BOT_API_KEY: "b".repeat(32),
      RATE_LIMIT_HASH_SECRET: "r".repeat(32),
      OPERATOR_ORIGIN: "https://operators.example.test",
      OPERATOR_SESSION_HASH_SECRET: "s".repeat(32),
      BLIZZARD_CLIENT_ID: "blizzard-client-id",
      BLIZZARD_CLIENT_SECRET: "blizzard-client-secret",
      EVIDENCE_JOB_CREDENTIAL_ENCRYPTION_KEY: "a".repeat(64),
      RAIDER_IO_ACCESS_KEY: "server-key"
    });
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ name: "Ryii" }), {
        status: 200,
        headers: { "content-type": "application/json" }
      })
    );
    try {
      // The client captures globalThis.fetch at construction, so the stub has
      // to be in place before the override is built.
      vi.spyOn(globalThis, "fetch").mockImplementation(fetchMock);
      const headers = new Headers({ "x-raiderio-access-key": "visitor-key" });
      const overrides = readCredentialOverrides(headers, configWithServerKey);

      await overrides.raiderio!.getMythicBossRankings({
        raidSlug: "nerubar-palace",
        bossSlug: "queen-ansurek"
      });

      const url = new URL((fetchMock.mock.calls[0]![0] as URL).toString());
      expect(url.pathname).toBe("/api/v1/raiding/boss-rankings");
      expect(url.searchParams.get("access_key")).toBe("visitor-key");
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("points a visitor's Blizzard gateway at the configured base URL", async () => {
    // Break caught (#654): a visitor-supplied Blizzard client built without
    // the configured base URL would reach live Blizzard from the e2e suite.
    const configWithBaseUrl = loadWebConfig({
      DATABASE_URL: "postgresql://slashwho:secret@db.internal/slashwho",
      BOT_API_KEY: "b".repeat(32),
      RATE_LIMIT_HASH_SECRET: "r".repeat(32),
      OPERATOR_ORIGIN: "https://operators.example.test",
      OPERATOR_SESSION_HASH_SECRET: "s".repeat(32),
      BLIZZARD_CLIENT_ID: "blizzard-client-id",
      BLIZZARD_CLIENT_SECRET: "blizzard-client-secret",
      EVIDENCE_JOB_CREDENTIAL_ENCRYPTION_KEY: "a".repeat(64),
      BLIZZARD_BASE_URL: "http://127.0.0.1:4321"
    });
    const fetchMock = vi
      .fn()
      .mockImplementation(async () =>
        Response.json({ access_token: "token", expires_in: 3600 })
      );
    try {
      vi.spyOn(globalThis, "fetch").mockImplementation(fetchMock);
      const overrides = readCredentialOverrides(
        new Headers({
          "x-blizzard-client-id": "visitor-id",
          "x-blizzard-client-secret": "visitor-secret"
        }),
        configWithBaseUrl
      );

      await overrides
        .blizzard!.getCompletedAchievements({
          region: "eu",
          realm: "silvermoon",
          name: "ryii"
        })
        .catch(() => undefined);

      expect(fetchMock).toHaveBeenCalled();
      for (const [target] of fetchMock.mock.calls) {
        expect(new URL(String(target)).origin).toBe("http://127.0.0.1:4321");
      }
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("returns WCL credentials as plain data, not a gateway", () => {
    // Break caught: WCL credentials could be built into a gateway here even
    // though only the worker (Task 7) has the decrypted values it needs.
    const headers = new Headers({
      "x-wcl-client-id": "user-id",
      "x-wcl-client-secret": "user-secret"
    });
    const overrides = readCredentialOverrides(headers, config);
    expect(overrides.wclCredentials).toEqual({
      clientId: "user-id",
      clientSecret: "user-secret"
    });
  });
});
