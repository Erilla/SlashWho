import type {
  CharacterMythicKillInput,
  CharacterMythicWipeInput,
  CharacterTierBestParseInput,
  CharacterCuttingEdgeInput,
  RaiderIoFirstKillsPublication,
  StagedEvidenceCollection,
  TerminalTier,
  UnreadStoredReports
} from "@slashwho/database";
import type { WarcraftLogsLimitationCode } from "@slashwho/warcraftlogs";

import { terminalTiersFrom, tierBestMarks } from "./terminal-tiers";

/**
 * What a run may name as its shortfall.
 *
 * Wider than `WarcraftLogsLimitationCode` because "our own code threw" is not
 * a Warcraft Logs fact, and the Warcraft Logs package should keep describing
 * only Warcraft Logs. A run whose attempt ended in a fault it cannot expect to
 * survive a retry publishes what it has under `collection_failed` (#292).
 */
export type EvidenceLimitationCode =
  WarcraftLogsLimitationCode | "collection_failed" | "suppressed_character";

/** What one run hands to storage when its collection is done. */
export type EvidencePublication = Readonly<{
  state: "complete" | "partial";
  scanSkipped?: boolean;
  /** Informational: impossible fight times were permanently omitted. */
  omittedInvalidTimestamp?: boolean;
  /** See StagedEvidenceCollection.historyScanResumePage. */
  historyScanResumePage?: number | null;
  historyScanResumeBoundaryReportCode?: string | null;
  // Indexing an optional field carries its `undefined` along, and present
  // but undefined is not absent: storage reads presence to decide whether a
  // run moves the cursor, while the JSON stage drops the key entirely.
  historicAliasProgress?: Exclude<
    StagedEvidenceCollection["historicAliasProgress"],
    undefined
  >;
  rankedBackfillCursor?: Exclude<
    StagedEvidenceCollection["rankedBackfillCursor"],
    undefined
  >;
  limitationCode: EvidenceLimitationCode | null;
  /**
   * The parse limitation this run is judged by: the one that decides whether
   * it retries, and the one a dossier shows.
   */
  parseLimitationCode: EvidenceLimitationCode | null;
  /**
   * Every distinct parse limitation the run raised, including the one above.
   *
   * A run can hit several and only one can be judged by, so the others used
   * to be discarded -- which is how an unmatched ranking identity hid behind
   * `parse_request_cap` until #349. Recorded rather than reported: nothing
   * reads this to make a decision, and that is deliberate, because the moment
   * something does the choice above stops being the single answer.
   */
  parseLimitationCodesSeen: readonly EvidenceLimitationCode[];
  retryAfterAt?: Date | null;
  kills: readonly CharacterMythicKillInput[];
  wipes: readonly CharacterMythicWipeInput[];
  tierBests: readonly CharacterTierBestParseInput[];
  cuttingEdges: readonly CharacterCuttingEdgeInput[];
  /**
   * The run's Raider.IO first kills (#732). Absent when the run did not read
   * the kill list, and storage then carries every stored one forward.
   */
  raiderIoFirstKills?: RaiderIoFirstKillsPublication;
  /**
   * Fight URLs this run asked Warcraft Logs about and got an answer for,
   * whatever the answer was. Storage stamps those kills so a later run can
   * tell them from fights nothing has ever asked about -- which is what stops
   * half the parse budget going on reports that have already said no (#297).
   *
   * Required here, unlike on `publish`, for the same reason
   * `parseLimitationCodesSeen` is: the run that knows what it read must not
   * quietly forget it. A run that read nothing publishes an empty list.
   */
  parsedFightUrls: readonly string[];
  /**
   * Stored reports this run left unread (#847). Absent means none;
   * `"unknown"` only ever comes from a stage that cannot say.
   */
  unreadStoredReports?: UnreadStoredReports | "unknown";
  completedAt: Date;
}>;

/**
 * The stage crosses a JSON boundary, so its two timestamps travel as ISO
 * strings and everything else is the publication verbatim. Nothing derived
 * from the run's credentials is in either direction.
 *
 * `troubledRaidIds` is not part of the publication -- `publish` has no use for
 * it -- but it is the one input terminal marking needs that nothing else in a
 * settled run records, so the stage is the only place it can survive the death
 * of the process that collected it.
 */
export function toStagedCollection(
  publication: EvidencePublication,
  troubledRaidIds: StagedEvidenceCollection["troubledRaidIds"],
  settledTierZones: readonly string[] = [],
  limitationQuery: StagedEvidenceCollection["limitationQuery"] | null = null
): StagedEvidenceCollection {
  return {
    state: publication.state,
    ...(publication.scanSkipped ? { scanSkipped: true } : {}),
    ...(publication.omittedInvalidTimestamp
      ? { omittedInvalidTimestamp: true }
      : {}),
    ...(publication.historyScanResumePage !== undefined
      ? { historyScanResumePage: publication.historyScanResumePage }
      : {}),
    ...(publication.historyScanResumeBoundaryReportCode !== undefined
      ? {
          historyScanResumeBoundaryReportCode:
            publication.historyScanResumeBoundaryReportCode
        }
      : {}),
    ...(publication.historicAliasProgress !== undefined
      ? { historicAliasProgress: publication.historicAliasProgress }
      : {}),
    ...(publication.rankedBackfillCursor !== undefined
      ? { rankedBackfillCursor: publication.rankedBackfillCursor }
      : {}),
    limitationCode: publication.limitationCode,
    parseLimitationCode: publication.parseLimitationCode,
    parseLimitationCodesSeen: publication.parseLimitationCodesSeen,
    retryAfterAt: publication.retryAfterAt
      ? publication.retryAfterAt.toISOString()
      : null,
    kills: publication.kills,
    wipes: publication.wipes,
    tierBests: publication.tierBests,
    cuttingEdges: publication.cuttingEdges,
    ...(publication.raiderIoFirstKills
      ? { raiderIoFirstKills: publication.raiderIoFirstKills }
      : {}),
    parsedFightUrls: publication.parsedFightUrls,
    completedAt: publication.completedAt.toISOString(),
    ...(troubledRaidIds ? { troubledRaidIds } : {}),
    ...(settledTierZones.length > 0 ? { settledTierZones } : {}),
    ...(limitationQuery ? { limitationQuery } : {}),
    ...(publication.unreadStoredReports === "unknown"
      ? {}
      : {
          unreadStoredReports: publication.unreadStoredReports ?? {
            reportCodes: [],
            raidIds: []
          }
        })
  };
}

export function fromStagedCollection(
  staged: StagedEvidenceCollection
): EvidencePublication {
  return {
    state: staged.state,
    ...(staged.scanSkipped ? { scanSkipped: true } : {}),
    ...(staged.omittedInvalidTimestamp
      ? { omittedInvalidTimestamp: true }
      : {}),
    ...(staged.historyScanResumePage !== undefined
      ? { historyScanResumePage: staged.historyScanResumePage }
      : {}),
    ...(staged.historyScanResumeBoundaryReportCode !== undefined
      ? {
          historyScanResumeBoundaryReportCode:
            staged.historyScanResumeBoundaryReportCode
        }
      : {}),
    ...(staged.historicAliasProgress !== undefined
      ? { historicAliasProgress: staged.historicAliasProgress }
      : {}),
    ...(staged.rankedBackfillCursor !== undefined
      ? { rankedBackfillCursor: staged.rankedBackfillCursor }
      : {}),
    limitationCode: staged.limitationCode as EvidenceLimitationCode | null,
    parseLimitationCode:
      staged.parseLimitationCode as EvidenceLimitationCode | null,
    // A stage written before #349 carries no list; the code it was judged by
    // is the whole of what that run recorded, so it stands in for itself.
    parseLimitationCodesSeen: (staged.parseLimitationCodesSeen ??
      (staged.parseLimitationCode
        ? [staged.parseLimitationCode]
        : [])) as readonly EvidenceLimitationCode[],
    ...(staged.retryAfterAt
      ? { retryAfterAt: new Date(staged.retryAfterAt) }
      : {}),
    kills: staged.kills,
    wipes: staged.wipes,
    tierBests: staged.tierBests,
    cuttingEdges: staged.cuttingEdges ?? [],
    ...(staged.raiderIoFirstKills
      ? { raiderIoFirstKills: staged.raiderIoFirstKills }
      : {}),
    // A stage written before this field existed recorded no attempts. Absent
    // is read as empty, which costs the republished run a re-request of the
    // fights it had already answered and nothing else -- unlike
    // `troubledRaidIds` above, where the same reading would settle a tier
    // that was never cleanly read.
    parsedFightUrls: staged.parsedFightUrls ?? [],
    unreadStoredReports: staged.unreadStoredReports ?? "unknown",
    completedAt: new Date(staged.completedAt)
  };
}

/**
 * Which tiers a republished stage is allowed to settle -- the same answer the
 * run that collected it would have reached, computed from the stage alone.
 *
 * Both readers of a stage need this: the re-claimed attempt that republishes
 * one, and the recovery sweep that publishes a stage whose worker died. A
 * republication that stored evidence but settled nothing would make the
 * character re-pay for zones and scan pages it had already earned the right to
 * stop re-querying -- precisely the saving terminal marking exists to make.
 *
 * **A stage with no `troubledRaidIds` settles nothing, and that is not the
 * same as one whose trouble sets are empty.** Stages written before the field
 * existed cannot say which raids they had trouble with, and reading their
 * silence as "none" would mark a troubled raid terminal and freeze the parse
 * gaps that trouble was raised to keep open. Marking nothing costs a re-query;
 * over-marking costs evidence that can only be corrected by a rebuild.
 *
 * Timed from `completedAt` rather than the caller's clock. That is the instant
 * the original run would have used -- it marked moments after publishing --
 * and it is the stricter of the two: a later `at` widens the settled window
 * and could freeze a percentile that was still moving when the scan read it.
 */
export function terminalTiersFromStage(
  staged: StagedEvidenceCollection,
  settleMs: number
): readonly TerminalTier[] {
  if (!staged.troubledRaidIds) return [];
  const completedAt = new Date(staged.completedAt);
  if (Number.isNaN(completedAt.valueOf())) return [];
  // A stage from before #847 that scanned cannot say what it left unread, so
  // it cannot say which raids it saw all of either. A run that did not scan
  // left nothing unread that its marks rest on.
  if (!staged.unreadStoredReports && staged.scanSkipped !== true) {
    return tierBestMarks(staged.settledTierZones ?? []);
  }
  return terminalTiersFrom({
    at: completedAt,
    settleMs,
    kills: staged.kills,
    scanSkipped: staged.scanSkipped === true,
    scanLimitation: staged.limitationCode,
    troubledRaidIds: staged.troubledRaidIds,
    unreadRaidIds: staged.unreadStoredReports?.raidIds ?? [],
    ...(staged.settledTierZones
      ? { settledTierZones: staged.settledTierZones }
      : {})
  });
}
