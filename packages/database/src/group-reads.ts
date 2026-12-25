import type { Pool } from "pg";
import {
  canonicalCharacterId,
  familyOf,
  groupPageMembers,
  rejectedPairKey,
  type CharacterKey,
  type GroupGraph,
  type GroupSweepState,
  type ObservationSource
} from "@slashwho/domain";
import {
  COUNTING_LINKS,
  COUNTING_LINKS_WITH_STRENGTH,
  OBSERVED_NOT_EXPIRED,
  PAIR_NOT_REJECTED
} from "./counting-links";
import { mapRun, type RunRow } from "./mappers";
import { activeRunSql } from "./discovery-runs";
import type { DiscoveryRun, StoredSnapshot } from "./repositories";
import { loadSnapshot, loadSnapshots } from "./snapshots";
import { withConsistentRead, type Queryable } from "./sql";

/**
 * One row of a page's rejected list: a character "Not the same person" cut
 * from this page, its Warcraft Logs aliases merged into one row (#903).
 * A suppressed subject is never listed.
 */
export type GroupRejection = Readonly<{
  characterIds: readonly string[];
  keys: readonly CharacterKey[];
  displayName: string;
  raiderIoUrl: string;
}>;

export type GroupRead = Readonly<{
  groupId: string | null;
  /** The characters rejected from this page, made from this page only. */
  rejected: readonly GroupRejection[];
  storedMemberIds: readonly string[];
  graph: GroupGraph;
  ownSnapshot: StoredSnapshot | null;
  snapshots: readonly StoredSnapshot[];
  runs: readonly DiscoveryRun[];
  sweepStates: readonly GroupSweepState[];
  negativeUntil: Date | null;
  activeEvidenceKeys: readonly CharacterKey[];
}>;

export interface GroupReadRepository {
  read(key: CharacterKey, at: Date): Promise<GroupRead | null>;
}

export { groupMemberFacts } from "@slashwho/domain";

export function createGroupReadRepository(pool: Pool): GroupReadRepository {
  return {
    read: (key, at) =>
      withConsistentRead(pool, (client) => loadGroupRead(client, key, at))
  };
}

/**
 * The observers in $1's own expired observed links, each with its far end,
 * which stays on that observer's page and no other (#903).
 */
const EXPIRED_OWN_LINKS = `SELECT DISTINCT e.observed_from_character_id AS observer,
      CASE WHEN e.character_low_id = e.observed_from_character_id THEN e.character_high_id ELSE e.character_low_id END AS far_end,
      e.source
    FROM character_connections e
    WHERE e.kind = 'observed' AND NOT (${OBSERVED_NOT_EXPIRED("e.observed_at")})
      AND ${PAIR_NOT_REJECTED("e.character_low_id", "e.character_high_id")}
      AND e.observed_from_character_id = ANY($1::uuid[])`;

/**
 * Which of `rootIds` have an active discovery or evidence run on any of their
 * page's members. The queries are the same few however many roots there are
 * (#971), and `groupPageMembers` decides each page, as it does for
 * `loadGroupRead`, so a list and the dossier it opens agree.
 *
 * The caller passes characters that are not suppressed, on a client holding
 * one consistent read.
 */
export async function loadRootsInProgress(
  client: Queryable,
  rootIds: readonly string[]
): Promise<ReadonlySet<string>> {
  if (rootIds.length === 0) return new Set();
  const grouped = await client.query<{ id: string; group_id: string }>(
    `SELECT member.character_id AS id, member.group_id
    FROM character_group_members member
    WHERE member.group_id IN (
      SELECT group_id FROM character_group_members WHERE character_id = ANY($1::uuid[]))`,
    [rootIds]
  );
  const groupedIds = grouped.rows.map((row) => row.id);
  // The newest snapshot a completed run published, as `loadGroupRead` picks it.
  const memberships = await client.query<{ root: string; id: string }>(
    `SELECT root.id AS root, membership.character_id AS id
    FROM unnest($1::uuid[]) AS root(id)
    CROSS JOIN LATERAL (
      SELECT s.id FROM snapshots s JOIN discovery_runs r ON r.id = s.discovery_run_id
      WHERE s.root_character_id = root.id AND r.status = 'complete'
      ORDER BY s.refreshed_at DESC, s.id DESC LIMIT 1
    ) latest
    JOIN snapshot_characters membership ON membership.snapshot_id = latest.id`,
    [rootIds]
  );
  const expired = await client.query<{
    observer: string;
    far_end: string;
    source: ObservationSource;
  }>(EXPIRED_OWN_LINKS, [rootIds]);
  const ids = [
    ...new Set([
      ...rootIds,
      ...groupedIds,
      ...memberships.rows.map((row) => row.id),
      ...expired.rows.map((row) => row.far_end)
    ])
  ];
  const states = await client.query<{
    id: string;
    suppressed: boolean;
    active: boolean;
  }>(
    `SELECT c.id,
      EXISTS (SELECT 1 FROM suppressed_characters s
        WHERE s.region = c.region AND s.realm_slug = c.realm_slug AND s.normalized_name = c.normalized_name
        AND (s.expires_at IS NULL OR s.expires_at > now())) AS suppressed,
      EXISTS (SELECT 1 FROM discovery_runs r
        WHERE r.root_region = c.region AND r.root_realm_slug = c.realm_slug AND r.root_normalized_name = c.normalized_name
        AND r.status IN ${activeRunSql})
      OR EXISTS (SELECT 1 FROM character_evidence_runs e
        WHERE e.region = c.region AND e.realm_slug = c.realm_slug AND e.normalized_name = c.normalized_name
        AND e.status IN ${activeRunSql}) AS active
    FROM characters c WHERE c.id = ANY($1::uuid[])`,
    [ids]
  );
  // A page is walked through its stored group only.
  const links = await client.query<{ a: string; b: string }>(
    `SELECT a, b FROM (${COUNTING_LINKS}) links WHERE a = ANY($1::uuid[]) AND b = ANY($1::uuid[])`,
    [groupedIds]
  );
  const rejected = await client.query<{ low: string; high: string }>(
    `SELECT DISTINCT character_low_id AS low, character_high_id AS high
    FROM character_connections WHERE kind = 'rejected'
      AND character_low_id = ANY($1::uuid[]) AND character_high_id = ANY($1::uuid[])`,
    [ids]
  );
  const snapshotMembers = new Map<string, string[]>();
  for (const row of memberships.rows)
    snapshotMembers.set(row.root, [
      ...(snapshotMembers.get(row.root) ?? []),
      row.id
    ]);
  const expiredOwnLinks = new Map<
    string,
    { farEnd: string; strength: ReturnType<typeof familyOf> }[]
  >();
  for (const row of expired.rows)
    expiredOwnLinks.set(row.observer, [
      ...(expiredOwnLinks.get(row.observer) ?? []),
      { farEnd: row.far_end, strength: familyOf(row.source) }
    ]);
  const graph = {
    groupOf: new Map(grouped.rows.map((row) => [row.id, row.group_id])),
    links: links.rows,
    suppressed: new Set(
      states.rows.filter((row) => row.suppressed).map((row) => row.id)
    ),
    snapshotMembers,
    expiredOwnLinks,
    rejectedPairs: new Set(
      rejected.rows.map((row) => rejectedPairKey(row.low, row.high))
    )
  };
  const active = new Set(
    states.rows.filter((row) => row.active).map((row) => row.id)
  );
  return new Set(
    rootIds.filter((rootId) =>
      [...groupPageMembers(rootId, graph)].some((id) => active.has(id))
    )
  );
}

/** All response membership facts on the caller's client, before any provider call. */
export async function loadGroupRead(
  client: Queryable,
  key: CharacterKey,
  at: Date
): Promise<GroupRead | null> {
  const params = [key.region, key.realm, key.name, at];
  const root = (
    await client.query<{ id: string; group_id: string | null }>(
      `
    SELECT c.id, m.group_id FROM characters c
    LEFT JOIN character_group_members m ON m.character_id = c.id
    WHERE c.region = $1 AND c.realm_slug = $2 AND c.normalized_name = $3
      AND NOT EXISTS (SELECT 1 FROM suppressed_characters s WHERE s.region = c.region
        AND s.realm_slug = c.realm_slug AND s.normalized_name = c.normalized_name
        AND (s.expires_at IS NULL OR s.expires_at > $4))`,
      params
    )
  ).rows[0];
  if (!root) return null;
  const storedRows = await client.query<{ character_id: string }>(
    `SELECT character_id FROM character_group_members WHERE group_id = $1`,
    [root.group_id]
  );
  const storedMemberIds = storedRows.rows.map((row) => row.character_id);
  const ownId = (
    await client.query<{ id: string }>(
      `
    SELECT s.id FROM snapshots s JOIN discovery_runs r ON r.id = s.discovery_run_id
    WHERE s.root_character_id = $1 AND r.status = 'complete'
    ORDER BY s.refreshed_at DESC, s.id DESC LIMIT 1`,
      [root.id]
    )
  ).rows[0]?.id;
  const ownSnapshot = ownId ? await loadSnapshot(client, ownId) : null;
  // O's own expired links: their far ends stay on O's page, and only O's
  // (#903). Loaded before every other query, so the far ends' characters,
  // suppression and rows are read like any member's.
  const expiredRows = await client.query<{
    observer: string;
    far_end: string;
    source: ObservationSource;
  }>(EXPIRED_OWN_LINKS, [[root.id]]);
  const ids = [
    ...new Set([
      root.id,
      ...storedMemberIds,
      ...(ownSnapshot?.characters.map((c) => c.characterId) ?? []),
      ...expiredRows.rows.map((row) => row.far_end)
    ])
  ];
  // Include resolved manual targets for the folded-in makers too.
  const targets = await client.query<{ id: string }>(
    `SELECT c.id FROM manual_dossier_connections m JOIN characters c
    ON c.region = m.connected_region AND c.realm_slug = m.connected_realm_slug AND c.normalized_name = m.connected_normalized_name
    WHERE m.root_character_id = ANY($1::uuid[])`,
    [ids]
  );
  for (const row of targets.rows) if (!ids.includes(row.id)) ids.push(row.id);
  const characterRows = await client.query<{
    id: string;
    region: CharacterKey["region"];
    realm_slug: string;
    normalized_name: string;
    display_name: string;
    class_name: string;
    level: number;
    raider_io_url: string;
    group_id: string | null;
    suppressed: boolean;
  }>(
    `
    SELECT c.*, m.group_id, EXISTS (SELECT 1 FROM suppressed_characters s
      WHERE s.region = c.region AND s.realm_slug = c.realm_slug AND s.normalized_name = c.normalized_name
      AND (s.expires_at IS NULL OR s.expires_at > $2)) AS suppressed
    FROM characters c LEFT JOIN character_group_members m ON m.character_id = c.id WHERE c.id = ANY($1::uuid[])`,
    [ids, at]
  );
  const characters = new Map(
    characterRows.rows.map((row) => [
      row.id,
      {
        key: {
          region: row.region,
          realm: row.realm_slug,
          name: row.normalized_name
        },
        displayName: row.display_name,
        className: row.class_name,
        level: row.level,
        raiderIoUrl: row.raider_io_url
      }
    ])
  );
  const byKey = new Map(
    [...characters].map(([id, c]) => [canonicalCharacterId(c.key), id])
  );
  const suppressed = new Set(
    characterRows.rows.filter((row) => row.suppressed).map((row) => row.id)
  );
  const edges = await client.query<{
    a: string;
    b: string;
    source: ObservationSource | null;
  }>(
    `SELECT * FROM (${COUNTING_LINKS_WITH_STRENGTH}) links WHERE a = ANY($1::uuid[]) AND b = ANY($1::uuid[])`,
    [ids]
  );
  const rejectedRows = await client.query<{ low: string; high: string }>(
    `SELECT DISTINCT character_low_id AS low, character_high_id AS high
    FROM character_connections WHERE kind = 'rejected'
      AND (character_low_id = ANY($1::uuid[]) OR character_high_id = ANY($1::uuid[]))`,
    [ids]
  );
  const manualRows = await client.query<{
    maker: string;
    target: string | null;
    region: CharacterKey["region"];
    realm: string;
    name: string;
    excluded: boolean;
    origin: string | null;
  }>(
    `
    SELECT m.root_character_id AS maker, c.id AS target, m.connected_region AS region,
      m.connected_realm_slug AS realm, m.connected_normalized_name AS name,
      m.excluded_at IS NOT NULL AS excluded, to_jsonb(m)->>'origin' AS origin
    FROM manual_dossier_connections m LEFT JOIN characters c ON c.region = m.connected_region
      AND c.realm_slug = m.connected_realm_slug AND c.normalized_name = m.connected_normalized_name
    WHERE m.root_character_id = ANY($1::uuid[]) AND NOT EXISTS (SELECT 1 FROM suppressed_characters s
      WHERE s.region = m.connected_region AND s.realm_slug = m.connected_realm_slug AND s.normalized_name = m.connected_normalized_name
      AND (s.expires_at IS NULL OR s.expires_at > $2))`,
    [ids, at]
  );
  const exclusionRows = await client.query<{ maker: string; target: string }>(
    `SELECT e.root_character_id AS maker, c.id AS target
    FROM dossier_character_exclusions e JOIN characters c ON c.region = e.region AND c.realm_slug = e.realm_slug AND c.normalized_name = e.normalized_name
    WHERE e.root_character_id = ANY($1::uuid[])`,
    [ids]
  );
  const wclRows = await client.query<{ id: string; character_id: number }>(
    `SELECT c.id, w.character_id FROM characters c
    JOIN warcraft_logs_character_ids w ON w.region = c.region AND w.realm_slug = c.realm_slug AND w.normalized_name = c.normalized_name
    WHERE c.id = ANY($1::uuid[])`,
    [ids]
  );
  const warcraftLogsIds = new Map(
    wclRows.rows.map((row) => [row.id, row.character_id])
  );
  const latestIds = await client.query<{ id: string }>(
    `SELECT DISTINCT ON (s.root_character_id) s.id
    FROM snapshots s JOIN discovery_runs r ON r.id = s.discovery_run_id AND r.status = 'complete'
    WHERE s.root_character_id = ANY($1::uuid[]) ORDER BY s.root_character_id, s.refreshed_at DESC, s.id DESC`,
    [ids]
  );
  // Loaded together (#821): one at a time, a read took two more round trips
  // for every member with a snapshot of its own. The opened character's is
  // already in hand, from the same consistent read.
  const otherSnapshots = new Map(
    (
      await loadSnapshots(
        client,
        latestIds.rows.map((row) => row.id).filter((id) => id !== ownId)
      )
    ).map((snapshot) => [snapshot.id, snapshot])
  );
  const snapshots = latestIds.rows.flatMap(
    ({ id }) => (id === ownId ? ownSnapshot : otherSnapshots.get(id)) ?? []
  );
  const runs = (
    await client.query<RunRow>(
      `SELECT r.* FROM discovery_runs r JOIN characters c
    ON c.region = r.root_region AND c.realm_slug = r.root_realm_slug AND c.normalized_name = r.root_normalized_name
    WHERE c.id = ANY($1::uuid[]) ORDER BY r.created_at DESC, r.id DESC`,
      [ids]
    )
  ).rows.map(mapRun);
  const sweeps = await client.query<{
    region: CharacterKey["region"];
    realm_slug: string;
    normalized_name: string;
    last_published_at: Date | null;
    resume_after: string | null;
    continuation_failures: number;
  }>(
    `SELECT s.* FROM fingerprint_sweep_states s JOIN characters c
    ON c.region = s.region AND c.realm_slug = s.realm_slug AND c.normalized_name = s.normalized_name WHERE c.id = ANY($1::uuid[])`,
    [ids]
  );
  const negativeUntil =
    (
      await client.query<{ expires_at: Date }>(
        `SELECT expires_at FROM negative_character_cache
    WHERE region = $1 AND realm_slug = $2 AND normalized_name = $3 AND expires_at > $4`,
        params
      )
    ).rows[0]?.expires_at ?? null;
  const graph: GroupGraph = {
    characters,
    idOf: (k) => byKey.get(canonicalCharacterId(k)),
    groupOf: new Map(
      characterRows.rows.flatMap((row) =>
        row.group_id ? [[row.id, row.group_id] as const] : []
      )
    ),
    links: edges.rows.map((row) => ({
      a: row.a,
      b: row.b,
      strength: row.source === null ? "manual" : familyOf(row.source)
    })),
    manual: manualRows.rows.flatMap((row) =>
      row.target
        ? [
            {
              makerId: row.maker,
              targetId: row.target,
              excluded: row.excluded,
              origin: row.origin ?? "reviewer"
            }
          ]
        : []
    ),
    undiscoveredManualTargets: manualRows.rows.flatMap((row) =>
      row.target
        ? []
        : [
            {
              makerId: row.maker,
              targetKey: {
                region: row.region,
                realm: row.realm,
                name: row.name
              },
              excluded: row.excluded,
              origin: row.origin ?? "reviewer"
            }
          ]
    ),
    discoveredExclusions: exclusionRows.rows.map((row) => ({
      makerId: row.maker,
      targetId: row.target
    })),
    suppressed,
    rejectedPairs: new Set(
      rejectedRows.rows.map((row) => rejectedPairKey(row.low, row.high))
    ),
    expiredOwnLinks: new Map([
      [
        root.id,
        expiredRows.rows.map((row) => ({
          farEnd: row.far_end,
          strength: familyOf(row.source)
        }))
      ]
    ]),
    warcraftLogsIds,
    sharedIdentity: (id) =>
      new Set(
        [...warcraftLogsIds]
          .filter(
            ([other, wcl]) => other === id || wcl === warcraftLogsIds.get(id)
          )
          .map(([other]) => other)
          .concat(id)
      ),
    latestSnapshot: new Map(
      snapshots.map((s) => [
        byKey.get(canonicalCharacterId(s.rootKey))!,
        {
          state: s.state,
          limitationCode: s.limitationCode,
          refreshedAt: s.refreshedAt
        }
      ])
    ),
    snapshotMembers: new Map(
      snapshots.map((s) => [
        byKey.get(canonicalCharacterId(s.rootKey))!,
        s.characters.map((c) => c.characterId)
      ])
    ),
    snapshotSources: new Map(
      snapshots.map((s) => [
        byKey.get(canonicalCharacterId(s.rootKey))!,
        new Map(s.characters.map((c) => [c.characterId, c.source]))
      ])
    )
  };
  const rejectedSubjects = await client.query<{
    id: string;
    region: CharacterKey["region"];
    realm_slug: string;
    normalized_name: string;
    display_name: string;
    raider_io_url: string;
    wcl: number | null;
  }>(
    `SELECT DISTINCT c.id, c.region, c.realm_slug, c.normalized_name, c.display_name, c.raider_io_url,
      w.character_id AS wcl
    FROM character_connections r JOIN characters c ON c.id = r.rejected_character_id
    LEFT JOIN warcraft_logs_character_ids w ON w.region = c.region AND w.realm_slug = c.realm_slug AND w.normalized_name = c.normalized_name
    WHERE r.kind = 'rejected' AND r.rejected_from_character_id = $1
      AND NOT EXISTS (SELECT 1 FROM suppressed_characters s WHERE s.region = c.region
        AND s.realm_slug = c.realm_slug AND s.normalized_name = c.normalized_name
        AND (s.expires_at IS NULL OR s.expires_at > $2))
    ORDER BY c.display_name, c.id`,
    [root.id, at]
  );
  const rejectionRows = new Map<string, GroupRejection>();
  for (const row of rejectedSubjects.rows) {
    const rowKey = row.wcl === null ? `id:${row.id}` : `wcl:${row.wcl}`;
    const existing = rejectionRows.get(rowKey);
    const characterKey = {
      region: row.region,
      realm: row.realm_slug,
      name: row.normalized_name
    };
    rejectionRows.set(rowKey, {
      characterIds: [...(existing?.characterIds ?? []), row.id],
      keys: [...(existing?.keys ?? []), characterKey],
      displayName: existing?.displayName ?? row.display_name,
      raiderIoUrl: existing?.raiderIoUrl ?? row.raider_io_url
    });
  }
  const activeEvidence = await client.query<{
    region: CharacterKey["region"];
    realm_slug: string;
    normalized_name: string;
  }>(
    `SELECT DISTINCT e.region, e.realm_slug, e.normalized_name FROM character_evidence_runs e JOIN characters c ON c.region = e.region AND c.realm_slug = e.realm_slug AND c.normalized_name = e.normalized_name WHERE c.id = ANY($1::uuid[]) AND e.status IN ('queued', 'running', 'retrying')`,
    [ids]
  );
  return {
    activeEvidenceKeys: activeEvidence.rows.map((row) => ({
      region: row.region,
      realm: row.realm_slug,
      name: row.normalized_name
    })),
    groupId: root.group_id,
    rejected: [...rejectionRows.values()],
    storedMemberIds,
    graph,
    ownSnapshot,
    snapshots,
    runs,
    sweepStates: sweeps.rows.map((row) => ({
      key: {
        region: row.region,
        realm: row.realm_slug,
        name: row.normalized_name
      },
      lastPublishedAt: row.last_published_at,
      resumeAfter: row.resume_after,
      continuationFailures: row.continuation_failures
    })),
    negativeUntil
  };
}
