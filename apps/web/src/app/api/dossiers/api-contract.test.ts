import {
  applicantDossierSchema,
  parseApplicantDossier,
  safeApiErrorSchema,
  type ValidatedApplicantDossier
} from "@slashwho/contracts";
import type {
  MeasurementScope,
  ReadBossEvidenceResult
} from "@slashwho/application";
import { beforeEach, describe, expect, it, vi } from "vitest";

const characterUrl =
  "https://www.warcraftlogs.com/character/eu/silvermoon/ryii";
const jobId = "54f14e37-7df7-43db-91d5-21e797d1d145";

const dossier = parseApplicantDossier({
  root: { region: "eu", realm: "silvermoon", name: "ryii" },
  publishedVersion: "g.test",
  research: {
    state: "complete",
    message: "Linked-character research is complete."
  },
  characters: [
    {
      key: { region: "eu", realm: "silvermoon", name: "ryii" },
      displayName: "Ryii",
      className: "Mage",
      raiderIoUrl: "https://raider.io/characters/eu/silvermoon/ryii",
      source: "raiderio_declared"
    }
  ],
  raids: [],
  cuttingEdges: [],
  limitations: []
});

let started: unknown;
let read:
  { kind: "ready"; dossier: ValidatedApplicantDossier } | { kind: "not_ready" };
let readInitial:
  { kind: "ready"; dossier: ValidatedApplicantDossier } | { kind: "not_ready" };
let readAllowed:
  { allowed: true } | { allowed: false; retryAfterSeconds: number };
let readCalls = 0;
let readInitialCalls = 0;
let lastReadOverrides: unknown;
let lastReadScope: MeasurementScope | undefined;
let signedInAccount: string | null = null;
let progressCalls: string[][] = [];
let bossEvidence: ReadBossEvidenceResult;
let bossEvidenceCalls: unknown[] = [];
let passwordChangeRequired = false;

const dossiers = {
  async start() {
    return started;
  },
  async read(
    _key: unknown,
    _signal: unknown,
    overrides: unknown,
    scope: MeasurementScope
  ) {
    readCalls += 1;
    lastReadOverrides = overrides;
    lastReadScope = scope;
    return read;
  },
  async readInitial(
    _key: unknown,
    _signal: unknown,
    overrides: unknown,
    scope: MeasurementScope
  ) {
    readInitialCalls += 1;
    void overrides;
    lastReadScope = scope;
    return readInitial;
  },
  async readBossEvidence(key: unknown, boss: unknown, version: string) {
    bossEvidenceCalls.push({ key, boss, version });
    return bossEvidence;
  },
  async readEvidenceRunProgress(ids: string[]) {
    progressCalls.push(ids);
    return ids.map((id) => ({
      id,
      state: "running" as const,
      version: "running:active",
      key: { region: "eu", realm: "silvermoon", name: "ryii" },
      evidenceState: "scanning",
      collectionProgress: [{ id: "publication", state: "active" }]
    }));
  }
};

const searches = {
  async authorizePublicRead() {
    return readAllowed;
  },
  async getRun() {
    return {
      jobId,
      status: "queued" as const,
      characterUrl: "/characters/eu/silvermoon/ryii",
      createdAt: "2026-09-11T12:00:00.000Z",
      startedAt: null,
      completedAt: null,
      retryAt: null,
      error: null
    };
  }
};

vi.mock("../../../server/container", () => ({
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

vi.mock("../../../server/config", () => ({
  loadWebConfig: () => ({
    databaseUrl: "postgresql://slashwho:secret@db.internal/slashwho",
    application: {
      PUBLIC_READS_PER_MINUTE: 60,
      BOT_API_KEY: "b".repeat(32),
      RATE_LIMIT_HASH_SECRET: "r".repeat(32)
    },
    dossier: {
      raiderIoBaseUrl: "https://raider.io",
      raiderIoTimeoutMs: 10_000,
      blizzardClientId: "blizzard-client-id",
      blizzardClientSecret: "blizzard-client-secret",
      evidenceJobCredentialEncryptionKey: Buffer.alloc(32)
    }
  })
}));

import { dossierReadHeaders } from "../../../lib/dossier-read-trigger";
import { POST } from "./route";
import { GET } from "./[region]/[realm]/[name]/route";
import { GET as GET_BOSS } from "./[region]/[realm]/[name]/raids/[raidId]/bosses/[bossId]/route";
import { GET as GET_JOB } from "./jobs/[jobId]/route";
import { GET as GET_EVIDENCE_RUNS } from "./evidence-runs/route";

function dossierRequest(body: unknown): Request {
  return new Request("https://slashwho.example/api/dossiers", {
    method: "POST",
    headers: { "content-type": "application/json", "x-real-ip": "203.0.113.8" },
    body: JSON.stringify(body)
  });
}

const characterContext = {
  params: Promise.resolve({ region: "eu", realm: "silvermoon", name: "ryii" })
};
const noncanonicalCharacterContext = {
  params: Promise.resolve({ region: "EU", realm: "Silvermoon", name: "Ryii" })
};

beforeEach(() => {
  signedInAccount = null;
  passwordChangeRequired = false;
  started = {
    kind: "job",
    jobId,
    status: "queued",
    staleCharacter: null
  };
  read = { kind: "ready", dossier };
  readInitial = {
    kind: "ready",
    dossier: parseApplicantDossier({
      ...dossier,
      research: {
        state: "initial",
        message:
          "Linked-character research is still running; this evidence covers only the submitted character."
      }
    })
  };
  readAllowed = { allowed: true };
  readCalls = 0;
  readInitialCalls = 0;
  lastReadOverrides = undefined;
  progressCalls = [];
  bossEvidenceCalls = [];
  bossEvidence = {
    kind: "ready",
    evidence: { publishedVersion: "g.test", kills: [], wipes: [] }
  };
  lastReadScope = undefined;
});

describe("POST /api/dossiers", () => {
  it("maps a fresh group search to the ready response", async () => {
    started = { kind: "group_ready", key: dossier.root };
    const response = await POST(dossierRequest({ characterUrl }));
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ kind: "ready" });
    expect(readCalls).toBe(0);
  });
  it("starts or reuses discovery for a valid applicant identity", async () => {
    // Break caught: a Warcraft Logs identity could fail to receive a pollable
    // discovery response from the dossier endpoint.
    const response = await POST(dossierRequest({ characterUrl }));
    expect(response.status).toBe(202);
    expect(response.headers.get("location")).toBe(
      `/api/dossiers/jobs/${jobId}`
    );
    expect(response.headers.get("cache-control")).toBe("no-store");
    await expect(response.json()).resolves.toMatchObject({
      kind: "job",
      jobId
    });
  });

  it("returns a safe validation error without reflecting supplied input", async () => {
    // Break caught: malformed applicant URLs could echo private request data.
    const marker = "private-marker-dossier";
    const response = await POST(dossierRequest({ characterUrl: marker }));
    expect(response.status).toBe(400);
    const body = await response.json();
    expect(safeApiErrorSchema.parse(body).error.code).toBe(
      "invalid_character_url"
    );
    expect(JSON.stringify(body)).not.toContain(marker);
  });
});

describe("GET /api/dossiers/:region/:realm/:name", () => {
  it("preserves the recognized initial scope when redirecting to a canonical identity", async () => {
    // Break caught: a canonical redirect could silently turn a root-only read
    // into an expanded snapshot-backed read.
    const response = await GET(
      new Request(
        "https://slashwho.example/api/dossiers/EU/Silvermoon/Ryii?scope=initial",
        { headers: { "x-real-ip": "203.0.113.8" } }
      ),
      noncanonicalCharacterContext
    );

    expect(response.status).toBe(308);
    expect(response.headers.get("location")).toBe(
      "/api/dossiers/eu/silvermoon/ryii?scope=initial"
    );
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(readInitialCalls).toBe(0);
    expect(readCalls).toBe(0);
  });

  it("uses only the initial dossier read after authorizing an initial request", async () => {
    // Break caught: initial evidence could wait for a relationship snapshot or
    // bypass the public-read admission that protects third-party evidence calls.
    const response = await GET(
      new Request(
        "https://slashwho.example/api/dossiers/eu/silvermoon/ryii?scope=initial",
        { headers: { "x-real-ip": "203.0.113.8" } }
      ),
      characterContext
    );

    expect(response.status).toBe(200);
    expect(readInitialCalls).toBe(1);
    expect(readCalls).toBe(0);
    expect(
      applicantDossierSchema.parse(await response.json()).research.state
    ).toBe("initial");
  });

  it("keeps unknown scopes on the expanded dossier read", async () => {
    // Break caught: a misspelled or future scope could accidentally receive
    // root-only evidence and present it as the snapshot-backed dossier.
    const response = await GET(
      new Request(
        "https://slashwho.example/api/dossiers/eu/silvermoon/ryii?scope=expanded",
        { headers: { "x-real-ip": "203.0.113.8" } }
      ),
      characterContext
    );

    expect(response.status).toBe(200);
    expect(readCalls).toBe(1);
    expect(readInitialCalls).toBe(0);
    expect(
      applicantDossierSchema.parse(await response.json()).research.state
    ).toBe("complete");
  });

  it("returns a strict applicant dossier after admitting the public read", async () => {
    // Break caught: a route could return unvalidated evidence material to the browser.
    const response = await GET(
      new Request("https://slashwho.example/api/dossiers/eu/silvermoon/ryii", {
        headers: { "x-real-ip": "203.0.113.8" }
      }),
      characterContext
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(applicantDossierSchema.parse(await response.json())).toEqual(
      dossier
    );
  });

  it("sends the service's dossier as it is, without reading it back (#828)", async () => {
    // Break caught: the route validated the dossier a second time, then the
    // sent body was read back and parsed only to count its characters.
    const expected = JSON.stringify(dossier);
    const validated = vi.spyOn(applicantDossierSchema, "parse");
    const readBack = vi.spyOn(Response.prototype, "text");
    const parsed = vi.spyOn(JSON, "parse");
    try {
      const response = await GET(
        new Request(
          "https://slashwho.example/api/dossiers/eu/silvermoon/ryii",
          { headers: { "x-real-ip": "203.0.113.8" } }
        ),
        characterContext
      );
      expect(validated).not.toHaveBeenCalled();
      expect(readBack).not.toHaveBeenCalled();
      expect(parsed).not.toHaveBeenCalled();
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(response.headers.get("content-type")).toBe("application/json");
      expect(await response.text()).toBe(expected);
    } finally {
      validated.mockRestore();
      readBack.mockRestore();
      parsed.mockRestore();
    }
  });

  it("sends nothing of a dossier the service refused", async () => {
    // The service validates, so a refusal reaches the route as a rejection.
    read = Promise.reject(
      applicantDossierSchema.safeParse({ ...dossier, secret: "marker" }).error
    ) as never;
    const response = await GET(
      new Request("https://slashwho.example/api/dossiers/eu/silvermoon/ryii", {
        headers: { "x-real-ip": "203.0.113.8" }
      }),
      characterContext
    );
    expect(response.status).toBe(500);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(safeApiErrorSchema.parse(await response.json()).error.code).toBe(
      "search_failed"
    );
  });

  it("times the finished dossier's serialisation as respond", async () => {
    // Issue #687: this work ran in no bucket. The route times it once, and
    // `withHttpRequest` its look for a count once more.
    const response = await GET(
      new Request("https://slashwho.example/api/dossiers/eu/silvermoon/ryii", {
        headers: { "x-real-ip": "203.0.113.8" }
      }),
      characterContext
    );
    expect(response.status).toBe(200);
    expect(lastReadScope?.totals()).toMatchObject({
      respondCalls: 2,
      respondMs: expect.any(Number)
    });
  });

  it("labels each read with the kind the server chose (#863)", async () => {
    // Break caught: an initial read and a one-character full read logged the
    // same fields with `count` 1, so their latencies could not be separated.
    for (const [query, readKind] of [
      ["?scope=initial", "initial"],
      ["", "full"],
      ["?scope=expanded", "full"]
    ] as const) {
      await GET(
        new Request(
          `https://slashwho.example/api/dossiers/eu/silvermoon/ryii${query}`,
          { headers: { "x-real-ip": "203.0.113.8" } }
        ),
        characterContext
      );
      expect(lastReadScope?.totals()).toMatchObject({ readKind });
    }
  });

  it("labels a read with its trigger only when the header names a known one (#863)", async () => {
    // The header is the client's word, so anything but an exact member of the
    // closed set is dropped rather than logged raw.
    const triggerOf = async (value: string | undefined) => {
      const headers: Record<string, string> = { "x-real-ip": "203.0.113.8" };
      if (value !== undefined) headers["x-dossier-read"] = value;
      const response = await GET(
        new Request(
          "https://slashwho.example/api/dossiers/eu/silvermoon/ryii",
          {
            headers
          }
        ),
        characterContext
      );
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");
      return lastReadScope?.totals().readTrigger;
    };

    expect(await triggerOf("poll")).toBe("poll");
    expect(await triggerOf("tier-search")).toBe("tier-search");
    expect(await triggerOf(undefined)).toBeUndefined();
    expect(await triggerOf("Poll")).toBeUndefined();
    expect(await triggerOf("poll, refresh")).toBeUndefined();
    expect(await triggerOf("eu/silvermoon/ryii")).toBeUndefined();
    expect(await triggerOf("poll".repeat(2_000))).toBeUndefined();
  });

  it("sends connectionsPending only to a page that knows it (#796)", async () => {
    // Break caught: the contract is strict, so a page loaded before the deploy
    // would refuse the whole dossier for one field it does not know.
    read = {
      kind: "ready",
      dossier: parseApplicantDossier({ ...dossier, connectionsPending: true })
    };
    const get = async (headers: Record<string, string>) => {
      const response = await GET(
        new Request(
          "https://slashwho.example/api/dossiers/eu/silvermoon/ryii",
          { headers: { "x-real-ip": "203.0.113.8", ...headers } }
        ),
        characterContext
      );
      expect(response.headers.get("cache-control")).toBe("no-store");
      return (await response.json()) as Record<string, unknown>;
    };

    expect(await get(dossierReadHeaders("poll"))).toMatchObject({
      connectionsPending: true
    });
    const older = await get({ "x-dossier-read": "poll" });
    expect(older).toEqual(JSON.parse(JSON.stringify(dossier)));
  });

  it("rejects rate-limited reads before gathering third-party dossier evidence", async () => {
    // Break caught: a read throttle could be applied after upstream evidence calls.
    readAllowed = { allowed: false, retryAfterSeconds: 11 };
    const response = await GET(
      new Request("https://slashwho.example/api/dossiers/eu/silvermoon/ryii", {
        headers: { "x-real-ip": "203.0.113.8" }
      }),
      characterContext
    );
    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("11");
    expect(readCalls).toBe(0);
    expect(safeApiErrorSchema.parse(await response.json()).error.code).toBe(
      "rate_limited"
    );
  });

  it("rejects rate-limited initial reads before gathering root evidence", async () => {
    // Break caught: the initial scope could bypass public-read admission and
    // spend third-party evidence calls after its rate limit is exhausted.
    readAllowed = { allowed: false, retryAfterSeconds: 11 };
    const response = await GET(
      new Request(
        "https://slashwho.example/api/dossiers/eu/silvermoon/ryii?scope=initial",
        { headers: { "x-real-ip": "203.0.113.8" } }
      ),
      characterContext
    );

    expect(response.status).toBe(429);
    expect(readInitialCalls).toBe(0);
    expect(readCalls).toBe(0);
    expect(safeApiErrorSchema.parse(await response.json()).error.code).toBe(
      "rate_limited"
    );
  });

  it("reports discovery still in progress without exposing internal details", async () => {
    // Break caught: an absent snapshot could become an opaque or unsafe server error.
    read = { kind: "not_ready" };
    const response = await GET(
      new Request("https://slashwho.example/api/dossiers/eu/silvermoon/ryii", {
        headers: { "x-real-ip": "203.0.113.8" }
      }),
      characterContext
    );
    expect(response.status).toBe(409);
    expect(safeApiErrorSchema.parse(await response.json()).error.code).toBe(
      "discovery_not_ready"
    );
  });

  it("refuses an initial read nobody searched for instead of serving it", async () => {
    // Break caught (#709): a direct `?scope=initial` call for a character no
    // search has asked about queued a full evidence collection. The service
    // withholds it, and the route must not fall back to the expanded read.
    readInitial = { kind: "not_ready" };
    const response = await GET(
      new Request(
        "https://slashwho.example/api/dossiers/eu/silvermoon/ryii?scope=initial",
        { headers: { "x-real-ip": "203.0.113.8" } }
      ),
      characterContext
    );
    expect(response.status).toBe(409);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(readInitialCalls).toBe(1);
    expect(readCalls).toBe(0);
    expect(safeApiErrorSchema.parse(await response.json()).error.code).toBe(
      "discovery_not_ready"
    );
  });

  it("builds a Blizzard gateway override from visitor-supplied credential headers", async () => {
    // Break caught: a visitor's own Blizzard credentials could be silently
    // dropped instead of being used for that request's evidence gathering.
    const response = await GET(
      new Request("https://slashwho.example/api/dossiers/eu/silvermoon/ryii", {
        headers: {
          "x-real-ip": "203.0.113.8",
          "x-blizzard-client-id": "visitor-id",
          "x-blizzard-client-secret": "visitor-secret"
        }
      }),
      characterContext
    );

    expect(response.status).toBe(200);
    expect(readCalls).toBe(1);
    expect(lastReadOverrides).toMatchObject({ blizzard: expect.anything() });
  });

  it("resolves each signed-in account's key despite stale browser headers", async () => {
    const request = () =>
      new Request("https://slashwho.example/api/dossiers/eu/silvermoon/ryii", {
        headers: {
          "x-real-ip": "203.0.113.8",
          "x-wcl-client-id": "stale",
          "x-wcl-client-secret": "alice-key"
        }
      });
    signedInAccount = "alice";
    await GET(request(), characterContext);
    expect(lastReadOverrides).toMatchObject({
      wclCredentialRef: { accountId: "alice", credentialVersion: 2 },
      wclCredentials: { clientSecret: "alice-key" }
    });
    signedInAccount = "bob";
    await GET(request(), characterContext);
    expect(lastReadOverrides).toMatchObject({
      wclCredentialRef: { accountId: "bob", credentialVersion: 2 },
      wclCredentials: { clientSecret: "bob-key" }
    });
  });

  it("does not reserve an account key for a restricted account", async () => {
    signedInAccount = "alice";
    passwordChangeRequired = true;
    const response = await GET(
      new Request("https://slashwho.example/api/dossiers/eu/silvermoon/ryii", {
        headers: {
          "x-real-ip": "203.0.113.8",
          "x-wcl-client-id": "stale",
          "x-wcl-client-secret": "stale-key"
        }
      }),
      characterContext
    );
    expect(response.status).toBe(200);
    expect(lastReadOverrides).toEqual({});
  });
});

describe("GET /api/dossiers/:region/:realm/:name/raids/:raidId/bosses/:bossId", () => {
  const path = "/api/dossiers/eu/silvermoon/ryii/raids/1273/bosses/2602";
  function readBoss(
    query = "?version=g.test",
    params: Partial<Record<"region" | "raidId" | "bossId", string>> = {}
  ) {
    return GET_BOSS(
      new Request(`https://slashwho.example${path}${query}`, {
        headers: { "x-real-ip": "203.0.113.8" }
      }),
      {
        params: Promise.resolve({
          region: "eu",
          realm: "silvermoon",
          name: "ryii",
          raidId: "1273",
          bossId: "2602",
          ...params
        })
      }
    );
  }
  const code = async (response: Response) =>
    safeApiErrorSchema.parse(await response.json()).error.code;

  it("returns one boss's evidence for the version asked for, never cached", async () => {
    const response = await readBoss();
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({
      publishedVersion: "g.test",
      kills: [],
      wipes: []
    });
    expect(bossEvidenceCalls).toEqual([
      {
        key: { region: "eu", realm: "silvermoon", name: "ryii" },
        boss: { raidId: "1273", bossId: "2602" },
        version: "g.test"
      }
    ]);
  });

  it.each([
    ["stale", 409, "dossier_version_stale"],
    ["not_found", 404, "boss_evidence_not_found"],
    ["not_ready", 409, "discovery_not_ready"]
  ] as const)("answers %s with %i", async (kind, status, error) => {
    bossEvidence = { kind };
    const response = await readBoss();
    expect(response.status).toBe(status);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await code(response)).toBe(error);
  });

  it.each(["", "?version=", "?version=private%20marker"])(
    "treats the version in %j as out of date without reading anything",
    async (query) => {
      const response = await readBoss(query);
      expect(response.status).toBe(409);
      const body = await response.text();
      expect(safeApiErrorSchema.parse(JSON.parse(body)).error.code).toBe(
        "dossier_version_stale"
      );
      expect(body).not.toContain("marker");
      expect(bossEvidenceCalls).toEqual([]);
    }
  );

  it.each([{ bossId: "%E0%A4%A" }, { raidId: "a%2Fb" }])(
    "finds no boss under %j",
    async (params) => {
      const response = await readBoss(undefined, params);
      expect(response.status).toBe(404);
      expect(await code(response)).toBe("boss_evidence_not_found");
      expect(bossEvidenceCalls).toEqual([]);
    }
  );

  it("is admitted as a public read before any evidence is loaded", async () => {
    readAllowed = { allowed: false, retryAfterSeconds: 11 };
    const response = await readBoss();
    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("11");
    expect(bossEvidenceCalls).toEqual([]);
  });

  it("reads nothing under a non-canonical identity", async () => {
    const response = await readBoss(undefined, { region: "EU" });
    expect(response.status).toBeGreaterThanOrEqual(300);
    expect(response.status).toBeLessThan(500);
    expect(bossEvidenceCalls).toEqual([]);
  });
});

describe("GET /api/dossiers/jobs/:jobId", () => {
  it("exposes only dossier research status at the dossier-scoped endpoint", async () => {
    // Break caught: in-flight dossier research could continue polling the
    // retired versioned public API or expose a character URL in its status body.
    const response = await GET_JOB(
      new Request(`https://slashwho.example/api/dossiers/jobs/${jobId}`, {
        headers: { "x-real-ip": "203.0.113.8" }
      }),
      { params: Promise.resolve({ jobId }) }
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      status: "queued",
      error: null
    });
  });
});

describe("GET /api/dossiers/evidence-runs", () => {
  const runId = "10000000-0000-4000-8000-000000000013";
  const otherRunId = "10000000-0000-4000-8000-000000000014";

  function progressRequest(ids: string): Request {
    return new Request(
      `https://slashwho.example/api/dossiers/evidence-runs?ids=${ids}`,
      { headers: { "x-real-ip": "203.0.113.8" } }
    );
  }

  it("reads allowance waits only for a page following a tier search (#853)", async () => {
    const read = vi.spyOn(dossiers, "readEvidenceRunProgress");
    await GET_EVIDENCE_RUNS(progressRequest(runId));
    await GET_EVIDENCE_RUNS(progressRequest(`${runId}&search=1`));
    expect(read.mock.calls.map((call) => (call as unknown[])[2])).toEqual([
      { tierSearch: false },
      { tierSearch: true }
    ]);
    read.mockRestore();
  });

  it("reports each watched run's progress and nothing else, never cached", async () => {
    const response = await GET_EVIDENCE_RUNS(
      progressRequest(`${runId},${otherRunId.toUpperCase()},${runId}`)
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    await expect(response.json()).resolves.toEqual({
      runs: [
        {
          id: runId,
          state: "running",
          version: "running:active",
          key: { region: "eu", realm: "silvermoon", name: "ryii" },
          evidenceState: "scanning",
          collectionProgress: [{ id: "publication", state: "active" }]
        },
        {
          id: otherRunId,
          state: "running",
          version: "running:active",
          key: { region: "eu", realm: "silvermoon", name: "ryii" },
          evidenceState: "scanning",
          collectionProgress: [{ id: "publication", state: "active" }]
        }
      ]
    });
    expect(progressCalls).toEqual([[runId, otherRunId]]);
  });

  it("refuses malformed, missing or too many ids before reading anything", async () => {
    const tooMany = Array.from(
      { length: 65 },
      (_, index) => `10000000-0000-4000-8000-${String(index).padStart(12, "0")}`
    ).join(",");
    for (const ids of ["", "not-a-run", `${runId},x`, tooMany]) {
      const response = await GET_EVIDENCE_RUNS(progressRequest(ids));
      expect(response.status).toBe(404);
      expect(safeApiErrorSchema.parse(await response.json()).error.code).toBe(
        "character_not_found"
      );
    }
    expect(progressCalls).toEqual([]);
  });

  it("is admitted as a public read, like the dossier it watches", async () => {
    readAllowed = { allowed: false, retryAfterSeconds: 7 };

    const response = await GET_EVIDENCE_RUNS(progressRequest(runId));

    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("7");
    expect(progressCalls).toEqual([]);
  });
});
