import type { TierSearchSignals } from "@slashwho/database";
import { lookupRaidCurrentContentWindow } from "@slashwho/domain";

import { isTierEvidence, TIER_SEARCH_SPACING_MS } from "./tier-search";
import { EMPTY_SEARCH_RECHECK_MS } from "./verified-kills";

/**
 * How long a tier search that found nothing answers later presses, and how
 * long the tier must have been over before it was made (#851). What is stored
 * cannot show that somebody has since uploaded an old night's log, so an empty
 * search is believed for as long as an empty night of attendance is (#434).
 */
export const TIER_SEARCH_SETTLED_MS = EMPTY_SEARCH_RECHECK_MS;

/** An earlier search that answers a press, so no run is made for it. */
export type SettledTierSearch = Readonly<{
  searchedAt: Date;
  /** When a press will search the tier again. */
  searchableAgainAt: Date;
}>;

const placedInTier = (signals: TierSearchSignals, raidId: string): boolean =>
  signals.storedEncounters.some((item) => isTierEvidence(raidId, item));

/**
 * The search that proves another one now would find nothing, or null when
 * nothing does (#851). Stored attendance being complete is not that proof: a
 * later run then goes on with an unfinished ranked walk, and finds kills.
 *
 * A search asks Warcraft Logs for the character's rankings in the tier, and
 * walks guild attendance only for a character something places there (#733).
 * So one that read every ranking and walked no guild, because nothing placed
 * the character in the tier, has nothing left to ask. That holds while all of
 * these do, and any that cannot be shown means a run:
 *
 * - it completed with no limitation, under the current evidence rules;
 * - its ranked walk went from start to end in the one run, and its attendance
 *   is recorded as complete with no request, by the attempt that published;
 * - no kill or wipe of the tier is stored now, by it or by anything since;
 * - no former name has been linked since, which could prove a report it read;
 * - nothing is being collected that might yet store one;
 * - the tier had been over for `TIER_SEARCH_SETTLED_MS` when it was made, and
 *   it is itself no older than that.
 *
 * A search that did walk guilds is never proof. The guilds it walked are not
 * stored, and one it found on the way was not walked at all.
 */
export function settledTierSearch(
  signals: TierSearchSignals,
  raidId: string,
  at: Date
): SettledTierSearch | null {
  const search = signals.newestSearch;
  if (signals.active || search?.status !== "complete") return null;
  if (
    !search.currentVersion ||
    !search.wholeRankedWalk ||
    search.attendanceOutcome !== "complete" ||
    search.attendanceRequests !== 0
  ) {
    return null;
  }
  const searchedAt = search.createdAt.getTime();
  const age = at.getTime() - searchedAt;
  // Inside the spacing the reservation answers it, as a recent search.
  if (!(age >= TIER_SEARCH_SPACING_MS && age < TIER_SEARCH_SETTLED_MS)) {
    return null;
  }
  const endsAt = lookupRaidCurrentContentWindow(raidId)?.endsAt;
  if (!endsAt || !(Date.parse(endsAt) + TIER_SEARCH_SETTLED_MS <= searchedAt)) {
    return null;
  }
  if (
    signals.formerNameAddedAt !== null &&
    signals.formerNameAddedAt >= search.createdAt
  ) {
    return null;
  }
  if (placedInTier(signals, raidId)) return null;
  return {
    searchedAt: search.createdAt,
    searchableAgainAt: new Date(searchedAt + TIER_SEARCH_SETTLED_MS)
  };
}

/**
 * What a search nobody has measured is taken to cost when nothing places the
 * character in the tier: more than one known to have found nothing, less than
 * any walk of a guild. These two only put searches in order.
 */
const UNMEASURED_SEARCH_REQUESTS = 15;
const REQUESTS_PER_GUILD = 6;

/**
 * Roughly how many requests searching the tier would make, to run a press's
 * short searches before its long ones (#851). A guess: it decides an order
 * and nothing else.
 */
export function expectedTierSearchRequests(
  signals: TierSearchSignals | undefined,
  raidId: string
): number {
  if (!signals) return UNMEASURED_SEARCH_REQUESTS;
  const last =
    signals.lastRequests === null
      ? UNMEASURED_SEARCH_REQUESTS
      : signals.attendanceSkipped
        ? signals.lastRequests - (signals.lastAttendanceRequests ?? 0)
        : signals.lastRequests;
  if (signals.attendanceSkipped || !placedInTier(signals, raidId)) return last;
  // At least its guilds' share, whatever the last search made: that one may
  // have reused a walk an alt had just paid for.
  return Math.max(
    last,
    UNMEASURED_SEARCH_REQUESTS +
      REQUESTS_PER_GUILD * Math.max(1, signals.knownGuilds)
  );
}
