import type { ApplicantDossier, CharacterKey } from "@slashwho/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";

const container = vi.hoisted(() => ({
  authorizePublicRead: vi.fn(),
  authenticate: vi.fn(),
  read: vi.fn()
}));
vi.mock("./container", () => ({
  getContainer: () =>
    Promise.resolve({
      searches: { authorizePublicRead: container.authorizePublicRead },
      accountAuth: { authenticate: container.authenticate },
      dossiers: { read: container.read }
    })
}));
vi.mock("./config", async (original) => ({
  ...(await original<typeof import("./config")>()),
  loadWebConfig: () => ({ dossier: {} })
}));

import { savedKeysCookie } from "../lib/server-read";
import {
  isFinishedDossier,
  readDossierForPage,
  serverReadApplies,
  topOfRead
} from "./dossier-page-read";
import { operatorSessionCookieName } from "./operator-auth";

const identity: CharacterKey = {
  region: "eu",
  realm: "silvermoon",
  name: "ryii"
};
const now = Date.parse("2026-12-27T12:00:00.000Z");
const character: ApplicantDossier["characters"][number] = {
  key: identity,
  displayName: "Ryii",
  className: "Mage",
  raiderIoUrl: "https://raider.io/characters/eu/silvermoon/ryii",
  source: "raiderio_declared",
  evidenceState: "complete",
  researchState: "complete"
};
const raid: ApplicantDossier["raids"][number] = {
  raidId: "42",
  raidName: "Nerub-ar Palace",
  imageUrl: null,
  cuttingEdge: null,
  bosses: [
    {
      bossId: "1",
      bossName: "Boss",
      bossOrder: 1,
      imageUrl: null,
      state: "no_logs"
    }
  ]
};
const finished: ApplicantDossier = {
  root: identity,
  publishedVersion: "g.test",
  research: { state: "complete", message: "Complete." },
  characters: [character],
  raids: [raid],
  cuttingEdges: [],
  limitations: [],
  guildHistory: [],
  killedWith: []
};

describe("serverReadApplies", () => {
  const applies = (headers: Record<string, string>, ...cookies: string[]) =>
    serverReadApplies(new Headers(headers), (name) => cookies.includes(name));
  const opening = { "sec-fetch-dest": "document" };

  it("reads for a browser opening the page", () => {
    expect(applies(opening)).toBe(true);
  });

  it.each([
    ["a request that does not say what it is for", {}],
    ["a client navigation", { "sec-fetch-dest": "empty" }],
    ["a frame", { "sec-fetch-dest": "iframe" }],
    ["a prefetch", { ...opening, "sec-purpose": "prefetch" }],
    ["a caller with an API key", { ...opening, authorization: "Bearer x" }]
  ])("does not read for %s", (_, headers) => {
    expect(applies(headers)).toBe(false);
  });

  it.each([operatorSessionCookieName, savedKeysCookie])(
    "leaves a visitor with the %s cookie to the browser",
    (cookie) => {
      expect(applies(opening, cookie)).toBe(false);
    }
  );
});

describe("readDossierForPage", () => {
  beforeEach(() => {
    container.authorizePublicRead.mockReset().mockResolvedValue({
      allowed: true
    });
    container.authenticate.mockReset().mockResolvedValue({ principal: null });
    container.read.mockReset();
  });

  it("goes through the API route's limit, with the visitor's own headers", async () => {
    container.authorizePublicRead.mockResolvedValue({
      allowed: false,
      limiter: "public_read",
      retryAfterSeconds: 17
    });
    const read = await readDossierForPage(
      identity,
      new Headers({ "x-real-ip": "192.0.2.1" })
    );
    expect(read).toMatchObject({ status: 429, retryAfter: "17" });
    expect(container.read).not.toHaveBeenCalled();
    const [headers] = container.authorizePublicRead.mock.calls[0] as [Headers];
    expect(headers.get("x-real-ip")).toBe("192.0.2.1");
    expect(headers.get("x-dossier-read")).toBe("first");
  });

  it("answers what the route does for a character with no dossier", async () => {
    container.read.mockResolvedValue({ kind: "not_ready" });
    const read = await readDossierForPage(identity, new Headers());
    expect(read.status).toBe(409);
    expect(read.body).toContain("discovery_not_ready");
    expect(topOfRead(read, identity, now)).toBeNull();
    expect(container.read).toHaveBeenCalledTimes(1);
    expect(container.read.mock.calls[0]![0]).toEqual(identity);
  });

  it("gives a failed read's status rather than throwing", async () => {
    container.read.mockRejectedValue(new Error("invented failure"));
    const read = await readDossierForPage(identity, new Headers());
    expect(read.status).toBeGreaterThanOrEqual(500);
    expect(read.body).not.toContain("invented failure");
    expect(topOfRead(read, identity, now)).toBeNull();
  });
});

describe("isFinishedDossier", () => {
  it.each<[string, ApplicantDossier]>([
    ["complete", finished],
    [
      "partial",
      { ...finished, research: { state: "partial", message: "Partial." } }
    ]
  ])("takes a %s dossier", (_, dossier) => {
    expect(isFinishedDossier(dossier, identity, now)).toBe(true);
  });

  const withCharacter = (
    change: Partial<ApplicantDossier["characters"][number]>
  ): ApplicantDossier => ({
    ...finished,
    characters: [{ ...character, ...change }]
  });
  it.each<[string, ApplicantDossier]>([
    [
      "another character's",
      { ...finished, root: { ...identity, name: "another" } }
    ],
    [
      "a provisional",
      { ...finished, research: { state: "provisional", message: "x" } }
    ],
    ["a stale group's", { ...finished, groupStale: true }],
    ["one still adding characters", { ...finished, connectionsPending: true }],
    ["one with a run to follow", { ...finished, evidenceRunIds: ["run"] }],
    ["a submitted-only", withCharacter({ source: "submitted" })],
    ["a waiting", withCharacter({ evidenceState: "waiting" })],
    ["a scanning", withCharacter({ evidenceState: "scanning" })],
    ["a gathering", withCharacter({ researchState: "gathering" })],
    [
      "one due to resume",
      withCharacter({ evidenceResumesAt: new Date(now).toISOString() })
    ],
    [
      "one with a tier search running",
      {
        ...finished,
        raids: [{ ...raid, tierSearch: { state: "running" } } as typeof raid]
      }
    ]
  ])("leaves %s dossier to the browser", (_, dossier) => {
    expect(isFinishedDossier(dossier, identity, now)).toBe(false);
  });
});

it("cuts the top to what is shown ahead of the raids", () => {
  const read = {
    status: 200,
    body: JSON.stringify(finished),
    retryAfter: null
  };
  const top = topOfRead(read, identity, now)!;
  expect(top.renderedAt).toBe(now);
  expect(top.dossier).toEqual({
    ...finished,
    raids: [],
    guildHistory: undefined,
    killedWith: undefined
  });
});
