import type { WarcraftLogsIdentityResult } from "@slashwho/warcraftlogs";
import { describe, expect, it, vi } from "vitest";

import { createCharacterIdResolver } from "./warcraft-logs-characters";

const identity: WarcraftLogsIdentityResult = {
  kind: "identity",
  key: { region: "eu", realm: "silvermoon", name: "ryun" },
  displayName: "Ryun",
  characterId: 40989140
};

function gatewayAnswering(result: WarcraftLogsIdentityResult) {
  return { resolveCharacterById: vi.fn(async () => result) };
}

describe("character ID resolution", () => {
  it("resolves an ID to the character's current name, realm and region", async () => {
    const gateway = gatewayAnswering(identity);
    const resolver = createCharacterIdResolver({
      credentials: { clientId: "server-id", clientSecret: "server-secret" },
      createGateway: () => gateway
    });

    await expect(resolver.resolve(40989140)).resolves.toEqual({
      kind: "character",
      outcome: "identity",
      character: {
        characterId: 40989140,
        region: "eu",
        realm: "silvermoon",
        name: "Ryun"
      }
    });
    expect(gateway.resolveCharacterById).toHaveBeenCalledWith(
      40989140,
      undefined
    );
  });

  it("builds the shared gateway once, from the server's credentials", async () => {
    // Break caught: a gateway per request would fetch an OAuth token per paste.
    const createGateway = vi.fn(() => gatewayAnswering(identity));
    const resolver = createCharacterIdResolver({
      credentials: {
        clientId: "server-id",
        clientSecret: "server-secret",
        baseUrl: "http://127.0.0.1:4321"
      },
      createGateway
    });

    await resolver.resolve(1);
    await resolver.resolve(2);

    expect(createGateway).toHaveBeenCalledTimes(1);
    expect(createGateway).toHaveBeenCalledWith(
      {
        clientId: "server-id",
        clientSecret: "server-secret",
        baseUrl: "http://127.0.0.1:4321"
      },
      "own"
    );
  });

  it("prefers the visitor's own credentials, against the configured origin", async () => {
    // Break caught: a visitor who supplied a key would still spend the
    // server's allowance, or be sent to production from a local fake.
    const createGateway = vi.fn(() => gatewayAnswering(identity));
    const resolver = createCharacterIdResolver({
      credentials: {
        clientId: "server-id",
        clientSecret: "server-secret",
        baseUrl: "http://127.0.0.1:4321"
      },
      createGateway
    });

    await resolver.resolve(1, {
      clientId: "visitor-id",
      clientSecret: "visitor-secret"
    });

    expect(createGateway).toHaveBeenCalledOnce();
    expect(createGateway).toHaveBeenCalledWith(
      {
        clientId: "visitor-id",
        clientSecret: "visitor-secret",
        baseUrl: "http://127.0.0.1:4321"
      },
      "visitor"
    );
  });

  it("reports the upstream as unavailable when no credentials exist", async () => {
    // Break caught: an unconfigured deployment would throw a 500 on paste.
    const createGateway = vi.fn(() => gatewayAnswering(identity));
    const resolver = createCharacterIdResolver({ createGateway });

    await expect(resolver.resolve(1)).resolves.toEqual({
      kind: "unavailable",
      outcome: "auth"
    });
    expect(createGateway).not.toHaveBeenCalled();
  });

  it.each(["not_found", "private"] as const)(
    "reports a %s character as not found, keeping which it was",
    async (code) => {
      const resolver = createCharacterIdResolver({
        credentials: { clientId: "id", clientSecret: "secret" },
        createGateway: () => gatewayAnswering({ kind: "limitation", code })
      });

      await expect(resolver.resolve(1)).resolves.toEqual({
        kind: "not_found",
        outcome: code
      });
    }
  );

  it("names a resolved identity's outcome", async () => {
    const resolver = createCharacterIdResolver({
      credentials: { clientId: "id", clientSecret: "secret" },
      createGateway: () => gatewayAnswering(identity)
    });

    await expect(resolver.resolve(1)).resolves.toMatchObject({
      kind: "character",
      outcome: "identity"
    });
  });

  it.each([
    [{ code: "unavailable" }, "transient"],
    [{ code: "unavailable", failureCode: "timeout" }, "timeout"],
    [{ code: "unavailable", failureCode: "auth" }, "auth"],
    [{ code: "rate_limited" }, "rate_limited"],
    [{ code: "schema_drift" }, "schema_drift"]
  ] as const)(
    "reports %o as unavailable, recording %s (#894)",
    async (limitation, outcome) => {
      // Break caught: every failure was a bare 503, so a refused token, a
      // rate limit and schema drift could not be told apart in the logs.
      const resolver = createCharacterIdResolver({
        credentials: { clientId: "id", clientSecret: "secret" },
        createGateway: () =>
          gatewayAnswering({ kind: "limitation", ...limitation })
      });

      await expect(resolver.resolve(1)).resolves.toEqual({
        kind: "unavailable",
        outcome
      });
    }
  );
});
