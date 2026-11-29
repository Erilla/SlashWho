import {
  COUNTING_LINKS_FROM,
  COUNTING_LINKS_WITH_STRENGTH,
  LINKS_VALID_UNTIL
} from "./counting-links";
import type { Pool, PoolClient } from "pg";
import {
  assignGroupIds,
  DISCOVERY_SOURCES,
  canonicalCharacterId,
  type CharacterConnectionErrorCode,
  components,
  familyOf,
  type CharacterKey,
  type ConnectionFamily,
  type ObservationSource
} from "@slashwho/domain";
import { REBUILD_SQL } from "./character-groups-backfill-sql";
import type {
  CharacterConnectionRepository,
  CharacterGroupMerge,
  FamilyObservationWrite,
  Repositories
} from "./repositories";
import { lockRoot } from "./locks";
import { withTransaction } from "./sql";

/** Taken shared by every writer of the group tables; exclusive by the rebuild. */
export async function lockRebuildShared(client: PoolClient): Promise<void> {
  await client.query(
    "SELECT pg_advisory_xact_lock_shared(hashtextextended($1, 0))",
    ["character-groups-rebuild"]
  );
}

export async function lockRebuildExclusive(client: PoolClient): Promise<void> {
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
    "character-groups-rebuild"
  ]);
}

/** Serialises every group recompute. Taken after any root lock, never before. */
export async function lockGroups(client: PoolClient): Promise<void> {
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
    "character-groups"
  ]);
}

const LOCK_TIMEOUT = "5s";

/** A thrown code, typed so it stays one `characterGroupsErrorCode` logs. */
function connectionError(code: CharacterConnectionErrorCode): string {
  return code;
}

/**
 * One recompute transaction: the lock timeout, then the rebuild lock shared,
 * then the groups lock. Every recompute goes through here, so none can wait
 * behind a rebuild without limit, holding its job slot.
 */
function withGroupsTransaction<T>(
  pool: Pool,
  work: (client: PoolClient) => Promise<T>
): Promise<T> {
  return withTransaction(pool, async (client) => {
    await client.query(`SET LOCAL lock_timeout = '${LOCK_TIMEOUT}'`);
    await lockRebuildShared(client);
    await lockGroups(client);
    return work(client);
  });
}

/** Every source discovery can attribute a link to. */
const ALL_OBSERVATION_SOURCES = DISCOVERY_SOURCES.filter(
  (source): source is ObservationSource => source !== "input"
);

/**
 * The sources a `family`-family `replaced` retraction may remove, derived
 * from `familyOf` so a new Raider.IO source can't be missed here.
 */
function sourcesForFamily(
  family: ConnectionFamily
): readonly ObservationSource[] {
  return ALL_OBSERVATION_SOURCES.filter(
    (source) => familyOf(source) === family
  );
}

export function createCharacterConnectionRepositories(
  pool: Pool
): Pick<Repositories, "characterConnections"> {
  const characterConnections: CharacterConnectionRepository = {
    async writeObservations(input) {
      return withTransaction(pool, async (client) => {
        await client.query(`SET LOCAL lock_timeout = '${LOCK_TIMEOUT}'`);
        await lockRebuildShared(client);
        await lockRoot(client, input.observerKey);

        // `run_started_at` is resolved in SQL and carried as text from here
        // on, never round-tripped through a JS `Date`: a `Date` only holds
        // millisecond precision, but `discovery_runs.started_at` and
        // `character_connections.observed_at` are both timestamptz
        // (microsecond precision, matching the backfill), and the
        // marker/ledger/retraction comparisons below need that full
        // precision to order writes correctly.
        const run = await client.query<{
          run_started_at: string;
          root_region: string;
          root_realm_slug: string;
          root_normalized_name: string;
        }>(
          `SELECT COALESCE(started_at, created_at)::text AS run_started_at,
                  root_region, root_realm_slug, root_normalized_name
             FROM discovery_runs WHERE id = $1`,
          [input.runId]
        );
        const runRow = run.rows[0];
        if (!runRow)
          throw new Error(connectionError("character_connections_run_missing"));
        const runStartedAt = runRow.run_started_at;

        const runRootId = canonicalCharacterId({
          region: runRow.root_region as CharacterKey["region"],
          realm: runRow.root_realm_slug,
          name: runRow.root_normalized_name
        });
        if (runRootId !== canonicalCharacterId(input.observerKey)) {
          throw new Error(
            connectionError("character_connections_run_root_mismatch")
          );
        }

        const ids = await characterIds(client, [
          input.observerKey,
          ...input.families.flatMap((family) =>
            family.observed.map((item) => item.key)
          )
        ]);
        const observerId = ids.get(canonicalCharacterId(input.observerKey));
        if (!observerId)
          throw new Error(
            connectionError("character_connections_observer_missing")
          );

        const changed = new Set<string>();
        let unknownCharacters = 0;

        for (const family of input.families) {
          // An observer's markers and observed rows are only ever written
          // under that observer's root lock (held above) or the exclusive
          // rebuild lock, so no concurrent writer for this observer can be
          // racing this comparison: the marker this reads is either
          // committed and stable, or not our concern yet.
          const marker = await client.query<{ blocked: boolean }>(
            `SELECT run_started_at > $3::timestamptz AS blocked
               FROM character_connection_writes
              WHERE observer_character_id = $1 AND family = $2`,
            [observerId, family.family, runStartedAt]
          );
          const blockedByNewer = marker.rows[0]?.blocked === true;
          if (blockedByNewer) {
            await logWrite(
              client,
              input.runId,
              family,
              observerId,
              "blocked",
              "blocked_by_newer",
              runStartedAt
            );
            continue;
          }

          // A sweep chain's cycles and seal share cycle 1's run id, and only
          // the cycle that hit a 404'd historical guild knows it skipped one.
          // A seal after such a cycle read less than a full match, so it adds
          // without retracting.
          let decision = family.decision;
          let reason = family.reason;
          if (family.family === "fingerprint" && decision === "replaced") {
            const skipped = await client.query(
              `SELECT 1 FROM character_connection_write_log
                WHERE run_id = $1 AND observer_character_id = $2
                  AND family = 'fingerprint' AND reason = 'skipped_guild'
                LIMIT 1`,
              [input.runId, observerId]
            );
            if (skipped.rows.length > 0) {
              decision = "added_only";
              reason = "skipped_guild";
            }
          }

          for (const item of family.observed) {
            if (familyOf(item.source) !== family.family)
              throw new Error(
                connectionError("character_connections_family_mismatch")
              );
            const otherId = ids.get(canonicalCharacterId(item.key));
            if (!otherId) {
              unknownCharacters += 1;
              continue;
            }
            if (otherId === observerId) continue;

            // The winning `discovery_run_id` on a re-observed pair is
            // whichever write carried the newest `observed_at`, so it may
            // name an earlier run than the latest writer if that writer
            // only renewed an already-newer row. Retraction below stays
            // safe with this because it also requires
            // `observed_at < run_started_at`: a row can only be retracted
            // by a run whose start is after the row's own `observed_at`,
            // whichever run's id is currently attached to it.
            const inserted = await client.query<{ created: boolean }>(
              `INSERT INTO character_connections
                 (character_low_id, character_high_id, kind, source,
                  observed_from_character_id, discovery_run_id, observed_at)
               VALUES (LEAST($1::uuid, $2::uuid), GREATEST($1::uuid, $2::uuid),
                       'observed', $3, $1, $4, now())
               ON CONFLICT (character_low_id, character_high_id, source, observed_from_character_id)
                 WHERE kind = 'observed'
               DO UPDATE SET
                 observed_at = GREATEST(character_connections.observed_at, EXCLUDED.observed_at),
                 discovery_run_id = CASE
                   WHEN EXCLUDED.observed_at >= character_connections.observed_at
                   THEN EXCLUDED.discovery_run_id
                   ELSE character_connections.discovery_run_id
                 END
               RETURNING (xmax = 0) AS created`,
              [observerId, otherId, item.source, input.runId]
            );
            if (inserted.rows[0]?.created) {
              changed.add(observerId);
              changed.add(otherId);
            }
          }

          if (decision === "replaced") {
            const sources = sourcesForFamily(family.family);
            const removed = await client.query<{
              low: string;
              high: string;
            }>(
              `DELETE FROM character_connections
               WHERE kind = 'observed'
                 AND observed_from_character_id = $1
                 AND source = ANY($2::text[])
                 AND discovery_run_id <> $3
                 AND observed_at < $4::timestamptz
               RETURNING character_low_id AS low, character_high_id AS high`,
              [observerId, sources, input.runId, runStartedAt]
            );
            for (const row of removed.rows) {
              changed.add(row.low);
              changed.add(row.high);
            }
          }

          // The `GREATEST` and the matching `CASE` never take effect: the
          // block check above, under the same root lock, already skipped any
          // write older than the marker. They stay as a guard, so the marker
          // can never move backwards even if that check changes.
          await client.query(
            `INSERT INTO character_connection_writes
               (observer_character_id, family, run_id, run_started_at)
             VALUES ($1, $2, $3, $4::timestamptz)
             ON CONFLICT (observer_character_id, family) DO UPDATE SET
               run_id = CASE
                 WHEN EXCLUDED.run_started_at >= character_connection_writes.run_started_at
                 THEN EXCLUDED.run_id
                 ELSE character_connection_writes.run_id
               END,
               run_started_at = GREATEST(
                 character_connection_writes.run_started_at,
                 EXCLUDED.run_started_at
               )`,
            [observerId, family.family, input.runId, runStartedAt]
          );

          await logWrite(
            client,
            input.runId,
            family,
            observerId,
            decision,
            reason,
            runStartedAt
          );
        }

        changed.add(observerId);
        return { changedCharacterIds: [...changed].sort(), unknownCharacters };
      });
    },
    async recomputeGroupsOf(seedIds) {
      const done = new Set<string>();
      let mergedGroups = 0;
      let rejoins = 0;
      const merges: CharacterGroupMerge[] = [];
      for (const seed of seedIds) {
        if (done.has(seed)) continue;
        const recomputed = await withGroupsTransaction(pool, (client) =>
          recomputeComponent(client, seed)
        );
        mergedGroups += recomputed.mergedGroups;
        rejoins += recomputed.rejoins;
        merges.push(...recomputed.merges);
        for (const id of recomputed.members) done.add(id);
      }
      return {
        mergedGroups,
        rejoins,
        ...(merges.length ? { merges } : {})
      };
    },

    async expiryPass({ budgetMs }) {
      const startedAt = Date.now();
      let groupsRecomputed = 0;
      let mergedGroups = 0;
      let rejoins = 0;
      const merges: CharacterGroupMerge[] = [];
      while (Date.now() - startedAt < budgetMs) {
        const step = await withGroupsTransaction(pool, async (client) => {
          // Chosen inside the transaction, never prefetched: an overlapping
          // pass may have recomputed the group a moment ago.
          const due = await client.query<{ id: string; seed: string | null }>(
            `SELECT g.id, (SELECT character_id FROM character_group_members
                           WHERE group_id = g.id ORDER BY character_id LIMIT 1) AS seed
             FROM character_groups g
             WHERE g.links_valid_until <= now()
             ORDER BY g.links_valid_until, g.id LIMIT 1`
          );
          const group = due.rows[0];
          if (!group) return null;
          if (!group.seed) {
            await client.query(`DELETE FROM character_groups WHERE id = $1`, [
              group.id
            ]);
            return { mergedGroups: 0, rejoins: 0, merges: [] };
          }
          return recomputeComponent(client, group.seed);
        });
        if (!step) break;
        groupsRecomputed += 1;
        mergedGroups += step.mergedGroups;
        rejoins += step.rejoins;
        merges.push(...step.merges);
      }
      return {
        groupsRecomputed,
        mergedGroups,
        rejoins,
        ...(merges.length ? { merges } : {})
      };
    },

    async recomputePass({ budgetMs }) {
      const startedAt = Date.now();
      const withinBudget = () => Date.now() - startedAt < budgetMs;
      let groupsRecomputed = 0;
      let ungroupedAssigned = 0;
      let cyclesCompleted = 0;
      let mergedGroups = 0;
      let rejoins = 0;
      const merges: CharacterGroupMerge[] = [];
      // The start, as stored, of the cycle already in progress when this
      // pass first looked: null when there was none, undefined until then.
      let inheritedCycleStartedAt: string | null | undefined;
      const noteInherited = (cycleStartedAt: string | null) => {
        if (inheritedCycleStartedAt === undefined) {
          inheritedCycleStartedAt = cycleStartedAt;
        }
      };
      const result = () => ({
        groupsRecomputed,
        ungroupedAssigned,
        cycleCompleted: cyclesCompleted > 0,
        cyclesCompleted,
        mergedGroups,
        rejoins,
        ...(merges.length ? { merges } : {})
      });

      /**
       * Joins the running cycle, starting one when none is. Returns the
       * cursor, and the joined cycle's start unless this transaction started
       * it.
       */
      const joinCycle = async (client: PoolClient) => {
        const state = await client.query<{
          cursor_group_id: string | null;
          cycle_started_at: string;
          started_here: boolean;
        }>(
          `UPDATE character_groups_maintenance
           SET cycle_started_at = COALESCE(cycle_started_at, now())
           WHERE id = 1
           RETURNING cursor_group_id, cycle_started_at::text AS cycle_started_at,
                     cycle_started_at = now() AS started_here`
        );
        const row = state.rows[0];
        return {
          cursor: row?.cursor_group_id ?? null,
          joinedCycleStartedAt: row?.started_here
            ? null
            : (row?.cycle_started_at ?? null)
        };
      };

      /**
       * Assigns one ungrouped character to a group, in its own short
       * transaction. Returns false once none remain.
       */
      const assignNextUngrouped = async (): Promise<boolean> => {
        const assigned = await withGroupsTransaction(pool, async (client) => {
          const { joinedCycleStartedAt } = await joinCycle(client);
          const ungrouped = await firstUngrouped(client);
          const recomputed =
            ungrouped === null
              ? null
              : await recomputeComponent(client, ungrouped);
          const merged = recomputed?.mergedGroups ?? 0;
          rejoins += recomputed?.rejoins ?? 0;
          merges.push(...(recomputed?.merges ?? []));
          return { joinedCycleStartedAt, found: ungrouped !== null, merged };
        });
        noteInherited(assigned.joinedCycleStartedAt);
        mergedGroups += assigned.merged;
        return assigned.found;
      };

      // Ungrouped characters, handled once up front in their own short
      // transactions rather than re-scanned for on every group step below.
      while (withinBudget()) {
        if (!(await assignNextUngrouped())) break;
        ungroupedAssigned += 1;
      }

      for (;;) {
        if (!withinBudget()) return result();
        // Every step, the cycle's end included, runs in one transaction
        // under one hold of the groups lock. Ending the cycle in later
        // transactions let an overlapping pass (pg-boss retries the job at
        // its expiry while the first handler still runs) clear or restart
        // the cycle in between: the completion then recorded a NULL start,
        // or stamped complete a fresh cycle that had recomputed nothing.
        const step = await withGroupsTransaction(pool, async (client) => {
          const { cursor, joinedCycleStartedAt } = await joinCycle(client);
          const next = await client.query<{
            id: string;
            seed: string | null;
          }>(
            `SELECT g.id, (SELECT character_id FROM character_group_members WHERE group_id = g.id ORDER BY character_id LIMIT 1) AS seed
             FROM character_groups g WHERE $1::uuid IS NULL OR g.id > $1::uuid ORDER BY g.id LIMIT 1`,
            [cursor]
          );
          const group = next.rows[0];
          if (!group) {
            // The walk is past the last group. A character created since the
            // drain above still needs a group before the cycle may end. Its
            // new group may sort before the cursor, but it is stamped within
            // this cycle, so the cycle still covers it.
            const ungrouped = await firstUngrouped(client);
            if (ungrouped !== null) {
              const recomputed = await recomputeComponent(client, ungrouped);
              rejoins += recomputed.rejoins;
              merges.push(...recomputed.merges);
              return {
                kind: "ungrouped_assigned" as const,
                joinedCycleStartedAt,
                merged: recomputed.mergedGroups
              };
            }
            const completed = await client.query<{ started: string }>(
              `UPDATE character_groups_maintenance
               SET last_cycle_started_at = cycle_started_at, last_cycle_completed_at = now(),
                   cycle_started_at = NULL, cursor_group_id = NULL
               WHERE id = 1 AND cycle_started_at IS NOT NULL
               RETURNING last_cycle_started_at::text AS started`
            );
            return {
              kind: "cycle_ended" as const,
              joinedCycleStartedAt,
              completedCycleStartedAt: completed.rows[0]?.started ?? null
            };
          }
          if (!group.seed) {
            // An empty group has nothing to recompute: drop it and move on,
            // rather than leaving it to be skipped forever.
            await client.query(`DELETE FROM character_groups WHERE id = $1`, [
              group.id
            ]);
            await client.query(
              `UPDATE character_groups_maintenance SET cursor_group_id = $1 WHERE id = 1`,
              [group.id]
            );
            return {
              kind: "empty_group_deleted" as const,
              joinedCycleStartedAt
            };
          }
          const recomputed = await recomputeComponent(client, group.seed);
          rejoins += recomputed.rejoins;
          merges.push(...recomputed.merges);
          await client.query(
            `UPDATE character_groups_maintenance SET cursor_group_id = $1 WHERE id = 1`,
            [group.id]
          );
          return {
            kind: "group_recomputed" as const,
            joinedCycleStartedAt,
            merged: recomputed.mergedGroups
          };
        });

        noteInherited(step.joinedCycleStartedAt);
        if ("merged" in step) mergedGroups += step.merged;
        if (step.kind === "group_recomputed") groupsRecomputed += 1;
        if (step.kind === "ungrouped_assigned") ungroupedAssigned += 1;
        if (step.kind === "cycle_ended") {
          if (step.completedCycleStartedAt === null) return result();
          cyclesCompleted += 1;
          // A cycle that was already in progress when the pass began may
          // have started before a recent edit, so the pass carries on into a
          // new cycle while budget remains. Any other cycle began during this
          // pass, whether this pass or an overlapping one started it, so it
          // is already a full cover and there is no point walking again.
          // Stopping only at a cycle this pass started itself let two
          // overlapping passes each complete the other's cycle and start a
          // new one, until both ran out of budget.
          if (step.completedCycleStartedAt !== inheritedCycleStartedAt) {
            return result();
          }
        }
      }
    },

    async rebuild() {
      return withTransaction(pool, async (client) => {
        await lockRebuildExclusive(client);
        await lockGroups(client);
        // Rejected pairs together before and after, in this transaction: a
        // rebuild bypasses recomputeComponent, so it counts its own rejoins
        // (#903).
        const together = async () =>
          new Set(
            (
              await client.query<{ pair: string }>(
                `SELECT DISTINCT r.character_low_id || '|' || r.character_high_id AS pair
                 FROM character_connections r
                 JOIN character_group_members low ON low.character_id = r.character_low_id
                 JOIN character_group_members high ON high.character_id = r.character_high_id
                 WHERE r.kind = 'rejected' AND low.group_id = high.group_id`
              )
            ).rows.map((row) => row.pair)
          );
        const togetherBefore = await together();
        await client.query(
          `DELETE FROM character_connections WHERE kind = 'observed'`
        );
        await client.query(`DELETE FROM character_connection_writes`);
        await client.query(`DELETE FROM character_groups`);
        await client.query(REBUILD_SQL.pinLatest);
        await client.query(REBUILD_SQL.pinSwept);
        await client.query(REBUILD_SQL.raiderio);
        await client.query(REBUILD_SQL.fingerprint);
        await client.query(REBUILD_SQL.markerAndLedger);
        await client.query(REBUILD_SQL.groups);
        await client.query(REBUILD_SQL.linksValidUntil);
        const rejoins = [...(await together())].filter(
          (pair) => !togetherBefore.has(pair)
        ).length;
        const counts = await client.query<{
          observers: string;
          links: string;
          groups: string;
        }>(
          `SELECT (SELECT count(DISTINCT observer_character_id) FROM character_connection_writes)::text AS observers,
                  (SELECT count(*) FROM character_connections WHERE kind = 'observed')::text AS links,
                  (SELECT count(*) FROM character_groups)::text AS groups`
        );
        const row = counts.rows[0]!;
        return {
          observers: Number(row.observers),
          links: Number(row.links),
          groups: Number(row.groups),
          rejoins
        };
      });
    }
  };
  return { characterConnections };
}

/** The first character with no group, or null when every one has a group. */
async function firstUngrouped(client: PoolClient): Promise<string | null> {
  const ungrouped = await client.query<{ id: string }>(
    `SELECT c.id FROM characters c LEFT JOIN character_group_members m ON m.character_id = c.id
     WHERE m.character_id IS NULL ORDER BY c.id LIMIT 1`
  );
  return ungrouped.rows[0]?.id ?? null;
}

/**
 * Recompute the component containing `seed`, iterating to closure: BFS over
 * counting links, plus (whenever a node is visited) every other member of
 * that node's *current* group, repeated until nothing new turns up. A link
 * whose own recompute hasn't run yet (or crashed) can leave a node grouped
 * with another node it has no direct counting-link path to; pulling in that
 * old group's members once and stopping there, without continuing the walk
 * from them, dropped exactly that link and stamped a slice of a still-live
 * component as though it were closed. Only once the node set stops growing
 * does `components` run, over every link collected among them. Returns
 * every character visited, and how many merges it made (see `countMerges`).
 */
export async function recomputeComponent(
  client: PoolClient,
  seed: string
): Promise<{
  members: string[];
  mergedGroups: number;
  merges: CharacterGroupMerge[];
  /** Rejected pairs this recompute put back in one group (#903). */
  rejoins: number;
}> {
  const nodes = new Set<string>([seed]);
  const links: { a: string; b: string }[] = [];
  let frontier = [seed];
  while (frontier.length > 0) {
    const next = new Set<string>();

    const edges = await client.query<{ a: string; b: string }>(
      COUNTING_LINKS_FROM,
      [frontier]
    );
    for (const edge of edges.rows) {
      links.push(edge);
      for (const id of [edge.a, edge.b]) {
        if (!nodes.has(id)) next.add(id);
      }
    }

    // Every other member of a visited node's *current* group: closure over
    // group co-membership too, so a link whose own recompute is still
    // pending is still reached from here, in the next round of this loop.
    const groupmates = await client.query<{ character_id: string }>(
      `SELECT character_id FROM character_group_members
       WHERE group_id IN (SELECT group_id FROM character_group_members WHERE character_id = ANY($1))`,
      [frontier]
    );
    for (const row of groupmates.rows) {
      if (!nodes.has(row.character_id)) next.add(row.character_id);
    }

    for (const id of next) nodes.add(id);
    frontier = [...next];
  }
  const membershipRows = await client.query<{
    character_id: string;
    group_id: string;
  }>(
    `SELECT character_id, group_id FROM character_group_members WHERE character_id = ANY($1)`,
    [[...nodes]]
  );
  const parts = components(
    nodes,
    links.filter((link) => nodes.has(link.a) && nodes.has(link.b))
  );
  const membership = new Map(
    membershipRows.rows.map((row) => [row.character_id, row.group_id])
  );
  const mergedGroups = countMerges(parts, membership);
  const rejoins = await countRejoins(client, parts, membership);
  const merges: CharacterGroupMerge[] = [];
  if (mergedGroups > 0) {
    const edges = (
      await client.query<{
        a: string;
        b: string;
        source: ObservationSource | null;
      }>(
        `SELECT * FROM (${COUNTING_LINKS_WITH_STRENGTH}) edges WHERE a = ANY($1::uuid[]) AND b = ANY($1::uuid[])`,
        [[...nodes]]
      )
    ).rows;
    const sizes = new Map<string, number>();
    for (const group of membership.values())
      sizes.set(group, (sizes.get(group) ?? 0) + 1);
    for (const part of parts) {
      const partIds = new Set(part);
      const bigGroups = [
        ...new Set(
          part.flatMap((id) => {
            const group = membership.get(id);
            return group && (sizes.get(group) ?? 0) > 1 ? [group] : [];
          })
        )
      ];
      if (bigGroups.length < 2) continue;
      const nodeGroup = (id: string) => membership.get(id) ?? id;
      const bridges = edges.filter(
        (edge) =>
          partIds.has(edge.a) &&
          partIds.has(edge.b) &&
          nodeGroup(edge.a) !== nodeGroup(edge.b)
      );
      const manualParts = components(
        new Set(part.map(nodeGroup)),
        bridges
          .filter((e) => e.source === null)
          .map((e) => ({ a: nodeGroup(e.a), b: nodeGroup(e.b) }))
      );
      const manualOnly = manualParts.some((component) =>
        bigGroups.every((group) => component.includes(group))
      );
      merges.push({
        groupSizes: bigGroups
          .map((group) => sizes.get(group)!)
          .sort((a, b) => a - b),
        sources: [
          ...new Set(bridges.flatMap((e) => (e.source ? [e.source] : [])))
        ].sort(),
        throughObserved: !manualOnly
      });
    }
  }
  const groupRows = await client.query<{ id: string; created_at: Date }>(
    `SELECT id, created_at FROM character_groups WHERE id = ANY($1)`,
    [[...new Set(membership.values())]]
  );
  const groups = new Map(
    groupRows.rows.map((row) => [
      row.id,
      { id: row.id, createdAt: row.created_at }
    ])
  );
  const { assignments, deletedGroupIds } = assignGroupIds(
    parts,
    membership,
    groups
  );
  for (const assignment of assignments) {
    const groupId =
      assignment.groupId ??
      (
        await client.query<{ id: string }>(
          `INSERT INTO character_groups DEFAULT VALUES RETURNING id`
        )
      ).rows[0]!.id;
    // When this group's oldest counting observed link expires, rewritten
    // with its membership: the maintenance pass recomputes it then (#903).
    await client.query(
      `UPDATE character_groups SET recomputed_at = now(),
         links_valid_until = (${LINKS_VALID_UNTIL.replaceAll("$1", "$2")})
       WHERE id = $1`,
      [groupId, assignment.members]
    );
    await client.query(
      `INSERT INTO character_group_members (character_id, group_id) SELECT unnest($1::uuid[]), $2
       ON CONFLICT (character_id) DO UPDATE SET group_id = EXCLUDED.group_id`,
      [assignment.members, groupId]
    );
  }
  if (deletedGroupIds.length > 0) {
    await client.query(`DELETE FROM character_groups WHERE id = ANY($1)`, [
      deletedGroupIds
    ]);
  }
  return { members: [...nodes], mergedGroups, merges, rejoins };
}

/**
 * Rejected pairs this recompute puts back together: both ends land in one
 * part having been in different groups before it, whatever those groups'
 * sizes, a singleton's rejoin included. It is a transition, so a group that
 * already held a rejected pair is not counted again. Reads the rejected
 * rows among the recompute's own nodes, on its own client (#903).
 */
async function countRejoins(
  client: PoolClient,
  parts: readonly (readonly string[])[],
  membership: ReadonlyMap<string, string>
): Promise<number> {
  const nodes = parts.flat();
  const rows = await client.query<{ low: string; high: string }>(
    `SELECT DISTINCT character_low_id AS low, character_high_id AS high
     FROM character_connections
     WHERE kind = 'rejected' AND character_low_id = ANY($1::uuid[])
       AND character_high_id = ANY($1::uuid[])`,
    [nodes]
  );
  if (rows.rows.length === 0) return 0;
  const partOf = new Map<string, number>();
  parts.forEach((part, index) => {
    for (const id of part) partOf.set(id, index);
  });
  let rejoins = 0;
  for (const { low, high } of rows.rows) {
    if (partOf.get(low) !== partOf.get(high)) continue;
    const before = [membership.get(low), membership.get(high)];
    if (before[0] === undefined || before[0] !== before[1]) rejoins += 1;
  }
  return rejoins;
}

/**
 * How many recomputed parts join two or more existing groups that each had
 * more than one member: the merges `character_groups_merged` reports. A
 * single character joining a group, or two singletons pairing, is routine.
 * `membership` holds every member of every group involved, because the
 * recompute closes over group co-membership.
 */
function countMerges(
  parts: readonly (readonly string[])[],
  membership: ReadonlyMap<string, string>
): number {
  const sizes = new Map<string, number>();
  for (const groupId of membership.values()) {
    sizes.set(groupId, (sizes.get(groupId) ?? 0) + 1);
  }
  let merges = 0;
  for (const members of parts) {
    const joined = new Set(
      members.flatMap((id) => {
        const groupId = membership.get(id);
        return groupId !== undefined && (sizes.get(groupId) ?? 0) > 1
          ? [groupId]
          : [];
      })
    );
    if (joined.size >= 2) merges += 1;
  }
  return merges;
}

/**
 * Appends the ledger row. `written_at` is the clock at this insert, the last
 * statement of its family's write and after every lock wait, rather than the
 * column default's transaction start: a writer can wait out a 5 s
 * `lock_timeout` on the rebuild lock and another on the root lock before it
 * gets here, and the replay's clock tolerance should only have to cover the
 * gap from this insert to the commit.
 */
async function logWrite(
  client: PoolClient,
  runId: string,
  family: FamilyObservationWrite,
  observerId: string,
  decision: string,
  reason: string,
  runStartedAt: string
): Promise<void> {
  await client.query(
    `INSERT INTO character_connection_write_log
       (run_id, sweep_reservation_id, observer_character_id, family, decision,
        reason, run_started_at, written_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7::timestamptz, clock_timestamp())`,
    [
      runId,
      family.sweepReservationId,
      observerId,
      family.family,
      decision,
      reason,
      runStartedAt
    ]
  );
}

/**
 * Whether two characters are already in one counting component, and whether
 * each sits in a component with anyone else. Walks counting links only --
 * never character_group_members, which lags until a recompute. Stops at
 * `cap` nodes and reports `capped`, which callers treat as "different".
 */
export async function countingComponents(
  pool: Pool,
  rootId: string,
  memberId: string,
  cap = 2_000
): Promise<{
  same: boolean;
  rootShared: boolean;
  memberShared: boolean;
  capped: boolean;
}> {
  const nodes = new Set<string>([rootId]);
  let frontier = [rootId];
  let capped = false;
  while (frontier.length > 0 && !nodes.has(memberId)) {
    const edges = await pool.query<{ a: string; b: string }>(
      COUNTING_LINKS_FROM,
      [frontier]
    );
    const next: string[] = [];
    for (const edge of edges.rows)
      for (const id of [edge.a, edge.b])
        if (!nodes.has(id)) {
          nodes.add(id);
          next.push(id);
        }
    if (nodes.size > cap) {
      capped = true;
      break;
    }
    frontier = next;
  }
  const same = nodes.has(memberId);
  const memberEdges = same
    ? 1
    : ((await pool.query(COUNTING_LINKS_FROM, [[memberId]])).rowCount ?? 0);
  return {
    same,
    rootShared: nodes.size > 1,
    memberShared: memberEdges > 0,
    capped
  };
}

/** Existing character ids by canonical key. Never inserts (P2). */
export async function characterIds(
  client: Pick<PoolClient | Pool, "query">,
  keys: readonly CharacterKey[]
): Promise<Map<string, string>> {
  if (keys.length === 0) return new Map();
  const result = await client.query<{
    id: string;
    region: string;
    realm_slug: string;
    normalized_name: string;
  }>(
    `SELECT id, region, realm_slug, normalized_name FROM characters
     WHERE (region, realm_slug, normalized_name) IN (
       SELECT * FROM unnest($1::text[], $2::text[], $3::text[])
     )`,
    [
      keys.map((key) => key.region),
      keys.map((key) => key.realm),
      keys.map((key) => key.name)
    ]
  );
  return new Map(
    result.rows.map((row) => [
      canonicalCharacterId({
        region: row.region as CharacterKey["region"],
        realm: row.realm_slug,
        name: row.normalized_name
      }),
      row.id
    ])
  );
}
