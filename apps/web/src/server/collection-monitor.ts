import {
  collectionProgress,
  measuredRepositories,
  type MeasurementScope
} from "@slashwho/application";
import {
  collectionMonitorCompletedPageSize,
  collectionMonitorFailedPageSize,
  collectionMonitorResponseSchema,
  type CollectionMonitorResponse
} from "@slashwho/contracts";
import type {
  EvidenceRepository,
  RecentDiscoveryRun,
  Repositories
} from "@slashwho/database";

/** How many discovery runs the monitor shows; the table is newest first. */
export const monitorDiscoveryRunLimit = 50;

const activeStatuses = new Set(["queued", "running", "retrying"]);

/**
 * How long an unfinished sweep chain keeps the monitor polling without moving
 * (#884). A reservation lasts an hour and recovery runs every five minutes, so
 * a chain that has stood still for longer may never resume, and must not keep
 * an open page polling for ever.
 */
export const monitorSweepStillMs = 60 * 60_000;

/** Whether this run is expected to change soon, so the page should poll. */
function isMoving(run: RecentDiscoveryRun, at: Date): boolean {
  const { state, since } = run.sweep;
  const recent =
    since !== null && at.getTime() - since.getTime() < monitorSweepStillMs;
  switch (state) {
    case "interrupted":
      return recent;
    case "retrying":
      return true;
    case "sweeping":
    case "waiting_budget":
    case "waiting_turn":
      // Cycle 1 completes the run, so its status stops saying it is active.
      return recent || activeStatuses.has(run.status);
    case "none":
    case "not_started":
    case "sealed":
    case "sealed_time_unknown":
    case "abandoned":
    case "replaced":
    case "ended_early":
    case "failed":
      return activeStatuses.has(run.status);
  }
}

export type CollectionMonitorService = Readonly<{
  /**
   * The response is already validated against its contract, which is the only
   * server-side check: callers send it as it is. `scope` charges both list
   * queries to the request's `db*` totals.
   */
  list(
    options?: { completedLimit?: number; failedLimit?: number },
    scope?: MeasurementScope
  ): Promise<CollectionMonitorResponse>;
}>;

export function createCollectionMonitorService(options: {
  evidence: Pick<EvidenceRepository, "listForMonitor">;
  runs: Pick<Repositories["runs"], "listRecent">;
  clock?: () => Date;
}): CollectionMonitorService {
  const clock = options.clock ?? (() => new Date());
  const repositories = { evidence: options.evidence, runs: options.runs };
  return {
    async list(
      {
        completedLimit = collectionMonitorCompletedPageSize,
        failedLimit = collectionMonitorFailedPageSize
      } = {},
      scope
    ) {
      const { evidence, runs } = scope
        ? measuredRepositories(repositories, scope)
        : repositories;
      const generatedAt = clock();
      // One row past each limit says whether older settled runs remain.
      const [rows, discoveryRuns] = await Promise.all([
        evidence.listForMonitor({
          completedLimit: completedLimit + 1,
          failedLimit: failedLimit + 1
        }),
        runs.listRecent(monitorDiscoveryRunLimit)
      ]);
      const hasActiveRuns =
        rows.some((row) => activeStatuses.has(row.status)) ||
        discoveryRuns.some((run) => isMoving(run, generatedAt));
      const response: CollectionMonitorResponse = {
        generatedAt: generatedAt.toISOString(),
        hasActiveRuns,
        inFlight: [],
        completed: [],
        hasMoreCompleted: false,
        failed: [],
        hasMoreFailed: false,
        // The run id, queue job and snapshot stay server-side.
        discoveryRuns: discoveryRuns.map((run) => ({
          character: run.rootKey,
          startedFrom: run.startedFrom ?? null,
          status: run.status,
          attempt: run.attempt,
          requestedAt: run.createdAt.toISOString(),
          startedAt: run.startedAt?.toISOString() ?? null,
          completedAt: run.completedAt?.toISOString() ?? null,
          errorCode: run.errorCode,
          fingerprintReleaseReason: run.fingerprintReleaseReason,
          sweep: {
            state: run.sweep.state,
            since: run.sweep.since?.toISOString() ?? null,
            retryAt: run.sweep.retryAt?.toISOString() ?? null,
            sealedAt: run.sweep.sealedAt?.toISOString() ?? null,
            publishedCycles: run.sweep.publishedCycles,
            chargedRequests: run.sweep.chargedRequests
          }
        }))
      };

      for (const row of rows) {
        if (
          row.status === "queued" ||
          row.status === "running" ||
          row.status === "retrying"
        ) {
          const progress = collectionProgress(row.phases);
          response.inFlight.push({
            character: row.key,
            status: row.status,
            origin: row.origin,
            root: row.root,
            attempt: row.attempt,
            startedAt: row.startedAt?.toISOString() ?? null,
            elapsedSeconds:
              row.startedAt === null
                ? null
                : Math.max(
                    0,
                    Math.floor(
                      (generatedAt.getTime() - row.startedAt.getTime()) / 1_000
                    )
                  ),
            retryAfterAt: row.retryAfterAt?.toISOString() ?? null,
            ...(progress.length > 0 ? { collectionProgress: progress } : {})
          });
          continue;
        }

        if (row.status === "complete" || row.status === "partial") {
          if (response.completed.length === completedLimit) {
            response.hasMoreCompleted = true;
            continue;
          }
          response.completed.push({
            character: row.key,
            state: row.status,
            origin: row.origin,
            root: row.root,
            limitationCode: row.limitationCode,
            parseLimitationCode: row.parseLimitationCode,
            completedAt: row.completedAt?.toISOString() ?? null,
            evidenceVersion: row.evidenceVersion
          });
          continue;
        }

        if (response.failed.length === failedLimit) {
          response.hasMoreFailed = true;
          continue;
        }
        response.failed.push({
          character: row.key,
          origin: row.origin,
          root: row.root,
          errorCode: row.errorCode,
          stoppedAt: row.completedAt?.toISOString() ?? null
        });
      }

      return collectionMonitorResponseSchema.parse(response);
    }
  };
}
