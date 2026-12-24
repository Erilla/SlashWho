import {
  collectionProgress,
  measuredRepositories,
  type MeasurementScope
} from "@slashwho/application";
import {
  collectionMonitorCompletedPageSize,
  collectionMonitorResponseSchema,
  type CollectionMonitorResponse
} from "@slashwho/contracts";
import type { EvidenceRepository, Repositories } from "@slashwho/database";

/** How many discovery runs the monitor shows; the table is newest first. */
export const monitorDiscoveryRunLimit = 50;

const activeStatuses = new Set(["queued", "running", "retrying"]);

export type CollectionMonitorService = Readonly<{
  /** `scope` charges both list queries to the request's `db*` totals. */
  list(
    options?: { completedLimit?: number },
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
      { completedLimit = collectionMonitorCompletedPageSize } = {},
      scope
    ) {
      const { evidence, runs } = scope
        ? measuredRepositories(repositories, scope)
        : repositories;
      const generatedAt = clock();
      // One row past the limit says whether older completed runs remain.
      const [rows, discoveryRuns] = await Promise.all([
        evidence.listForMonitor({
          completedLimit: completedLimit + 1
        }),
        runs.listRecent(monitorDiscoveryRunLimit)
      ]);
      const hasActiveRuns =
        rows.some((row) => activeStatuses.has(row.status)) ||
        discoveryRuns.some((run) => activeStatuses.has(run.status));
      const response: CollectionMonitorResponse = {
        generatedAt: generatedAt.toISOString(),
        hasActiveRuns,
        inFlight: [],
        completed: [],
        hasMoreCompleted: false,
        failed: [],
        // The run id, queue job and snapshot stay server-side.
        discoveryRuns: discoveryRuns.map((run) => ({
          character: run.rootKey,
          status: run.status,
          attempt: run.attempt,
          requestedAt: run.createdAt.toISOString(),
          startedAt: run.startedAt?.toISOString() ?? null,
          completedAt: run.completedAt?.toISOString() ?? null,
          errorCode: run.errorCode,
          fingerprintReleaseReason: run.fingerprintReleaseReason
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
