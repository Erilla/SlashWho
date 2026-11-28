import { describe, expect, it } from "vitest";

import {
  fetchWarcraftLogsZones,
  normalizeWarcraftLogsZone,
  normalizeWarcraftLogsZones,
  warcraftLogsZonesQuery
} from "./warcraftlogs-zones.mts";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" }
  });
}

const zonesPayload = {
  data: {
    worldData: {
      zones: [
        {
          id: 46,
          name: "VS / DR / MQD",
          encounters: [
            { id: 3177, name: "Vorasius" },
            { id: 3176, name: "Imperator Averzian" }
          ]
        },
        {
          id: 38,
          name: "Nerub-ar Palace",
          encounters: [{ id: 2902, name: "Ulgrax the Devourer" }]
        }
      ]
    }
  }
};

describe("normalizeWarcraftLogsZone", () => {
  it("keeps a zone's id, name and encounters, ordered by id", () => {
    expect(
      normalizeWarcraftLogsZone(zonesPayload.data.worldData.zones[0])
    ).toEqual({
      id: 46,
      name: "VS / DR / MQD",
      encounters: [
        { id: 3176, name: "Imperator Averzian" },
        { id: 3177, name: "Vorasius" }
      ]
    });
  });

  // Break caught: an encounter with no name can only be joined by a guess.
  it("drops a malformed encounter but keeps the zone", () => {
    expect(
      normalizeWarcraftLogsZone({
        id: 46,
        name: "VS / DR / MQD",
        encounters: [
          { id: 0, name: "Zero" },
          { id: 3177, name: " " },
          { id: 3176, name: "Imperator Averzian" }
        ]
      })?.encounters
    ).toEqual([{ id: 3176, name: "Imperator Averzian" }]);
  });

  it("rejects a zone with no usable id, name or encounters", () => {
    expect(
      normalizeWarcraftLogsZone({
        id: 0,
        name: "X",
        encounters: [{ id: 1, name: "A" }]
      })
    ).toBeNull();
    expect(
      normalizeWarcraftLogsZone({
        id: 1,
        name: "",
        encounters: [{ id: 1, name: "A" }]
      })
    ).toBeNull();
    expect(
      normalizeWarcraftLogsZone({ id: 1, name: "X", encounters: [] })
    ).toBeNull();
    expect(normalizeWarcraftLogsZone(null)).toBeNull();
  });
});

describe("normalizeWarcraftLogsZones", () => {
  it("orders zones by id", () => {
    expect(
      normalizeWarcraftLogsZones(zonesPayload).map((zone) => zone.id)
    ).toEqual([38, 46]);
  });

  it("fails on a body that is not a zone list", () => {
    expect(() => normalizeWarcraftLogsZones({ data: {} })).toThrow(
      "warcraftlogs_zones_drift"
    );
  });
});

describe("fetchWarcraftLogsZones", () => {
  it("authenticates with client credentials and asks for every zone", async () => {
    const requests: { url: string; init: RequestInit | undefined }[] = [];
    const fetch = (async (input: URL | RequestInfo, init?: RequestInit) => {
      requests.push({ url: String(input), init });
      return String(input).endsWith("/oauth/token")
        ? json({ access_token: "token" })
        : json(zonesPayload);
    }) as typeof globalThis.fetch;

    const zones = await fetchWarcraftLogsZones({
      fetch,
      baseUrl: new URL("http://127.0.0.1:1"),
      clientId: "id",
      clientSecret: "secret"
    });

    expect(zones.map((zone) => zone.id)).toEqual([38, 46]);
    expect(requests.map((request) => request.url)).toEqual([
      "http://127.0.0.1:1/oauth/token",
      "http://127.0.0.1:1/api/v2/client"
    ]);
    expect(new Headers(requests[1]!.init?.headers).get("authorization")).toBe(
      "Bearer token"
    );
    expect(JSON.parse(String(requests[1]!.init?.body))).toEqual({
      query: warcraftLogsZonesQuery,
      variables: {}
    });
  });

  it("fails rather than writing an empty snapshot", async () => {
    const fetch = (async (input: URL | RequestInfo) =>
      String(input).endsWith("/oauth/token")
        ? json({ access_token: "token" })
        : json({
            data: { worldData: { zones: [] } }
          })) as typeof globalThis.fetch;
    await expect(
      fetchWarcraftLogsZones({
        fetch,
        baseUrl: new URL("http://127.0.0.1:1"),
        clientId: "id",
        clientSecret: "secret"
      })
    ).rejects.toThrow("warcraftlogs_zones_empty");
  });

  it("fails when the token is refused", async () => {
    const fetch = (async () =>
      json({ error: "invalid_client" }, 401)) as typeof globalThis.fetch;
    await expect(
      fetchWarcraftLogsZones({
        fetch,
        baseUrl: new URL("http://127.0.0.1:1"),
        clientId: "id",
        clientSecret: "secret"
      })
    ).rejects.toThrow("warcraftlogs_token_failed");
  });
});
