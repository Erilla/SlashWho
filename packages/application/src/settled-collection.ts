import type {
  CompletedCharacterEvidence,
  EvidenceSettlementKill,
  EvidenceSchedulingReads,
  EvidenceCollectionDomain,
  Repositories,
  TerminalTier
} from "@slashwho/database";
import {
  raidContentWindowOpenedBetween,
  tierBestRaidId,
  type CharacterKey
} from "@slashwho/domain";

import { killParsesAreAsked } from "./asked-parses";

/**
 * How long a settled character may go without a run that asked Raider.IO.
 *
 * A light run never asks it, so it never walks guild attendance, and that walk
 * is how a kill missing from the character's own report history is found. A
 * week bounds how long such a kill can go unfound, and matches how long an
 * empty attendance search is remembered before it is searched again.
 */
export const RAIDER_IO_RECOVERY_RECHECK_MS = 7 * 24 * 60 * 60 * 1_000;

type HeldKillIdentity = Readonly<{
  raidId: string;
  raidName?: string;
  bossName?: string;
  journalBossId?: string | null;
}>;

/** The keys each stored `raidId`'s tier bests are held under. */
function tierBestKeysByRaidId(
  stored: readonly HeldKillIdentity[]
): (raidId: string) => readonly string[] {
  const keys = new Map<string, Set<string>>();
  for (const held of stored) {
    if (held.raidName === undefined) continue;
    const key = tierBestRaidId({ ...held, raidName: held.raidName });
    keys.set(held.raidId, (keys.get(held.raidId) ?? new Set()).add(key));
  }
  return (raidId) => [...(keys.get(raidId) ?? [raidId])];
}

/**
 * Whether collection would ever ask for a stored kill's parses. A `raidId`
 * nothing here names, or one filed under several names, is asked for unless
 * every name says otherwise.
 */
function parsesAskedByRaidId(
  stored: readonly HeldKillIdentity[]
): (kill: EvidenceSettlementKill) => boolean {
  const names = new Map<string, Set<string>>();
  for (const { raidId, raidName } of stored) {
    if (raidName === undefined) continue;
    names.set(raidId, (names.get(raidId) ?? new Set()).add(raidName));
  }
  return ({ raidId, killedAt }) => {
    const known = [...(names.get(raidId) ?? [])];
    return (
      known.length === 0 ||
      known.some((raidName) => killParsesAreAsked({ killedAt, raidName }))
    );
  };
}

export type SettledCollectionEvidence = Pick<
  Repositories["evidence"],
  | "storedEvidenceTiers"
  | "terminalTiers"
  | "hydratedFightUrls"
  | "collectedTierZones"
>;

/**
 * Whether every tier the character holds kills in is finished in every
 * domain: terminal for kills, parses and tier bests, each kill's fight
 * hydrated, and each tier's stored bests collected after its newest kill.
 *
 * The last two are asked only of kills whose parses collection asks for: one
 * outside its raid's content window is never hydrated, so waiting for it would
 * wait for ever. A tier marked with no bests stored has none to wait for
 * either -- it answered with nothing, or was never worth asking (#978).
 *
 * What is left for a run to find is then only a raid night newer than the
 * newest thing held, which the newest page of reports answers.
 */
export async function killTiersAreSettled(options: {
  key: CharacterKey;
  completed: { kills: readonly EvidenceSettlementKill[] };
  /**
   * What names the raid behind each stored `raidId`. Tier bests are settled by
   * rankings zone, which only a kill's names give (#975). A `raidId` nothing
   * here names is looked up as itself.
   */
  stored: readonly HeldKillIdentity[];
  terminal: readonly TerminalTier[];
  /** Fights killed at or after this are still settling, however hydrated. */
  settledBefore: Date;
  evidence: Pick<
    SettledCollectionEvidence,
    "hydratedFightUrls" | "collectedTierZones"
  >;
}): Promise<boolean> {
  const kills = options.completed.kills;
  const askedKills = kills.filter(parsesAskedByRaidId(options.stored));
  const raidIds = new Set(kills.map((kill) => kill.raidId));
  const tierBestKeys = tierBestKeysByRaidId(options.stored);
  const terminalByDomain = new Map<EvidenceCollectionDomain, Set<string>>();
  for (const tier of options.terminal) {
    const raids = terminalByDomain.get(tier.domain) ?? new Set<string>();
    raids.add(tier.raidId);
    terminalByDomain.set(tier.domain, raids);
  }
  if (
    !(["kills", "parses", "tier_bests"] as const).every((domain) =>
      [...raidIds]
        .flatMap((raidId) =>
          domain === "tier_bests" ? tierBestKeys(raidId) : [raidId]
        )
        .every((raidId) => terminalByDomain.get(domain)?.has(raidId))
    )
  )
    return false;

  // One read at a time: `evidence` may be bound to one transaction's client,
  // which runs a single query at once (#1074).
  const hydratedUrls = new Set(
    await options.evidence.hydratedFightUrls(options.key, options.settledBefore)
  );
  if (!askedKills.every((kill) => hydratedUrls.has(kill.fightUrl)))
    return false;

  const zones = new Map(await options.evidence.collectedTierZones(options.key));
  return askedKills.every((kill) =>
    tierBestKeys(kill.raidId).every((key) => {
      const collectedAt = zones.get(key);
      return collectedAt === undefined || collectedAt > kill.killedAt;
    })
  );
}

/**
 * Whether a dossier read that found the character's evidence stale can queue
 * a light run -- the newest page of reports -- instead of a full one (#540).
 *
 * A full run of a settled character already stops at its terminal tiers, so
 * what it adds over a light run is only the pages between the newest page and
 * the newest thing held, which hold nothing new for a character whose last
 * scan was clean. Everything that could make those pages matter sends the
 * read back to a full run:
 *
 * - a snapshot from an older collector, a scan or parse limitation, or a
 *   history scan still resuming from a bookmark, for itself or an alias;
 * - no clean history scan at all, which is also how a pending alias
 *   re-collection presents once `reserve` has cleared its scan;
 * - a raid window that opened after that scan. The new tier has no terminal
 *   mark for anyone yet, so a character that looked settled before it opened
 *   is not settled about it;
 * - any tier the character holds kills in that is not finished in every
 *   domain;
 * - any stored kill or wipe in a raid that is not terminal for kills. A
 *   complete publish keeps such a row only if the run finds it again, and a
 *   full run re-reads those reports by code where a light run does not -- a
 *   wipe-only night a tier search found outside the character's own history
 *   (#435) would otherwise be dropped by the first light run to publish
 *   complete;
 * - no run that asked Raider.IO and got an answer within
 *   `RAIDER_IO_RECOVERY_RECHECK_MS`. Without this a settled character's light
 *   runs would stand in for full ones indefinitely, and attendance recovery
 *   would stop for it until the next tier opened.
 *
 * Read after the reservation, so it sees whatever the reservation itself
 * cleared. The light run cannot drop what it does not re-read: a page-capped
 * scan publishes partial and carries every stored kill forward, and a scan
 * that reaches the floor within its page has re-read everything below it.
 */
export async function staleReadNeedsOnlyNewestPage(options: {
  key: CharacterKey;
  at: Date;
  completed: Pick<CompletedCharacterEvidence, "run"> | null;
  loadKills?: () => Promise<readonly EvidenceSettlementKill[]>;
  completedVersionCurrent: boolean;
  evidence: Pick<
    EvidenceSchedulingReads,
    | "storedEvidenceTiers"
    | "terminalTiers"
    | "lastRaiderIoRecoveryAt"
    | "hydratedFightUrls"
    | "collectedTierZones"
  >;
}): Promise<boolean> {
  const completed = options.completed;
  if (
    completed === null ||
    !options.completedVersionCurrent ||
    completed.run.limitationCode !== null ||
    completed.run.parseLimitationCode !== null
  )
    return false;

  // One at a time, as in `killTiersAreSettled`: the reservation's reads share
  // its transaction's client (#1074).
  const stored = await options.evidence.storedEvidenceTiers(options.key);
  const terminal = await options.evidence.terminalTiers(options.key);
  const recoveredAt = await options.evidence.lastRaiderIoRecoveryAt(
    options.key
  );
  const terminalKillRaids = new Set(
    terminal
      .filter((tier) => tier.domain === "kills")
      .map((tier) => tier.raidId)
  );
  if (
    recoveredAt === null ||
    recoveredAt.getTime() <=
      options.at.getTime() - RAIDER_IO_RECOVERY_RECHECK_MS ||
    [...stored.kills, ...stored.wipes].some(
      (held) => !terminalKillRaids.has(held.raidId)
    ) ||
    stored.lastCleanKillScanAt === undefined ||
    stored.historyScanResumePage !== undefined ||
    (stored.historicAliasProgress ?? []).some(
      (alias) => alias.historyScanResumePage !== undefined
    ) ||
    raidContentWindowOpenedBetween(
      new Date(stored.lastCleanKillScanAt),
      options.at
    )
  )
    return false;

  return killTiersAreSettled({
    key: options.key,
    completed: {
      kills: options.loadKills
        ? await options.loadKills()
        : (completed as CompletedCharacterEvidence).kills
    },
    stored: stored.kills,
    terminal,
    // Every kill is in a terminal tier by the time this is asked, and a tier
    // goes terminal only once all its kills have settled, so no fight here is
    // still moving.
    settledBefore: options.at,
    evidence: options.evidence
  });
}
