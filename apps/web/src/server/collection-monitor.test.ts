import type {
  EvidenceMonitorRun,
  RecentDiscoveryRun
} from "@slashwho/database";
import { describe, expect, it } from "vitest";

import { createCollectionMonitorService } from "./collection-monitor";

const noDiscoveryRuns = {
  async listRecent() {
    return [];
  }
};

function discoveryRun(
  overrides: Partial<RecentDiscoveryRun> &
    Pick<RecentDiscoveryRun, "id" | "status">
): RecentDiscoveryRun {
  return {
    rootKey: { region: "eu", realm: "silvermoon", name: overrides.id },
    rootCharacterId: null,
    queueJobId: null,
    callerClass: "anonymous",
    attempt: 0,
    nextRetryAt: null,
    errorCode: null,
    createdAt: new Date("2026-09-20T11:00:00Z"),
    startedAt: null,
    completedAt: null,
    snapshotId: null,
    fingerprintReleaseReason: null,
    sweep: sweep("none"),
    ...overrides
  };
}

function sweep(
  state: RecentDiscoveryRun["sweep"]["state"],
  overrides: Partial<RecentDiscoveryRun["sweep"]> = {}
): RecentDiscoveryRun["sweep"] {
  return {
    state,
    since: null,
    retryAt: null,
    sealedAt: null,
    publishedCycles: 0,
    chargedRequests: null,
    ...overrides
  };
}

const noSweep = {
  state: "none",
  since: null,
  retryAt: null,
  sealedAt: null,
  publishedCycles: 0,
  chargedRequests: null
};

describe("operator collection monitor", () => {
  it("groups the safe projection and computes elapsed time from started_at", async () => {
    const rows: EvidenceMonitorRun[] = [
      {
        key: { region: "eu", realm: "silvermoon", name: "queued" },
        status: "queued",
        origin: "dossier_initial",
        root: null,
        evidenceVersion: 13,
        attempt: 0,
        limitationCode: null,
        parseLimitationCode: null,
        retryAfterAt: null,
        errorCode: null,
        startedAt: null,
        completedAt: null,
        phases: []
      },
      {
        key: { region: "eu", realm: "silvermoon", name: "retrying" },
        status: "retrying",
        origin: "resume_sweep",
        root: null,
        evidenceVersion: 13,
        attempt: 2,
        limitationCode: "rate_limited",
        parseLimitationCode: null,
        retryAfterAt: new Date("2026-09-20T12:15:00Z"),
        errorCode: null,
        startedAt: new Date("2026-09-20T11:45:00Z"),
        completedAt: null,
        phases: []
      },
      {
        key: { region: "eu", realm: "silvermoon", name: "running" },
        status: "running",
        origin: "tier_search",
        // The dossier the search was pressed on, not the running character.
        root: { region: "eu", realm: "silvermoon", name: "searched" },
        evidenceVersion: 13,
        attempt: 1,
        limitationCode: null,
        parseLimitationCode: null,
        retryAfterAt: null,
        errorCode: null,
        startedAt: new Date("2026-09-20T11:50:00Z"),
        completedAt: null,
        phases: [
          {
            id: "warcraft_logs_history",
            state: "limited",
            limitationCode: "schema_drift"
          },
          {
            id: "warcraft_logs_fight_parses",
            state: "active",
            limitationCode: null
          },
          { id: "publication", state: "pending", limitationCode: null }
        ]
      },
      {
        key: { region: "eu", realm: "silvermoon", name: "partial" },
        status: "partial",
        origin: "dossier_read",
        root: { region: "eu", realm: "silvermoon", name: "searched" },
        evidenceVersion: 12,
        attempt: 1,
        limitationCode: "request_cap",
        parseLimitationCode: "parse_request_cap",
        retryAfterAt: null,
        errorCode: null,
        startedAt: new Date("2026-09-20T10:00:00Z"),
        completedAt: new Date("2026-09-20T11:00:00Z"),
        phases: []
      },
      {
        key: { region: "eu", realm: "silvermoon", name: "failed" },
        status: "failed",
        origin: "unknown",
        root: null,
        evidenceVersion: 13,
        attempt: 3,
        limitationCode: null,
        parseLimitationCode: null,
        retryAfterAt: null,
        errorCode: "warcraft_logs_unavailable",
        startedAt: new Date("2026-09-20T09:00:00Z"),
        completedAt: new Date("2026-09-20T09:30:00Z"),
        phases: []
      }
    ];
    const service = createCollectionMonitorService({
      evidence: {
        async listForMonitor() {
          return rows;
        }
      },
      runs: noDiscoveryRuns,
      clock: () => new Date("2026-09-20T12:00:00Z")
    });

    await expect(service.list()).resolves.toEqual({
      generatedAt: "2026-09-20T12:00:00.000Z",
      hasActiveRuns: true,
      inFlight: [
        {
          character: { region: "eu", realm: "silvermoon", name: "queued" },
          status: "queued",
          origin: "dossier_initial",
          root: null,
          attempt: 0,
          startedAt: null,
          elapsedSeconds: null,
          retryAfterAt: null
        },
        {
          character: {
            region: "eu",
            realm: "silvermoon",
            name: "retrying"
          },
          status: "retrying",
          origin: "resume_sweep",
          root: null,
          attempt: 2,
          startedAt: "2026-09-20T11:45:00.000Z",
          elapsedSeconds: 900,
          retryAfterAt: "2026-09-20T12:15:00.000Z"
        },
        {
          character: {
            region: "eu",
            realm: "silvermoon",
            name: "running"
          },
          status: "running",
          origin: "tier_search",
          root: { region: "eu", realm: "silvermoon", name: "searched" },
          attempt: 1,
          startedAt: "2026-09-20T11:50:00.000Z",
          elapsedSeconds: 600,
          retryAfterAt: null,
          collectionProgress: [
            {
              id: "warcraft_logs_history",
              state: "limited",
              limitationCode: "schema_changed"
            },
            { id: "warcraft_logs_fight_parses", state: "active" },
            { id: "publication", state: "pending" }
          ]
        }
      ],
      completed: [
        {
          character: { region: "eu", realm: "silvermoon", name: "partial" },
          state: "partial",
          origin: "dossier_read",
          root: { region: "eu", realm: "silvermoon", name: "searched" },
          limitationCode: "request_cap",
          parseLimitationCode: "parse_request_cap",
          completedAt: "2026-09-20T11:00:00.000Z",
          evidenceVersion: 12
        }
      ],
      hasMoreCompleted: false,
      failed: [
        {
          character: { region: "eu", realm: "silvermoon", name: "failed" },
          origin: "unknown",
          root: null,
          errorCode: "warcraft_logs_unavailable",
          stoppedAt: "2026-09-20T09:30:00.000Z"
        }
      ],
      hasMoreFailed: false,
      discoveryRuns: []
    });
  });

  it("reports no active runs when every row is terminal", async () => {
    const rows: EvidenceMonitorRun[] = [
      {
        key: { region: "eu", realm: "silvermoon", name: "complete" },
        status: "complete",
        origin: "dossier_read",
        root: null,
        evidenceVersion: 13,
        attempt: 1,
        limitationCode: null,
        parseLimitationCode: null,
        retryAfterAt: null,
        errorCode: null,
        startedAt: new Date("2026-09-20T09:00:00Z"),
        completedAt: new Date("2026-09-20T09:30:00Z"),
        phases: []
      },
      {
        key: { region: "eu", realm: "silvermoon", name: "partial" },
        status: "partial",
        origin: "refresh",
        root: null,
        evidenceVersion: 12,
        attempt: 1,
        limitationCode: "request_cap",
        parseLimitationCode: "parse_request_cap",
        retryAfterAt: null,
        errorCode: null,
        startedAt: new Date("2026-09-20T10:00:00Z"),
        completedAt: new Date("2026-09-20T11:00:00Z"),
        phases: []
      },
      {
        key: { region: "eu", realm: "silvermoon", name: "failed" },
        status: "failed",
        origin: "unknown",
        root: null,
        evidenceVersion: 13,
        attempt: 3,
        limitationCode: null,
        parseLimitationCode: null,
        retryAfterAt: null,
        errorCode: "warcraft_logs_unavailable",
        startedAt: new Date("2026-09-20T09:00:00Z"),
        completedAt: new Date("2026-09-20T09:30:00Z"),
        phases: []
      }
    ];
    const service = createCollectionMonitorService({
      evidence: {
        async listForMonitor() {
          return rows;
        }
      },
      runs: noDiscoveryRuns,
      clock: () => new Date("2026-09-20T12:00:00Z")
    });

    await expect(service.list()).resolves.toMatchObject({
      hasActiveRuns: false
    });
  });

  it("lists recent discovery runs newest first without internal identifiers", async () => {
    const limits: number[] = [];
    const service = createCollectionMonitorService({
      evidence: {
        async listForMonitor() {
          return [];
        }
      },
      runs: {
        async listRecent(limit) {
          limits.push(limit);
          return [
            discoveryRun({
              id: "newest",
              status: "running",
              startedFrom: "sweep",
              attempt: 1,
              queueJobId: "job-1",
              createdAt: new Date("2026-09-20T11:58:00Z"),
              startedAt: new Date("2026-09-20T11:59:00Z")
            }),
            discoveryRun({
              id: "older",
              status: "failed",
              attempt: 3,
              errorCode: "upstream_unavailable",
              fingerprintReleaseReason: "sweep_failed",
              createdAt: new Date("2026-09-20T11:00:00Z"),
              startedAt: new Date("2026-09-20T11:01:00Z"),
              completedAt: new Date("2026-09-20T11:05:00Z")
            }),
            discoveryRun({
              id: "oldest",
              status: "complete",
              attempt: 1,
              rootCharacterId: "character-1",
              snapshotId: "snapshot-1",
              createdAt: new Date("2026-09-20T10:00:00Z"),
              startedAt: new Date("2026-09-20T10:00:05Z"),
              completedAt: new Date("2026-09-20T10:00:30Z"),
              sweep: sweep("sealed", {
                sealedAt: new Date("2026-09-20T10:04:00Z"),
                publishedCycles: 5,
                chargedRequests: 1_310
              })
            })
          ];
        }
      },
      clock: () => new Date("2026-09-20T12:00:00Z")
    });

    const monitor = await service.list();

    expect(limits).toEqual([50]);
    expect(monitor.hasActiveRuns).toBe(true);
    expect(monitor.discoveryRuns).toEqual([
      {
        character: { region: "eu", realm: "silvermoon", name: "newest" },
        startedFrom: "sweep",
        status: "running",
        attempt: 1,
        requestedAt: "2026-09-20T11:58:00.000Z",
        startedAt: "2026-09-20T11:59:00.000Z",
        completedAt: null,
        errorCode: null,
        fingerprintReleaseReason: null,
        sweep: noSweep
      },
      {
        character: { region: "eu", realm: "silvermoon", name: "older" },
        startedFrom: null,
        status: "failed",
        attempt: 3,
        requestedAt: "2026-09-20T11:00:00.000Z",
        startedAt: "2026-09-20T11:01:00.000Z",
        completedAt: "2026-09-20T11:05:00.000Z",
        errorCode: "upstream_unavailable",
        fingerprintReleaseReason: "sweep_failed",
        sweep: noSweep
      },
      {
        character: { region: "eu", realm: "silvermoon", name: "oldest" },
        startedFrom: null,
        status: "complete",
        attempt: 1,
        requestedAt: "2026-09-20T10:00:00.000Z",
        startedAt: "2026-09-20T10:00:05.000Z",
        completedAt: "2026-09-20T10:00:30.000Z",
        errorCode: null,
        fingerprintReleaseReason: null,
        sweep: {
          state: "sealed",
          since: null,
          retryAt: null,
          sealedAt: "2026-09-20T10:04:00.000Z",
          publishedCycles: 5,
          chargedRequests: 1310
        }
      }
    ]);
  });

  it("reports no active runs when every discovery run has settled", async () => {
    const service = createCollectionMonitorService({
      evidence: {
        async listForMonitor() {
          return [];
        }
      },
      runs: {
        async listRecent() {
          return [
            discoveryRun({ id: "complete", status: "complete" }),
            discoveryRun({ id: "failed", status: "failed" })
          ];
        }
      },
      clock: () => new Date("2026-09-20T12:00:00Z")
    });

    await expect(service.list()).resolves.toMatchObject({
      hasActiveRuns: false
    });
  });

  describe("whether a sweep chain keeps the page polling (#884)", () => {
    const at = new Date("2026-09-20T12:00:00Z");
    const minutesAgo = (minutes: number) =>
      new Date(at.getTime() - minutes * 60_000);

    async function polls(
      status: RecentDiscoveryRun["status"],
      chain: RecentDiscoveryRun["sweep"]
    ) {
      const service = createCollectionMonitorService({
        evidence: {
          async listForMonitor() {
            return [];
          }
        },
        runs: {
          async listRecent() {
            return [discoveryRun({ id: "chain", status, sweep: chain })];
          }
        },
        clock: () => at
      });
      return (await service.list()).hasActiveRuns;
    }

    // Break caught: cycle 1 completes the run, so the page stopped polling
    // while the chain swept on.
    it.each([
      "sweeping",
      "waiting_budget",
      "waiting_turn",
      "interrupted"
    ] as const)(
      "polls for a complete run whose chain is %s, until it stands still for an hour",
      async (state) => {
        await expect(
          polls("complete", sweep(state, { since: minutesAgo(59) }))
        ).resolves.toBe(true);
        await expect(
          polls("complete", sweep(state, { since: minutesAgo(60) }))
        ).resolves.toBe(false);
      }
    );

    it("stops for an interrupted chain that never resumes, even if its run still reads as running", async () => {
      // Break caught: work a deploy cancelled and nothing reopened would keep
      // every open monitor polling for ever.
      await expect(
        polls("running", sweep("interrupted", { since: minutesAgo(5) }))
      ).resolves.toBe(true);
      await expect(
        polls("running", sweep("interrupted", { since: minutesAgo(24 * 60) }))
      ).resolves.toBe(false);
    });

    it("polls through a back-off", async () => {
      await expect(
        polls("complete", sweep("retrying", { retryAt: minutesAgo(-30) }))
      ).resolves.toBe(true);
    });

    it("keeps polling for a first cycle queued longer than an hour", async () => {
      await expect(
        polls("queued", sweep("waiting_budget", { since: minutesAgo(90) }))
      ).resolves.toBe(true);
    });

    it.each([
      "none",
      "sealed",
      "sealed_time_unknown",
      "abandoned",
      "replaced",
      "ended_early"
    ] as const)("does not poll for a chain that is %s", async (state) => {
      await expect(polls("complete", sweep(state))).resolves.toBe(false);
    });
  });

  it("returns only the requested completed runs and says whether more remain", async () => {
    // Break caught: completed runs accumulate forever, so an unlimited read
    // grows the monitor without bound; a missing flag hides the older ones.
    const completedRun = (
      name: string,
      minute: number
    ): EvidenceMonitorRun => ({
      key: { region: "eu", realm: "silvermoon", name },
      status: "complete",
      origin: "dossier_read",
      root: null,
      evidenceVersion: 13,
      attempt: 1,
      limitationCode: null,
      parseLimitationCode: null,
      retryAfterAt: null,
      errorCode: null,
      startedAt: new Date("2026-09-20T09:00:00Z"),
      completedAt: new Date(`2026-09-20T10:${minute}:00Z`),
      phases: []
    });
    const requests: { completedLimit: number; failedLimit: number }[] = [];
    let rows: EvidenceMonitorRun[] = [];
    const service = createCollectionMonitorService({
      evidence: {
        async listForMonitor(options) {
          requests.push(options);
          return rows;
        }
      },
      runs: noDiscoveryRuns,
      clock: () => new Date("2026-09-20T12:00:00Z")
    });

    rows = [
      completedRun("newest", 30),
      completedRun("middle", 20),
      completedRun("oldest", 10)
    ];
    const limited = await service.list({ completedLimit: 2 });
    expect(limited.completed.map((run) => run.character.name)).toEqual([
      "newest",
      "middle"
    ]);
    expect(limited.hasMoreCompleted).toBe(true);

    rows = rows.slice(0, 2);
    const exact = await service.list({ completedLimit: 2 });
    expect(exact.completed).toHaveLength(2);
    expect(exact.hasMoreCompleted).toBe(false);

    await service.list();
    // One past the limit is how the service learns older runs remain.
    expect(requests).toEqual([
      { completedLimit: 3, failedLimit: 51 },
      { completedLimit: 3, failedLimit: 51 },
      { completedLimit: 51, failedLimit: 51 }
    ]);
  });

  function failedRun(name: string, minute: number): EvidenceMonitorRun {
    return {
      key: { region: "eu", realm: "silvermoon", name },
      status: "failed",
      origin: "dossier_read",
      root: null,
      evidenceVersion: 13,
      attempt: 1,
      limitationCode: null,
      parseLimitationCode: null,
      retryAfterAt: null,
      errorCode: "abandoned",
      startedAt: new Date("2026-09-20T09:00:00Z"),
      completedAt: new Date(`2026-09-20T10:${minute}:00Z`),
      phases: []
    };
  }

  it("returns only the requested failed runs and says whether more remain", async () => {
    // Break caught: failed runs are never pruned, so an unlimited read sends
    // every one ever recorded; a missing flag hides that older ones exist.
    const requests: { completedLimit: number; failedLimit: number }[] = [];
    let rows = [
      failedRun("newest", 30),
      failedRun("middle", 20),
      failedRun("oldest", 10)
    ];
    const service = createCollectionMonitorService({
      evidence: {
        async listForMonitor(options) {
          requests.push(options);
          return rows;
        }
      },
      runs: noDiscoveryRuns,
      clock: () => new Date("2026-09-20T12:00:00Z")
    });

    const limited = await service.list({ failedLimit: 2 });
    expect(limited.failed.map((run) => run.character.name)).toEqual([
      "newest",
      "middle"
    ]);
    expect(limited.hasMoreFailed).toBe(true);
    expect(limited.hasMoreCompleted).toBe(false);

    rows = rows.slice(0, 2);
    const exact = await service.list({ failedLimit: 2 });
    expect(exact.failed).toHaveLength(2);
    expect(exact.hasMoreFailed).toBe(false);

    expect(requests).toEqual([
      { completedLimit: 51, failedLimit: 3 },
      { completedLimit: 51, failedLimit: 3 }
    ]);
  });

  it("fails closed if an internal field reaches the response", async () => {
    // Break caught: this is the only server-side validation, for the page's
    // first render and the route alike. The key objects are passed through
    // whole, so an extra column on one would otherwise be sent.
    const run = failedRun("failed", 30);
    const service = createCollectionMonitorService({
      evidence: {
        async listForMonitor() {
          return [
            {
              ...run,
              key: { ...run.key, wclClientSecretEncrypted: "secret-cipher" }
            }
          ];
        }
      },
      runs: noDiscoveryRuns,
      clock: () => new Date("2026-09-20T12:00:00Z")
    });

    await expect(service.list()).rejects.toMatchObject({ name: "ZodError" });
  });
});
