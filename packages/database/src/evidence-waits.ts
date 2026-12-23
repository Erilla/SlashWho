import type { Pool } from "pg";

/** A run waiting for the hourly Warcraft Logs allowance, and until when. */
export type EvidenceRunWait = Readonly<{
  runId: string;
  /**
   * When its queued retry may start, on the database clock. Null when the
   * queue holds no retry for it, so no time is known. It can have passed: the
   * retry is then waiting for a free worker.
   */
  retryAt: Date | null;
}>;

export interface EvidenceWaitRepository {
  /** Those of `runIds` that are waiting for the allowance. */
  allowanceWaits(
    runIds: readonly string[]
  ): Promise<readonly EvidenceRunWait[]>;
}

/**
 * Reads when deferred evidence runs may start again (#853). A points-budget
 * refusal records only its code on the run: the time is pg-boss's, whose
 * `start_after` is what decides when the job can be claimed. Reading it there
 * leaves nothing to keep in step or to clear.
 *
 * pg-boss 12.27.0 private schema contract, pinned by the queue integration
 * tests.
 */
export function createEvidenceWaitRepository(
  pool: Pool
): EvidenceWaitRepository {
  return {
    async allowanceWaits(runIds) {
      if (runIds.length === 0) return [];
      const result = await pool.query<{ id: string; retry_at: Date | null }>(
        `SELECT runs.id, job.start_after AS retry_at
           FROM character_evidence_runs runs
           LEFT JOIN pgboss.job job
             ON job.name = 'collect-character-evidence'
            AND job.id = CASE
                  WHEN runs.queue_job_id ~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
                  THEN runs.queue_job_id::uuid
                END
            AND job.state = 'retry'
          WHERE runs.id = ANY($1::uuid[])
            AND runs.status IN ('queued', 'running', 'retrying')
            AND runs.limitation_code = 'points_budget_low'`,
        [runIds]
      );
      return result.rows.map((row) => ({
        runId: row.id,
        retryAt: row.retry_at
      }));
    }
  };
}
