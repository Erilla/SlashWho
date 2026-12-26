import { isFresh, isSweepDue, type CharacterKey } from "@slashwho/domain";
import type { Pool } from "pg";
import { runCorrelationId } from "./correlation-id";
import { type RunRow, mapRun } from "./mappers";
import type {
  Repositories,
  DiscoveryRun,
  FingerprintReleaseReason,
  SearchReservationResult
} from "./repositories";
import { commitWithoutWaiting, one, withTransaction } from "./sql";
import {
  loadGroupRead,
  groupMemberFacts,
  createGroupReadRepository
} from "./group-reads";
import { lockRebuildShared, lockGroups } from "./character-connections";
import { lockFingerprintSweeps } from "./locks";
import { CAPPED_SWEEP_LIMITATION } from "./fingerprint-sweeps";
import { type SweepFacts, sweepProgress } from "./sweep-progress";
import { suppressionActive } from "./suppression-sql";

export const activeRunSql = "('queued', 'running', 'retrying')";

async function requireUpdated(
  client: Pool,
  text: string,
  values: unknown[]
): Promise<void> {
  const result = await client.query(text, values);
  if (result.rowCount !== 1) throw new Error("discovery_run_not_found");
}

const VISITOR_STARTS: readonly unknown[] = ["search", "page"];

export function createDiscoveryRunRepositories(
  pool: Pool
): Pick<Repositories, "searchReservations" | "runs"> {
  return {
    searchReservations: {
      async checkAllowance(input) {
        const row = one(
          await pool.query<{ count: string; retry_at: Date | null }>(
            `SELECT count(*)::text AS count, min(expires_at) AS retry_at FROM rate_limit_events WHERE caller_bucket_hash = $1 AND expires_at > $2`,
            [input.callerBucketHash, input.at]
          )
        );
        return {
          allowed: Number(row.count) < input.limit,
          retryAt: row.retry_at
        };
      },
      async reserve(input) {
        if (!Number.isInteger(input.limit) || input.limit < 1) {
          throw new RangeError("rate_limit_out_of_range");
        }
        if (input.expiresAt <= input.at) {
          throw new RangeError("rate_limit_expiry_out_of_range");
        }

        const cheap = await createGroupReadRepository(pool).read(
          input.key,
          input.at
        );
        const fresh = (runs: readonly DiscoveryRun[]) =>
          !input.ignoreFreshness &&
          isFresh(
            runs.flatMap((run) =>
              run.status === "complete" && run.completedAt
                ? [run.completedAt]
                : []
            ),
            input.at,
            (input.at.getTime() - input.freshnessCutoff.getTime()) / 3_600_000
          );
        if (cheap) {
          const facts = groupMemberFacts(cheap, input.key);
          if (fresh(facts.runs)) return { kind: "fresh" };
          if (
            input.sweepDue &&
            !isSweepDue(
              facts.sweepStates,
              facts.runs,
              input.sweepDue.cadenceCutoff,
              input.sweepDue.maxFailures
            )
          )
            return { kind: "not_due" };
        }
        return withTransaction(pool, async (client) => {
          await client.query("SET LOCAL lock_timeout = '5s'");
          // The page that asked will now follow a run something else started.
          // The start stays as it was, so the first such page is kept beside
          // it (#881). It need not wait for the disk: a crash that forgets it
          // leaves one run reading as joined by nobody.
          const join = async (
            run: DiscoveryRun
          ): Promise<SearchReservationResult> => {
            if (
              VISITOR_STARTS.includes(input.startedFrom) &&
              !VISITOR_STARTS.includes(run.startedFrom)
            )
              await client.query(
                `UPDATE discovery_runs
                 SET joined_from = $2, joined_at = now()
                 WHERE id = $1 AND joined_from IS NULL
                 RETURNING ${commitWithoutWaiting}`,
                [run.id, input.startedFrom]
              );
            return { kind: "active", run };
          };
          await lockRebuildShared(client);
          const rootLock = `root:${input.key.region}:${input.key.realm}:${input.key.name}`;
          await client.query(
            `SELECT pg_advisory_xact_lock(lock_id)
             FROM (
               SELECT DISTINCT hashtextextended(value, 0) AS lock_id
               FROM unnest($1::text[]) AS value
               ORDER BY lock_id
             ) locks`,
            [[`bucket:${input.callerBucketHash}`, rootLock]]
          );

          const suppression = await client.query(
            `SELECT 1 WHERE ${suppressionActive(
              { region: "$1::text", realm: "$2::text", name: "$3::text" },
              "$4::timestamptz"
            )}`,
            [input.key.region, input.key.realm, input.key.name, input.at]
          );
          if (suppression.rowCount === 1) {
            return { kind: "suppressed" };
          }

          if (input.sweepDue) await lockFingerprintSweeps(client);
          await lockGroups(client);
          const group = await loadGroupRead(client, input.key, input.at);
          if (group) {
            const facts = groupMemberFacts(group, input.key);
            if (fresh(facts.runs)) return { kind: "fresh" };
            if (
              input.sweepDue &&
              !isSweepDue(
                facts.sweepStates,
                facts.runs,
                input.sweepDue.cadenceCutoff,
                input.sweepDue.maxFailures
              )
            )
              return { kind: "not_due" };
            for (const run of facts.runs) {
              if (!["queued", "running", "retrying"].includes(run.status))
                continue;
              const active = await client.query<RunRow>(
                `SELECT * FROM discovery_runs WHERE id = $1 FOR UPDATE`,
                [run.id]
              );
              if (active.rows[0]) {
                const lockedRun = mapRun(active.rows[0]);
                if (fresh([lockedRun])) return { kind: "fresh" };
                if (
                  ["queued", "running", "retrying"].includes(lockedRun.status)
                )
                  return join(lockedRun);
              }
            }
          }

          const current = await client.query<{ id: string }>(
            `SELECT snapshot.id
             FROM snapshots snapshot
             JOIN characters root ON root.id = snapshot.root_character_id
             JOIN discovery_runs run ON run.id = snapshot.discovery_run_id
             WHERE root.region = $1 AND root.realm_slug = $2
               AND root.normalized_name = $3
               AND run.status = 'complete'
               AND run.completed_at > $4
             ORDER BY snapshot.refreshed_at DESC, snapshot.id DESC
             LIMIT 1`,
            [
              input.key.region,
              input.key.realm,
              input.key.name,
              input.freshnessCutoff
            ]
          );
          if (current.rowCount === 1 && !input.ignoreFreshness && !group) {
            return { kind: "fresh" };
          }

          if (current.rowCount === 0) {
            const negative = await client.query(
              `SELECT 1 FROM negative_character_cache
               WHERE region = $1 AND realm_slug = $2 AND normalized_name = $3
                 AND expires_at > $4
               LIMIT 1`,
              [input.key.region, input.key.realm, input.key.name, input.at]
            );
            if (negative.rowCount === 1) {
              return { kind: "negative" };
            }
          }

          const active = await client.query<RunRow>(
            `SELECT * FROM discovery_runs
             WHERE root_region = $1
               AND root_realm_slug = $2
               AND root_normalized_name = $3
               AND status IN ${activeRunSql}
             FOR UPDATE`,
            [input.key.region, input.key.realm, input.key.name]
          );
          if (active.rows[0]) {
            return join(mapRun(active.rows[0]));
          }

          const usage = await client.query<{
            count: string;
            retry_at: Date | null;
          }>(
            `SELECT count(*)::text AS count, min(expires_at) AS retry_at
             FROM rate_limit_events
             WHERE caller_bucket_hash = $1 AND expires_at > $2`,
            [input.callerBucketHash, input.at]
          );
          if (Number(one(usage).count) >= input.limit) {
            const retryAt = one(usage).retry_at;
            if (!retryAt) throw new Error("rate_limit_retry_missing");
            return { kind: "rate_limited", retryAt };
          }

          const runResult = await client.query<RunRow>(
            `INSERT INTO discovery_runs
              (root_region, root_realm_slug, root_normalized_name, caller_class,
               correlation_id, started_from)
             VALUES ($1, $2, $3, $4, $5, $6)
             RETURNING *`,
            [
              input.key.region,
              input.key.realm,
              input.key.name,
              input.callerClass,
              runCorrelationId(input.correlationId),
              input.startedFrom ?? null
            ]
          );
          const run = mapRun(one(runResult));
          await client.query(
            `INSERT INTO rate_limit_events
              (caller_bucket_hash, discovery_run_id, expires_at)
             VALUES ($1, $2, $3)`,
            [input.callerBucketHash, run.id, input.expiresAt]
          );
          return { kind: "reserved", run };
        });
      },

      async cancel(runId) {
        return withTransaction(pool, async (client) => {
          const failure = await client.query(
            `UPDATE discovery_runs
             SET status = 'failed', error_code = 'search_failed',
                 completed_at = now(), next_retry_at = NULL
             WHERE id = $1 AND status = 'queued'
             RETURNING id`,
            [runId]
          );
          if (failure.rowCount !== 1) {
            throw new Error("search_reservation_not_cancellable");
          }
          const charge = await client.query(
            "DELETE FROM rate_limit_events WHERE discovery_run_id = $1",
            [runId]
          );
          if (charge.rowCount !== 1) {
            throw new Error("search_reservation_charge_missing");
          }
        });
      },

      async listPending(limit = 100) {
        if (!Number.isInteger(limit) || limit < 1 || limit > 1_000) {
          throw new RangeError("pending_dispatch_limit_out_of_range");
        }
        const result = await pool.query<{
          id: string;
          root_region: CharacterKey["region"];
          root_realm_slug: string;
          root_normalized_name: string;
        }>(
          `SELECT id, root_region, root_realm_slug, root_normalized_name
           FROM discovery_runs
           WHERE status = 'queued' AND queue_job_id IS NULL
           ORDER BY created_at, id
           LIMIT $1`,
          [limit]
        );
        return result.rows.map((row) => ({
          runId: row.id,
          key: {
            region: row.root_region,
            realm: row.root_realm_slug,
            name: row.root_normalized_name
          }
        }));
      },

      async markEnqueued(runId, queueJobId) {
        const result = await pool.query(
          `UPDATE discovery_runs
           SET queue_job_id = $2
           WHERE id = $1
             AND (queue_job_id IS NULL OR queue_job_id = $2)`,
          [runId, queueJobId]
        );
        if (result.rowCount !== 1) {
          throw new Error("search_reservation_not_found");
        }
      }
    },

    runs: {
      async createOrReuse(key, caller) {
        const result = await pool.query<RunRow>(
          `INSERT INTO discovery_runs
            (root_region, root_realm_slug, root_normalized_name, caller_class)
           VALUES ($1, $2, $3, $4)
           ON CONFLICT (root_region, root_realm_slug, root_normalized_name)
             WHERE status IN ${activeRunSql}
           DO UPDATE SET root_normalized_name = EXCLUDED.root_normalized_name
           RETURNING *`,
          [key.region, key.realm, key.name, caller]
        );
        return mapRun(one(result));
      },

      async claim(id, attempt) {
        const result = await pool.query<RunRow>(
          `UPDATE discovery_runs
           SET status = 'running', attempt = $2,
               started_at = COALESCE(started_at, now()),
               next_retry_at = NULL
           WHERE id = $1
             AND attempt < $2
             AND status IN ${activeRunSql}
           RETURNING *`,
          [id, attempt]
        );
        return result.rows[0] ? mapRun(result.rows[0]) : null;
      },

      async markRetrying(id, attempt, nextRetryAt) {
        await requireUpdated(
          pool,
          `UPDATE discovery_runs
           SET status = 'retrying', attempt = $2, next_retry_at = $3
           WHERE id = $1 AND status IN ${activeRunSql}`,
          [id, attempt, nextRetryAt]
        );
      },

      async completeWithLiveSweepSnapshot(id, snapshotId) {
        // The snapshot must be the one this root's sweep cursor is still
        // extending, mirroring what `getResumeState` treats as a live chain.
        await requireUpdated(
          pool,
          `UPDATE discovery_runs
           SET status = 'complete', snapshot_id = $2,
               completed_at = COALESCE(completed_at, now()),
               next_retry_at = NULL, error_code = NULL
           WHERE id = $1
             AND (
               (status = 'complete' AND snapshot_id = $2)
               OR (
                 status IN ${activeRunSql}
                 AND EXISTS (
                   SELECT 1 FROM fingerprint_sweep_states state
                   WHERE state.region = discovery_runs.root_region
                     AND state.realm_slug = discovery_runs.root_realm_slug
                     AND state.normalized_name =
                       discovery_runs.root_normalized_name
                     AND state.resume_after IS NOT NULL
                     AND state.resume_snapshot_id = $2
                 )
               )
             )`,
          [id, snapshotId]
        );
      },

      async fail(id, code) {
        await requireUpdated(
          pool,
          `UPDATE discovery_runs
           SET status = 'failed', error_code = $2, completed_at = now(),
               next_retry_at = NULL
           WHERE id = $1 AND status IN ${activeRunSql}`,
          [id, code]
        );
      },

      async recordGuildReadsDropped(id, count) {
        if (!Number.isInteger(count) || count < 0) {
          throw new RangeError("guild_reads_dropped_out_of_range");
        }
        await requireUpdated(
          pool,
          "UPDATE discovery_runs SET guild_reads_dropped = $2 WHERE id = $1",
          [id, count]
        );
      },

      async markCompletionSeen(id) {
        // Need not wait for the disk: a crash that forgets it leaves the run
        // reading as never seen, one visit missing from a measurement.
        await pool.query(
          `UPDATE discovery_runs SET completion_seen_at = now()
           WHERE id = $1 AND completion_seen_at IS NULL
             AND status IN ('complete', 'failed')
           RETURNING ${commitWithoutWaiting}`,
          [id]
        );
      },

      async find(id) {
        const result = await pool.query<RunRow>(
          "SELECT * FROM discovery_runs WHERE id = $1",
          [id]
        );
        return result.rows[0] ? mapRun(result.rows[0]) : null;
      },

      async findActive(key) {
        const result = await pool.query<RunRow>(
          `SELECT * FROM discovery_runs
           WHERE root_region = $1
             AND root_realm_slug = $2
             AND root_normalized_name = $3
             AND status IN ${activeRunSql}`,
          [key.region, key.realm, key.name]
        );
        return result.rows[0] ? mapRun(result.rows[0]) : null;
      },

      async findActiveMany(keys) {
        if (keys.length === 0) return [];
        const result = await pool.query<RunRow>(
          `SELECT * FROM discovery_runs
           WHERE (root_region, root_realm_slug, root_normalized_name) IN (
             SELECT * FROM unnest($1::text[], $2::text[], $3::text[])
           )
             AND status IN ${activeRunSql}`,
          [
            keys.map((key) => key.region),
            keys.map((key) => key.realm),
            keys.map((key) => key.name)
          ]
        );
        return result.rows.map(mapRun);
      },

      async listRecent(limit) {
        // One statement, so a chain that moves between two reads cannot be
        // shown in a state it was never in. Every lateral is keyed by the
        // run's root as well as its id: admissions are indexed by root only.
        //
        // `cycles` is why the latest reservation was released, and what the
        // run's own cycles add up to. Rows without a reservation do not count:
        // a failed continuation queues its next admission, unreserved, straight
        // after the release.
        //
        // The budget count runs only for a run whose next cycle is waiting. It
        // is the sum admission makes, in `admitFingerprintWaitingRun`.
        const result = await pool.query<
          RunRow &
            SweepFacts & {
              fingerprint_release_reason: FingerprintReleaseReason | null;
            }
        >(
          `WITH recent AS (
             SELECT * FROM discovery_runs
             ORDER BY created_at DESC, id DESC
             LIMIT $1
           )
           SELECT recent.*, now() AS read_at,
                  cycles.release_reason AS fingerprint_release_reason,
                  cycles.published AS published_cycles,
                  cycles.charged AS charged_requests,
                  cycles.last_limitation AS last_published_limitation,
                  latest.status AS admission_status,
                  latest.consumed_at AS admission_consumed_at,
                  latest.requested_at AS admission_requested_at,
                  latest.admitted_at AS reservation_admitted_at,
                  latest.expires_at AS reservation_expires_at,
                  latest.released_at AS reservation_released_at,
                  live.continuation_failures AS live_cursor_failures,
                  CASE WHEN latest.status = 'waiting'
                    THEN latest.request_cap + (
                      SELECT count(*) FROM fingerprint_sweep_request_events
                      WHERE requested_at > now() - interval '1 hour'
                    ) + (
                      SELECT coalesce(sum(request_cap - used_count), 0)
                      FROM fingerprint_sweep_reservations
                      WHERE released_at IS NULL AND expires_at > now()
                    ) > latest.hourly_budget
                  END AS over_budget,
                  CASE WHEN recent.sweep_sealed_at IS NULL
                    AND cycles.last_limitation = $2
                    THEN EXISTS (
                      SELECT 1 FROM fingerprint_sweep_admissions newer
                      JOIN fingerprint_sweep_reservations reservation
                        ON reservation.admission_id = newer.id
                      WHERE newer.region = recent.root_region
                        AND newer.realm_slug = recent.root_realm_slug
                        AND newer.normalized_name = recent.root_normalized_name
                        AND newer.discovery_run_id <> recent.id
                        AND reservation.published
                        AND reservation.finished_at > cycles.last_published_at
                    )
                  END AS newer_sweep_published
           FROM recent
           CROSS JOIN LATERAL (
             SELECT count(*) FILTER (WHERE reservation.published)::integer
                      AS published,
                    sum(reservation.used_count)::integer AS charged,
                    max(reservation.finished_at)
                      FILTER (WHERE reservation.published)
                      AS last_published_at,
                    (array_agg(reservation.limitation_code
                       ORDER BY admission.queue_order DESC)
                       FILTER (WHERE reservation.published))[1]
                      AS last_limitation,
                    (array_agg(reservation.release_reason
                       ORDER BY admission.queue_order DESC))[1]
                      AS release_reason
             FROM fingerprint_sweep_admissions admission
             JOIN fingerprint_sweep_reservations reservation
               ON reservation.admission_id = admission.id
             WHERE admission.region = recent.root_region
               AND admission.realm_slug = recent.root_realm_slug
               AND admission.normalized_name = recent.root_normalized_name
               AND admission.discovery_run_id = recent.id
           ) cycles
           LEFT JOIN LATERAL (
             SELECT admission.status, admission.consumed_at,
                    admission.requested_at, admission.request_cap,
                    admission.hourly_budget, reservation.admitted_at,
                    reservation.expires_at, reservation.released_at
             FROM fingerprint_sweep_admissions admission
             LEFT JOIN fingerprint_sweep_reservations reservation
               ON reservation.admission_id = admission.id
             WHERE admission.region = recent.root_region
               AND admission.realm_slug = recent.root_realm_slug
               AND admission.normalized_name = recent.root_normalized_name
               AND admission.discovery_run_id = recent.id
             ORDER BY admission.queue_order DESC
             LIMIT 1
           ) latest ON true
           LEFT JOIN LATERAL (
             SELECT state.continuation_failures
             FROM fingerprint_sweep_states state
             JOIN snapshots snapshot ON snapshot.id = state.resume_snapshot_id
             WHERE state.region = recent.root_region
               AND state.realm_slug = recent.root_realm_slug
               AND state.normalized_name = recent.root_normalized_name
               AND state.resume_after IS NOT NULL
               AND snapshot.discovery_run_id = recent.id
           ) live ON true
           ORDER BY recent.created_at DESC, recent.id DESC`,
          [limit, CAPPED_SWEEP_LIMITATION]
        );
        return result.rows.map((row) => ({
          ...mapRun(row),
          fingerprintReleaseReason: row.fingerprint_release_reason,
          sweep: sweepProgress(row)
        }));
      }
    }
  };
}
