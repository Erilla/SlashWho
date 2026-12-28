import {
  type CharacterKey,
  isBossEvidence,
  isNonRaidZone,
  lookupRaidEncounterByRaiderIoSlugs,
  lookupRaidForEvidence
} from "@slashwho/domain";
import {
  type CharacterMythicKillRow,
  type CharacterMythicWipeRow,
  type CharacterTierBestParseRow,
  type EvidenceRunRow,
  evidenceRunColumns,
  mapCharacterMythicKill,
  mapCharacterMythicWipe,
  mapCharacterTierBestParse,
  mapEvidenceRun,
  mapParseMetric,
  parsePerformanceValues,
  tierBestParseColumns
} from "../mappers";
import type {
  CharacterTierBestParseInput,
  CompletedCharacterEvidence,
  CompletedEvidenceSelection,
  DossierCharacterEvidence,
  EvidenceReadStepMeasurement,
  EvidenceSettlementKill,
  StoredBossEvidence,
  StoredCharacterMythicKill,
  StoredCharacterMythicWipe
} from "../repositories";
import type { Queryable } from "../sql";
import { withoutSuppressedTierBests } from "./former-names";
import {
  loadBossRaiderIoFirstKills,
  loadPublishedRaiderIoFirstKills,
  loadSummarisedRaiderIoFirstKills
} from "./raiderio-first-kills";

export async function loadCompletedEvidence(
  client: Queryable,
  key: CharacterKey,
  measureReadStep?: EvidenceReadStepMeasurement
): Promise<CompletedCharacterEvidence | null> {
  const selection = await loadCompletedEvidenceSelection(client, key);
  return selection
    ? hydrateCompletedEvidence(client, selection, measureReadStep)
    : null;
}

export async function loadCompletedEvidenceSelection(
  client: Queryable,
  key: CharacterKey
): Promise<CompletedEvidenceSelection | null> {
  // Two runs speak for a character, and they are usually the same one. The
  // newest publication holds the snapshot: every kill, wipe and parse there
  // is. The newest `full` publication holds what was last collected in full:
  // when, with what shortfall, when to retry, and the cutting edges. A
  // targeted tier search adds to the snapshot without re-reading any of that
  // (#450), so taking those facts from it would call untouched evidence
  // freshly checked.
  const selectRun = (scope: "any" | "full") =>
    client.query<EvidenceRunRow>(
      `SELECT ${evidenceRunColumns()}, evidence_version, publication_scope
       FROM character_evidence_runs
       WHERE region = $1 AND realm_slug = $2 AND normalized_name = $3
         AND status IN ('complete', 'partial')
         ${scope === "full" ? "AND publication_scope = 'full'" : ""}
       ORDER BY completed_at DESC, id DESC
       LIMIT 1`,
      [key.region, key.realm, key.name]
    );
  const snapshot = (await selectRun("any")).rows[0];
  if (!snapshot) return null;
  // A character whose every publication is targeted has nothing better to
  // report than the snapshot itself. `reserveTierSearch` refuses a character
  // with no evidence, so this is only reachable after an operator removal.
  const run =
    snapshot.publication_scope === "tier"
      ? ((await selectRun("full")).rows[0] ?? snapshot)
      : snapshot;

  return {
    run: mapEvidenceRun(run),
    evidenceVersion: run.evidence_version,
    snapshotRunId: snapshot.id,
    wipeCapable: snapshot.evidence_version >= 2
  };
}

export async function loadCompletedSettlementKills(
  client: Queryable,
  selection: CompletedEvidenceSelection
): Promise<readonly EvidenceSettlementKill[]> {
  const result = await client.query<{
    raid_id: string;
    killed_at: Date;
    fight_url: string;
  }>(
    `SELECT raid_id, killed_at, fight_url FROM character_mythic_kills WHERE evidence_run_id = $1`,
    [selection.snapshotRunId]
  );
  return result.rows.map((row) => ({
    raidId: row.raid_id,
    killedAt: row.killed_at.toISOString(),
    fightUrl: row.fight_url
  }));
}

/**
 * A query's rows, mapped as it returns. A dossier read loads every
 * character's evidence at once, so raw rows held until a later query ends
 * are a second copy of it all (#880).
 */
async function readMapped<Row extends object, Value>(
  client: Queryable,
  map: (row: Row) => Value,
  sql: string,
  values: unknown[]
): Promise<Value[]> {
  const { rows } = await client.query<Row>(sql, values);
  return rows.map((row) => map(row));
}

export async function hydrateCompletedEvidence(
  client: Queryable,
  selection: CompletedEvidenceSelection,
  measureReadStep?: EvidenceReadStepMeasurement
): Promise<CompletedCharacterEvidence> {
  const evidence = await hydrateEvidence(client, selection, {
    uploader: "uploader",
    wipes: `SELECT ${wipeColumns}
     FROM character_mythic_wipes
     WHERE evidence_run_id = $1
     ORDER BY raid_id, boss_order, attempted_at DESC, fight_url`
  });
  return {
    ...evidence,
    // From the snapshot run, like the kills: the first kills are part of what
    // the newest publication shows, read with today's suppressions.
    raiderIoFirstKills: await loadPublishedRaiderIoFirstKills(
      client,
      selection.snapshotRunId,
      measureReadStep
    )
  };
}

/**
 * The same publication holding only what a dossier read shows (#827).
 *
 * A progression boss stores every pull, often a thousand, where the page shows
 * one row per night, so only each night's newest pull in each report is read.
 * With every panel closed that shows the same boss state and the same night.
 * One case can list different characters on that night: a kill in another
 * report falls between two pulls of one report, and a second report of the
 * night overlaps it (`dossier-detail.test.ts` pins it). An opened panel reads
 * every pull.
 */
export async function hydrateDossierEvidence(
  client: Queryable,
  selection: CompletedEvidenceSelection,
  measureReadStep?: EvidenceReadStepMeasurement
): Promise<DossierCharacterEvidence> {
  const evidence = await hydrateEvidence(client, selection, {
    uploader: "NULL::text AS uploader",
    wipes: `SELECT DISTINCT ON (${wipeNight})
            id, raid_id, raid_name, boss_id, boss_name, journal_boss_id,
            boss_order, attempted_at, report_url, fight_url,
            guild_name, guild_realm, NULL::text AS uploader
     FROM character_mythic_wipes
     WHERE evidence_run_id = $1
     ORDER BY ${wipeNight}, attempted_at DESC, fight_url DESC`
  });
  return {
    ...evidence,
    snapshotRunId: selection.snapshotRunId,
    raiderIoFirstKills: await loadSummarisedRaiderIoFirstKills(
      client,
      selection.snapshotRunId,
      measureReadStep
    )
  };
}

const wipeColumns = `id, raid_id, raid_name, boss_id, boss_name, journal_boss_id,
            boss_order, attempted_at, report_url, fight_url, guild_name, guild_realm, uploader`;

/** A boss, a UTC night and a report: one row of the page. */
const wipeNight = `raid_id, raid_name, boss_id, boss_name, journal_boss_id,
            (attempted_at AT TIME ZONE 'UTC')::date, split_part(fight_url, '#', 1)`;

const killColumns = (uploader: "uploader" | "NULL::text AS uploader") =>
  `id, raid_id, raid_name, boss_id, boss_name, journal_boss_id,
            boss_order, killed_at, report_url, fight_url,
            guild_name, guild_region, guild_realm, ${uploader}, historic_world_rank, historic_rank_checked_at, spec_name, spec_icon_url,
            damage_parse_state,
            damage_percentile, healing_parse_state, healing_percentile,
            boss_damage_parse_state, boss_damage_percentile, parses_read_at`;

async function hydrateEvidence(
  client: Queryable,
  selection: CompletedEvidenceSelection,
  read: Readonly<{
    uploader: Parameters<typeof killColumns>[0];
    wipes: string;
  }>
): Promise<Omit<CompletedCharacterEvidence, "raiderIoFirstKills">> {
  const kills = await readMapped(
    client,
    mapCharacterMythicKill,
    `SELECT ${killColumns(read.uploader)}
     FROM character_mythic_kills
     WHERE evidence_run_id = $1
     ORDER BY killed_at, source_fight_key`,
    [selection.snapshotRunId]
  );
  const wipes = await readMapped(client, mapCharacterMythicWipe, read.wipes, [
    selection.snapshotRunId
  ]);
  const tierBests = await withoutSuppressedTierBests(
    client,
    selection.run.key,
    await readMapped(
      client,
      mapCharacterTierBestParse,
      `SELECT ${tierBestParseColumns}
     FROM character_tier_best_parses
     WHERE evidence_run_id = $1
     ORDER BY raid_id, boss_id`,
      [selection.snapshotRunId]
    )
  );
  const cuttingEdgesResult = await client.query<{
    achievement_id: string;
    completed_at: Date;
  }>(
    `SELECT achievement_id, completed_at
       FROM character_evidence_cutting_edges
      WHERE evidence_run_id = $1
      ORDER BY achievement_id`,
    [selection.run.id]
  );
  const blizzardPhase = await client.query<{ state: string }>(
    `SELECT state FROM character_evidence_run_phases
      WHERE run_id = $1 AND phase_id = 'blizzard_achievements'`,
    [selection.run.id]
  );
  return {
    run: selection.run,
    evidenceVersion: selection.evidenceVersion,
    kills,
    wipes,
    tierBests,
    cuttingEdges: cuttingEdgesResult.rows.map((row) => ({
      achievementId: row.achievement_id,
      completedAt: row.completed_at.toISOString()
    })),
    cuttingEdgesCollected: blizzardPhase.rows[0]?.state === "completed",
    wipeCapable: selection.wipeCapable
  };
}

type EncounterNames = {
  raid_name: string;
  boss_name: string;
  journal_boss_id: string | null;
};

/**
 * What these publications hold for one boss, by run (#827). Which stored rows
 * are that boss is the dossier's own decision, made from the names they were
 * logged under, so those are read first and placed by the same code. Matching
 * stored boss ids in SQL instead could miss a kill the dossier shows.
 */
export async function loadBossEvidence(
  client: Queryable,
  runIds: readonly string[],
  boss: Readonly<{ raidId: string; bossId: string }>,
  measureReadStep?: EvidenceReadStepMeasurement
): Promise<Map<string, StoredBossEvidence>> {
  if (runIds.length === 0) return new Map();
  const names = await client.query<EncounterNames>(
    `SELECT raid_name, boss_name, journal_boss_id
       FROM character_mythic_kills WHERE evidence_run_id = ANY($1::uuid[])
      UNION
     SELECT raid_name, boss_name, journal_boss_id
       FROM character_mythic_wipes WHERE evidence_run_id = ANY($1::uuid[])`,
    [runIds]
  );
  const placed = names.rows.filter((row) =>
    isBossEvidence(
      {
        raidName: row.raid_name,
        bossName: row.boss_name,
        journalBossId: row.journal_boss_id
      },
      boss.raidId,
      boss.bossId
    )
  );
  const ofBoss = `evidence_run_id = ANY($1::uuid[])
        AND EXISTS (
          SELECT 1
            FROM unnest($2::text[], $3::text[], $4::text[])
              AS placed(raid_name, boss_name, journal_boss_id)
           WHERE placed.raid_name = evidence.raid_name
             AND placed.boss_name = evidence.boss_name
             AND placed.journal_boss_id IS NOT DISTINCT FROM evidence.journal_boss_id
        )`;
  const values = [
    runIds,
    placed.map((row) => row.raid_name),
    placed.map((row) => row.boss_name),
    placed.map((row) => row.journal_boss_id)
  ];
  const kills =
    placed.length === 0
      ? []
      : await readMapped(
          client,
          (row: CharacterMythicKillRow & { evidence_run_id: string }) => ({
            runId: row.evidence_run_id,
            kill: mapCharacterMythicKill(row)
          }),
          `SELECT evidence_run_id, ${killColumns("uploader")}
             FROM character_mythic_kills evidence
            WHERE ${ofBoss}
            ORDER BY evidence_run_id, killed_at, source_fight_key`,
          values
        );
  const wipes =
    placed.length === 0
      ? []
      : await readMapped(
          client,
          (row: CharacterMythicWipeRow & { evidence_run_id: string }) => ({
            runId: row.evidence_run_id,
            wipe: mapCharacterMythicWipe(row)
          }),
          `SELECT evidence_run_id, ${wipeColumns}
             FROM character_mythic_wipes evidence
            WHERE ${ofBoss}
            ORDER BY evidence_run_id, attempted_at DESC, fight_url`,
          values
        );
  const firstKills = await loadBossRaiderIoFirstKills(
    client,
    runIds,
    (kill) => {
      const encounter = lookupRaidEncounterByRaiderIoSlugs(
        kill.raidSlug,
        kill.bossSlug
      );
      return (
        encounter?.raidId === boss.raidId && encounter.bossId === boss.bossId
      );
    },
    measureReadStep
  );
  return new Map(
    runIds.map((runId) => [
      runId,
      {
        kills: kills.flatMap((row) => (row.runId === runId ? [row.kill] : [])),
        wipes: wipes.flatMap((row) => (row.runId === runId ? [row.wipe] : [])),
        raiderIoFirstKills: firstKills.get(runId) ?? []
      }
    ])
  );
}

/**
 * Parses already stored for a character, keyed by fight.
 *
 * Collection deliberately does not re-fetch a fight it has already hydrated, so
 * every publish — not only a partial one — has to carry those values forward.
 * Without this a complete run writes the skipped fights back blank.
 *
 * `id DESC` is not decoration. `loadCompletedEvidence` picks the run a dossier
 * shows with `completed_at DESC, id DESC`, so this has to break a tie the same
 * way or a publish can carry forward a copy of a fight the dossier does not
 * show. A tie in an ORDER BY leaving the winner to PostgreSQL's discretion is
 * exactly the shape of #331, which cost a day of oscillating coverage before
 * anyone could attribute it.
 */
export async function loadStoredPerformanceByFightUrl(
  client: Queryable,
  key: CharacterKey
): Promise<Map<string, ReturnType<typeof parsePerformanceValues>>> {
  const result = await client.query<
    Pick<
      CharacterMythicKillRow,
      | "fight_url"
      | "spec_name"
      | "spec_icon_url"
      | "damage_parse_state"
      | "damage_percentile"
      | "healing_parse_state"
      | "healing_percentile"
      | "boss_damage_parse_state"
      | "boss_damage_percentile"
    >
  >(
    `SELECT DISTINCT ON (k.fight_url)
            k.fight_url, k.spec_name, k.spec_icon_url,
            k.damage_parse_state, k.damage_percentile,
            k.healing_parse_state, k.healing_percentile,
            k.boss_damage_parse_state, k.boss_damage_percentile
     FROM character_mythic_kills k
     JOIN character_evidence_runs r ON r.id = k.evidence_run_id
     WHERE r.region = $1 AND r.realm_slug = $2 AND r.normalized_name = $3
       AND r.status IN ('complete', 'partial')
     ORDER BY k.fight_url, r.completed_at DESC NULLS LAST, r.id DESC`,
    [key.region, key.realm, key.name]
  );
  return new Map(
    result.rows.map((row) => [
      row.fight_url,
      parsePerformanceValues({
        spec:
          row.spec_name === null || row.spec_icon_url === null
            ? null
            : { name: row.spec_name, iconUrl: row.spec_icon_url },
        damage: mapParseMetric(row.damage_parse_state, row.damage_percentile),
        healing: mapParseMetric(
          row.healing_parse_state,
          row.healing_percentile
        ),
        bossDamage: mapParseMetric(
          row.boss_damage_parse_state,
          row.boss_damage_percentile
        )
      })
    ])
  );
}

/**
 * Tier bests already stored for a character, keyed by zone and encounter.
 *
 * One run reads only the newest few zones, so every publish — complete or
 * partial — has to carry the rest forward. Without this a run that reached
 * only the current tier would blank every earlier tier's best parse.
 */
export async function loadStoredTierBestParses(
  client: Queryable,
  key: CharacterKey
): Promise<
  Map<
    string,
    {
      tierBest: CharacterTierBestParseInput;
      performance: ReturnType<typeof parsePerformanceValues>;
      /** When this zone was actually read, preserved across carry-forward. */
      collectedAt: Date;
    }
  >
> {
  const result = await client.query<CharacterTierBestParseRow>(
    `SELECT DISTINCT ON (t.raid_id, t.boss_id)
            t.id, t.raid_id, t.raid_name, t.boss_id, t.boss_name,
            t.rankings_url, t.spec_name, t.spec_icon_url,
            t.damage_parse_state, t.damage_percentile,
            t.healing_parse_state, t.healing_percentile,
            t.boss_damage_parse_state, t.boss_damage_percentile,
            t.collected_at
     FROM character_tier_best_parses t
     JOIN character_evidence_runs r ON r.id = t.evidence_run_id
     WHERE r.region = $1 AND r.realm_slug = $2 AND r.normalized_name = $3
       AND r.status IN ('complete', 'partial')
     ORDER BY t.raid_id, t.boss_id, r.completed_at DESC NULLS LAST, r.id DESC`,
    [key.region, key.realm, key.name]
  );
  return new Map(
    result.rows.map((row) => {
      const { id, ...tierBest } = mapCharacterTierBestParse(row);
      void id;
      return [
        `${tierBest.raidId}\0${tierBest.bossId}`,
        {
          tierBest,
          performance: parsePerformanceValues(tierBest.performance),
          collectedAt: row.collected_at
        }
      ];
    })
  );
}

export async function loadPositiveEvidenceForPartial(
  client: Queryable,
  key: CharacterKey
): Promise<{
  kills: readonly StoredCharacterMythicKill[];
  wipes: readonly StoredCharacterMythicWipe[];
}> {
  const runs = await client.query<Pick<EvidenceRunRow, "id" | "status">>(
    `SELECT id, status
     FROM character_evidence_runs
     WHERE region = $1 AND realm_slug = $2 AND normalized_name = $3
       AND status IN ('complete', 'partial')
     ORDER BY completed_at DESC, id DESC`,
    [key.region, key.realm, key.name]
  );
  const baselineIndex = runs.rows.findIndex((run) => run.status === "complete");
  const relevantRuns =
    baselineIndex === -1 ? runs.rows : runs.rows.slice(0, baselineIndex + 1);
  const runIds = relevantRuns.map((run) => run.id);
  if (runIds.length === 0) return { kills: [], wipes: [] };
  // Every run in the window holds its own copy of each fight, and those copies
  // are identical on `(killed_at, source_fight_key)` -- so ordering by that
  // alone leaves which copy of a fight the caller sees up to the sort, which
  // PostgreSQL does not keep stable once the set outgrows a handful of rows.
  // The newest run's copy is the only correct one: it is the one every earlier
  // publish already merged into. Pick it explicitly (#326).
  const kills = await client.query<CharacterMythicKillRow>(
    `SELECT id, raid_id, raid_name, boss_id, boss_name, journal_boss_id,
            boss_order, killed_at, report_url, fight_url,
            guild_name, guild_region, guild_realm, uploader, historic_world_rank, historic_rank_checked_at, spec_name, spec_icon_url,
            damage_parse_state, damage_percentile, healing_parse_state,
            healing_percentile, boss_damage_parse_state, boss_damage_percentile,
            parses_read_at
     FROM (
       SELECT DISTINCT ON (k.fight_url)
              k.id, k.raid_id, k.raid_name, k.boss_id, k.boss_name,
              k.journal_boss_id, k.boss_order, k.killed_at,
              k.report_url, k.fight_url, k.source_fight_key, k.guild_name,
              k.guild_region, k.guild_realm, k.uploader, k.historic_world_rank, k.historic_rank_checked_at, k.spec_name, k.spec_icon_url,
              k.damage_parse_state, k.damage_percentile,
              k.healing_parse_state, k.healing_percentile,
              k.boss_damage_parse_state, k.boss_damage_percentile,
              k.parses_read_at
         FROM character_mythic_kills k
         JOIN character_evidence_runs r ON r.id = k.evidence_run_id
        WHERE k.evidence_run_id = ANY($1::uuid[])
        ORDER BY k.fight_url, r.completed_at DESC NULLS LAST, r.id DESC
     ) k
     ORDER BY killed_at, source_fight_key`,
    [runIds]
  );
  // The same rule for wipes, which are far more numerous, so the winner of each
  // fight is found from the `(evidence_run_id, fight_url)` index alone and only
  // winning rows are fetched (#899). Sorting every run's full copy of every
  // wipe spilled to disk while the publish held the run's lock. The newest
  // run's rows all win, so they are read in one scan; only fights it lacks are
  // looked up one at a time.
  const wipes = await client.query<CharacterMythicWipeRow>(
    `WITH run AS MATERIALIZED (
       SELECT id, row_number() OVER (
                ORDER BY completed_at DESC NULLS LAST, id DESC
              ) AS recency
         FROM character_evidence_runs
        WHERE id = ANY($1::uuid[])
     ), older AS (
       SELECT w.fight_url, min(run.recency) AS recency
         FROM run
         JOIN character_mythic_wipes w ON w.evidence_run_id = run.id
        GROUP BY w.fight_url
       HAVING min(run.recency) > 1
     )
     SELECT w.id, w.raid_id, w.raid_name, w.boss_id, w.boss_name,
            w.journal_boss_id, w.boss_order, w.attempted_at, w.report_url,
            w.fight_url, w.guild_name, w.guild_realm, w.uploader
       FROM run
       JOIN character_mythic_wipes w ON w.evidence_run_id = run.id
      WHERE run.recency = 1
     UNION ALL
     SELECT w.id, w.raid_id, w.raid_name, w.boss_id, w.boss_name,
            w.journal_boss_id, w.boss_order, w.attempted_at, w.report_url,
            w.fight_url, w.guild_name, w.guild_realm, w.uploader
       FROM older
       JOIN run ON run.recency = older.recency
       JOIN character_mythic_wipes w
         ON w.evidence_run_id = run.id AND w.fight_url = older.fight_url
     ORDER BY raid_id, boss_order, attempted_at DESC, fight_url`,
    [runIds]
  );
  // Rows in a zone positively identified as not a raid stop being carried.
  // They were stored because a Mythic dungeon boss shares a difficulty with a
  // Mythic raid boss, and collection no longer produces them -- but a
  // character whose every publish is partial carries all its stored evidence
  // forward, so without this they would never drain and the counts they
  // inflate would stay wrong (#346). Keyed on identifying the zone as a
  // dungeon, never on failing to identify it as a raid: a new tier the
  // catalogue has not caught up with also fails to resolve, and dropping that
  // would delete real kills.
  return {
    kills: kills.rows
      .map(mapCharacterMythicKill)
      .filter((kill) => !isNonRaidZone(kill.raidName, kill.bossName)),
    wipes: wipes.rows
      .map(mapCharacterMythicWipe)
      .filter((wipe) => !isNonRaidZone(wipe.raidName, wipe.bossName))
  };
}

/**
 * A tier search can confirm an old exact report that `recentReports` will
 * never return to an ordinary scan. Keep the newest published search's kills
 * for its selected raid across complete ordinary runs. A search is additive
 * (#450), so its snapshot already holds every kill an earlier one confirmed.
 */
export async function loadLatestTierSearchKills(
  client: Queryable,
  key: CharacterKey
): Promise<readonly StoredCharacterMythicKill[]> {
  const result = await client.query<
    CharacterMythicKillRow & { tier_search_raid_id: string }
  >(
    `WITH latest AS (
       SELECT DISTINCT ON (tier_search_raid_id)
              id, tier_search_raid_id
         FROM character_evidence_runs
        WHERE region = $1 AND realm_slug = $2 AND normalized_name = $3
          AND mode = 'tier_search' AND status IN ('complete', 'partial')
        ORDER BY tier_search_raid_id, completed_at DESC, id DESC
     )
     SELECT kill.*, latest.tier_search_raid_id
       FROM latest
       JOIN character_mythic_kills kill ON kill.evidence_run_id = latest.id`,
    [key.region, key.realm, key.name]
  );
  return result.rows
    .map((row) => ({
      kill: mapCharacterMythicKill(row),
      journalRaidId: row.tier_search_raid_id
    }))
    .filter(
      ({ kill, journalRaidId }) =>
        lookupRaidForEvidence(kill)?.raidId === journalRaidId
    )
    .map(({ kill }) => kill);
}

export function killEvidenceIsHydrated(
  kill: {
    killedAt: string;
    parsesReadAt: string | null;
    performance: {
      spec?: unknown;
      damage: { state: string };
      healing: { state: string };
      bossDamage: { state: string };
    };
  },
  beforeIso: string
): boolean {
  return (
    kill.killedAt < beforeIso &&
    (kill.performance.damage.state === "available" ||
    kill.performance.healing.state === "available" ||
    kill.performance.bossDamage.state === "available"
      ? kill.performance.spec !== null
      : kill.parsesReadAt !== null)
  );
}

/** The selected publication's hydration flags, without its display payload. */
export async function loadSchedulingHydratedUrls(
  client: Queryable,
  selected: CompletedEvidenceSelection | null,
  before: Date
): Promise<string[]> {
  if (!selected) return [];
  const { rows } = await client.query<
    Pick<
      CharacterMythicKillRow,
      | "fight_url"
      | "killed_at"
      | "parses_read_at"
      | "spec_name"
      | "spec_icon_url"
      | "damage_parse_state"
      | "damage_percentile"
      | "healing_parse_state"
      | "healing_percentile"
      | "boss_damage_parse_state"
      | "boss_damage_percentile"
    >
  >(
    `SELECT fight_url, killed_at, parses_read_at, spec_name, spec_icon_url,
             damage_parse_state, damage_percentile, healing_parse_state, healing_percentile,
             boss_damage_parse_state, boss_damage_percentile
       FROM character_mythic_kills WHERE evidence_run_id = $1`,
    [selected.snapshotRunId]
  );
  const beforeIso = before.toISOString();
  return [
    ...new Set(
      rows
        .filter((row) =>
          killEvidenceIsHydrated(
            {
              killedAt: row.killed_at.toISOString(),
              parsesReadAt: row.parses_read_at?.toISOString() ?? null,
              performance: {
                ...parsePerformanceValues({
                  spec:
                    row.spec_name === null || row.spec_icon_url === null
                      ? null
                      : { name: row.spec_name, iconUrl: row.spec_icon_url },
                  damage: mapParseMetric(
                    row.damage_parse_state,
                    row.damage_percentile
                  ),
                  healing: mapParseMetric(
                    row.healing_parse_state,
                    row.healing_percentile
                  ),
                  bossDamage: mapParseMetric(
                    row.boss_damage_parse_state,
                    row.boss_damage_percentile
                  )
                }),
                spec:
                  row.spec_name === null || row.spec_icon_url === null
                    ? null
                    : { name: row.spec_name, iconUrl: row.spec_icon_url }
              }
            },
            beforeIso
          )
        )
        .map((row) => row.fight_url)
    )
  ].sort();
}
