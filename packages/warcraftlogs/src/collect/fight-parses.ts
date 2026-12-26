import { isLimitation } from "../decode/primitives";
import {
  canonicalRankingCharacterIdsByIdentity,
  decodeCanonicalIdentityIds,
  decodeRankingRows,
  normalizedPerformance,
  rowsUnderFormerName,
  type RankingIdentity,
  type RankingRow,
  type RankingScope,
  type UnclaimedRankings
} from "../decode/rankings";
import { toParseLimitation, type ParseLedger } from "../parse-ledger";
import {
  rankingCharacterIdentityQuery,
  reportFightParsesQuery,
  reportRankedCharactersQuery
} from "../queries";
import type {
  WarcraftLogsLimitation,
  WarcraftLogsParseGroupPlan as ParseGroupPlan
} from "../types";
import { unavailableOnTimeout, type CollectionRun } from "./context";

type DecodedGroup = Readonly<{
  group: RankingScope;
  decoded: Extract<
    ReturnType<typeof decodeRankingRows>,
    { identities: readonly RankingIdentity[] }
  >;
}>;

/**
 * A report asked whose its rows are now, and the character's own among them:
 * none when it paired nobody with the current ID (#784).
 */
type FormerNameGroup = Readonly<{
  group: RankingScope;
  rows: readonly RankingRow[];
}>;

/** Report rankings read so far, waiting on the shared identity lookup. */
export type FightParseHydration = Readonly<{
  plan: ParseGroupPlan;
  /** Already proved by their own report, so they wait on no lookup. */
  formerNameGroups: readonly FormerNameGroup[];
  decodedGroups: readonly DecodedGroup[];
  identities: ReadonlyMap<number, RankingIdentity>;
}>;

/**
 * Every raid a group's fights belong to, so a failure can be attributed to the
 * tiers it actually touched rather than to the whole run.
 */
function troubleGroups(
  ledger: ParseLedger,
  plan: ParseGroupPlan,
  scopes: Iterable<RankingScope>
): void {
  for (const scope of scopes) {
    for (const raidId of plan.raidIds.get(scope.reportCode) ?? []) {
      ledger.troubleParses(raidId);
    }
  }
}

/**
 * Only a group that reached an answer is marked: a read cut short by the
 * budget, by rate limiting or by a response the decoder rejected learned
 * nothing about its fights.
 */
function markGroupsRead(
  ledger: ParseLedger,
  plan: ParseGroupPlan,
  scopes: Iterable<RankingScope>
): void {
  for (const scope of scopes) {
    for (const fightUrl of plan.fightUrls.get(scope.reportCode) ?? []) {
      ledger.markParsed(fightUrl);
    }
  }
}

/**
 * How many report requests are in flight at once (#850). Points are charged
 * per report whichever way they are sent, so overlapping them saves only
 * time. They stay one report a request because the transport fails a whole
 * document on any GraphQL error: aliased, one private report would throw away
 * every answer paid for beside it.
 */
export const FIGHT_PARSE_CONCURRENCY = 4;

/** What one report's request came to. */
type GroupOutcome =
  | Readonly<{ kind: "decoded"; decoded: DecodedGroup["decoded"] }>
  | Readonly<{ kind: "former_name"; rows: readonly RankingRow[] }>
  | Readonly<{
      kind: "limited";
      limitation: WarcraftLogsLimitation;
      /** The report answered, with nobody in it matching this character. */
      answered: boolean;
      /** Whether the next report could be expected to fail the same way. */
      stops: boolean;
    }>;

/**
 * Whether a failed request speaks for the report it asked about and nothing
 * else. Read before `toParseLimitation`, which drops what tells a zone
 * nobody is ranked in from an outage. A refused token, a timeout, a throttle,
 * an HTTP 403 or 404 and a body that is not JSON are the service's, and stop
 * the run asking.
 */
function concernsOneReport(limitation: WarcraftLogsLimitation): boolean {
  return (
    !limitation.fromHttpStatus &&
    (limitation.code === "private" ||
      limitation.code === "not_found" ||
      limitation.failureCode === "unranked_zone")
  );
}

/**
 * Whether asking for this report again would only fail again. Both read as
 * `parse_unavailable`, whose retry has no attempt limit, so one such report
 * could keep an otherwise finished character collecting. A private report
 * needs no mark: its own code earns no retry. An HTTP 404 is the API's, and
 * keeps its retry.
 */
function neverReadable(limitation: WarcraftLogsLimitation): boolean {
  return (
    !limitation.fromHttpStatus &&
    (limitation.code === "not_found" ||
      limitation.failureCode === "unranked_zone")
  );
}

/** A request about one report that did not succeed. */
function failedRequest(limitation: WarcraftLogsLimitation): GroupOutcome {
  const parse = toParseLimitation(limitation);
  return {
    kind: "limited",
    limitation: neverReadable(limitation)
      ? { ...parse, retryable: false }
      : parse,
    answered: false,
    stops: !concernsOneReport(limitation)
  };
}

/**
 * What a former name's rows come to without the current ID to pair them by.
 * Null when there is nothing to come back for: Warcraft Logs does not have the
 * profile or keeps it private, or it answered with somebody else's. Any other
 * failure says nothing about the profile, so the fights stay unread.
 */
function unresolvedProfile(
  limitation: WarcraftLogsLimitation | undefined
): GroupOutcome | null {
  if (!limitation) return null;
  const answered =
    !limitation.fromHttpStatus &&
    (limitation.code === "not_found" || limitation.code === "private");
  return answered
    ? null
    : {
        kind: "limited",
        limitation: toParseLimitation(limitation),
        answered: false,
        stops: false
      };
}

/** Asks a report which of its rows are the character's (#784). */
async function readFormerNameRows(
  run: CollectionRun,
  group: RankingScope,
  characterId: number,
  unclaimed: UnclaimedRankings
): Promise<GroupOutcome> {
  const { options } = run;
  const ranked = await run.counted("fight_parses", () =>
    run.ctx
      .graphql(
        reportRankedCharactersQuery,
        { code: group.reportCode },
        options.signal
      )
      .catch(unavailableOnTimeout(options.signal))
  );
  if (ranked.kind !== "success") return failedRequest(ranked);
  const rows = rowsUnderFormerName(
    ranked.value,
    group.reportCode,
    characterId,
    unclaimed
  );
  return isLimitation(rows)
    ? { kind: "limited", limitation: rows, answered: false, stops: false }
    : { kind: "former_name", rows };
}

async function readGroup(
  run: CollectionRun,
  group: RankingScope
): Promise<GroupOutcome> {
  const { key, options } = run;
  const rankings = await run.counted("fight_parses", () =>
    run.ctx
      .graphql(
        reportFightParsesQuery,
        { code: group.reportCode, fightIDs: [...group.fights.keys()] },
        options.signal
      )
      .catch(unavailableOnTimeout(options.signal))
  );
  if (rankings.kind !== "success") return failedRequest(rankings);
  const decoded = decodeRankingRows(
    rankings.value,
    group,
    key,
    run.ctx.caches.realms
  );
  if (!isLimitation(decoded)) return { kind: "decoded", decoded };
  // An unmatched identity is an answer: the report ranked others and none of
  // them was this character, so there is nothing here to come back for.
  // Recording it is what stops the retry #350 introduced from re-asking the
  // same question every run (#297). Structural drift is not an answer -- it
  // says only that we could not read the response -- so those fights stay
  // eligible. Neither says anything about the next report.
  const answered = decoded.code === "parse_identity_unmatched";
  return {
    kind: "limited",
    limitation: decoded,
    answered,
    stops: !answered && decoded.code !== "parse_schema_drift"
  };
}

/**
 * Reads each report group's rankings, one request a report and up to
 * `FIGHT_PARSE_CONCURRENCY` at once, keeping one request of `parseRequestCap`
 * back for the identity lookup that follows. A report whose players do not
 * include the current name is asked, straight after, whose its rows are now.
 *
 * A failure that is not one report's own stops new requests. Those already
 * sent are paid for, so they are waited for and their answers kept. Requests
 * start in plan order and outcomes reach the ledger in plan order, whichever
 * answer arrived first.
 */
export async function hydrateFightParses(
  run: CollectionRun,
  ledger: ParseLedger
): Promise<FightParseHydration> {
  const { options } = run;
  const plan = options.plan.parseGroups([...run.kills.values()]);
  const { groups } = plan;
  const outcomes = new Map<number, GroupOutcome>();
  let next = 0;
  let stopped = false;
  let capped = false;
  let thrown: { error: unknown } | undefined;
  const { characterId } = options;
  // Reports whose first answer is awaited. Any of them may need a second
  // request, once there is an ID to pair rows by.
  let unanswered = 0;
  const requestsLeft = () => options.parseRequestCap - 1 - run.parseRequests;

  /** What a report came to, or undefined when it was left half read. */
  const readWhole = async (
    group: RankingScope
  ): Promise<GroupOutcome | undefined> => {
    let outcome: GroupOutcome;
    unanswered += 1;
    try {
      outcome = await readGroup(run, group);
    } finally {
      unanswered -= 1;
    }
    if (outcome.kind !== "decoded" || !outcome.decoded.unclaimed)
      return outcome;
    if (characterId === undefined)
      return unresolvedProfile(options.characterIdLimitation) ?? outcome;
    if (stopped) return undefined;
    if (requestsLeft() <= 0) {
      capped = true;
      return undefined;
    }
    run.parseRequests += 1;
    return readFormerNameRows(
      run,
      group,
      characterId,
      outcome.decoded.unclaimed
    );
  };

  const readUntilStopped = async (): Promise<void> => {
    while (!stopped && next < groups.length) {
      // Reserve one request for the shared canonical identity lookup, so a
      // cap of N spends N-1 requests on rankings and one on identities. The
      // request is counted before anything is awaited, so readers cannot
      // both take the last one.
      if (requestsLeft() <= 0) {
        capped = true;
        return;
      }
      // Near the cap, leave each unanswered report the second request it may
      // need. Without this, four first requests could spend a small cap on
      // every run and finish nothing (#784). What they turn out not to need
      // goes to the next report, read by whichever reader is still waiting.
      if (
        characterId !== undefined &&
        unanswered > 0 &&
        requestsLeft() < unanswered + 2
      ) {
        return;
      }
      const index = next;
      next += 1;
      run.parseRequests += 1;
      try {
        const outcome = await readWhole(groups[index]!);
        if (!outcome) continue;
        outcomes.set(index, outcome);
        if (outcome.kind === "limited" && outcome.stops) stopped = true;
      } catch (error) {
        stopped = true;
        thrown ??= { error };
      }
    }
  };
  // Every reader ends before this returns or throws, so no request outlives
  // the run that is charged for it.
  await Promise.all(
    Array.from({ length: FIGHT_PARSE_CONCURRENCY }, readUntilStopped)
  );
  if (thrown) throw thrown.error;

  const decodedGroups: DecodedGroup[] = [];
  const formerNameGroups: FormerNameGroup[] = [];
  const identities = new Map<number, RankingIdentity>();
  const unread: RankingScope[] = [];
  for (const [index, group] of groups.entries()) {
    const outcome = outcomes.get(index);
    if (!outcome) {
      unread.push(group);
    } else if (outcome.kind === "limited") {
      ledger.raise(outcome.limitation, "fight_parses");
      if (outcome.answered) markGroupsRead(ledger, plan, [group]);
      troubleGroups(ledger, plan, [group]);
    } else if (outcome.kind === "former_name") {
      formerNameGroups.push({ group, rows: outcome.rows });
    } else {
      decodedGroups.push({ group, decoded: outcome.decoded });
      for (const identity of outcome.decoded.identities)
        identities.set(identity.id, identity);
    }
  }
  if (capped) {
    ledger.raise(
      { kind: "limitation", code: "parse_request_cap" },
      "fight_parses"
    );
  }
  // Read by nobody, so none of the tiers those reports belong to may settle
  // on this run.
  troubleGroups(ledger, plan, unread);
  return { plan, formerNameGroups, decodedGroups, identities };
}

/**
 * Writes one report's percentiles for the character onto the run's kills, and
 * records its fights as read. Returns the limitation when it cannot.
 */
function applyRows(
  run: CollectionRun,
  ledger: ParseLedger,
  plan: ParseGroupPlan,
  group: RankingScope,
  rows: readonly RankingRow[],
  characterIds: readonly number[]
): WarcraftLogsLimitation | undefined {
  const performance = normalizedPerformance(
    rows,
    characterIds,
    [...group.fights.keys()],
    run.options.className
  );
  if (isLimitation(performance)) return performance;
  markGroupsRead(ledger, plan, [group]);
  for (const [fightId, value] of performance) {
    for (const [fightUrl, kill] of run.kills) {
      if (kill.reportCode === group.reportCode && kill.fightId === fightId) {
        run.kills.set(fightUrl, { ...kill, performance: value });
      }
    }
  }
  return undefined;
}

/**
 * Writes the percentiles of reports that ranked the character under a former
 * name (#784). Each report has already tied its rows to the current profile,
 * so they need no canonical lookup, and none that fails can cost them. Asked
 * by the old ID, that lookup may answer with the current name, which would
 * read as drift. A report that paired nobody has its answer too.
 */
function applyFormerNames(
  run: CollectionRun,
  ledger: ParseLedger,
  { plan, formerNameGroups }: FightParseHydration
): void {
  for (const { group, rows } of formerNameGroups) {
    if (rows.length === 0) {
      markGroupsRead(ledger, plan, [group]);
      continue;
    }
    const limitation = applyRows(run, ledger, plan, group, rows, [
      ...new Set(rows.map((row) => row.characterId))
    ]);
    if (limitation) {
      ledger.raise(limitation, "fight_parses");
      troubleGroups(ledger, plan, [group]);
    }
  }
}

/**
 * Confirms every ranked identity against Warcraft Logs' canonical record in
 * one request, then writes the requested character's percentiles onto the
 * run's kills.
 */
export async function applyCanonicalIdentities(
  run: CollectionRun,
  ledger: ParseLedger,
  hydration: FightParseHydration
): Promise<void> {
  const { key, options } = run;
  const { plan, decodedGroups, identities } = hydration;
  applyFormerNames(run, ledger, hydration);
  const groups = decodedGroups.map(({ group }) => group);
  if (identities.size === 0) {
    // Every group that was read ranked nobody at all, so there is no
    // identity to canonicalise and nothing further to ask. Each of those
    // fights has its answer.
    markGroupsRead(ledger, plan, groups);
    return;
  }
  if (run.parseRequests >= options.parseRequestCap) {
    ledger.raise(
      { kind: "limitation", code: "parse_request_cap" },
      "ranking_identities",
      { preferExisting: true }
    );
    // The identity lookup is shared, so without it no decoded group gets
    // its performance applied: every tier they cover was read incompletely.
    troubleGroups(ledger, plan, groups);
    return;
  }
  const canonicalIdentities = [...identities.values()];
  const canonical = await run.counted("ranking_identities", () =>
    run.ctx
      .graphql(
        rankingCharacterIdentityQuery(canonicalIdentities),
        Object.fromEntries(
          canonicalIdentities.map((identity, index) => [
            `character${index}`,
            identity.id
          ])
        ),
        options.signal
      )
      .catch(unavailableOnTimeout(options.signal))
  );
  if (canonical.kind !== "success") {
    ledger.raise(toParseLimitation(canonical), "ranking_identities");
    troubleGroups(ledger, plan, groups);
    return;
  }
  const canonicalIds = decodeCanonicalIdentityIds(
    canonical.value,
    canonicalIdentities,
    run.ctx.caches.realms
  );
  if (isLimitation(canonicalIds)) {
    ledger.raise(canonicalIds, "ranking_identities");
    troubleGroups(ledger, plan, groups);
    return;
  }
  for (const [index, { group, decoded }] of decodedGroups.entries()) {
    const requestedIds = canonicalRankingCharacterIdsByIdentity(
      canonicalIds,
      decoded.identities,
      decoded.actors,
      key,
      run.ctx.caches.realms
    );
    if (isLimitation(requestedIds)) {
      ledger.raise(requestedIds, "ranking_identities");
      troubleGroups(ledger, plan, [group]);
      continue;
    }
    // No ranked appearance by this character in this report is an ordinary
    // gap - an unranked fight, or a report that ranks nobody - so the group
    // is left unparsed without a limitation. It is still an answer, so the
    // fights are recorded as read.
    if (requestedIds.length === 0) {
      markGroupsRead(ledger, plan, [group]);
      continue;
    }
    const limitation = applyRows(
      run,
      ledger,
      plan,
      group,
      decoded.rows,
      requestedIds
    );
    if (limitation) {
      ledger.raise(limitation, "ranking_identities");
      troubleGroups(ledger, plan, groups.slice(index));
      break;
    }
  }
}
