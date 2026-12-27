import type { CharacterKey } from "@slashwho/domain";

import { isLimitation, validCharacterKey, record } from "../decode/primitives";
import {
  decodedRankedKills,
  rankedCharacterName,
  historicEncounterIds,
  historicReportRefs,
  historicZoneIds
} from "../decode/ranked-backfill";
import { learnRankedRealms } from "../decode/realms";
import {
  characterLookup,
  characterVariables,
  historicEncounterRankingsQuery,
  historicRankedReportQuery,
  historicRaidZonesQuery,
  historicZoneRankingsQuery
} from "../queries";
import type { GraphqlResult } from "../transport";
import type {
  WarcraftLogsFirstKillEvidence,
  WarcraftLogsLimitation,
  WarcraftLogsQueryType,
  WarcraftLogsRankedBackfillCursor,
  WarcraftLogsRankedBackfillResult
} from "../types";
import {
  observedRequest,
  skippedAfterTimeout,
  type ClientContext,
  type RankedKillOptions
} from "./context";

// How long the zone catalogue is reused; it changes only with a new raid.
const SHARED_ZONES_TTL_MS = 6 * 60 * 60_000;

// Reports that rank nobody, read without proving any, before the walk stops
// reading a scope's reports while it has accepted no kill (#742).
const UNPROVABLE_READS = 3;

// Failed reads of one report, in as many runs, before the walk goes on
// without it (#1063). Only the first can be counted during an outage: each
// later one is counted only after another report was read in the same run.
const REPORT_ATTEMPTS = 3;

// How much longer each run that could read no other report either waits, and
// the most it waits. Such a walk cannot move on, so it slows down instead.
const UNREADABLE_WAIT_MS = 15 * 60_000;
const UNREADABLE_WAIT_MAX_MS = 6 * 60 * 60_000;

/** What a report's read says about the report, rather than the service. */
type ReportRead =
  | Readonly<{ kind: "read"; value: unknown }>
  /** Deleted or private: Warcraft Logs answered, and there is no kill in it. */
  | Readonly<{ kind: "gone" }>
  | Readonly<{ kind: "failed"; limitation: WarcraftLogsLimitation }>;

/**
 * An HTTP 403 or 404 is the API refusing the request, as an outage does, and
 * says nothing of the report. It is a failure to retry, not a report gone.
 */
function reportRead(result: GraphqlResult): ReportRead {
  if (result.kind === "success") return { kind: "read", value: result.value };
  if (result.code !== "not_found" && result.code !== "private")
    return { kind: "failed", limitation: result };
  return result.fromHttpStatus
    ? {
        kind: "failed",
        limitation: { kind: "limitation", code: "unavailable" }
      }
    : { kind: "gone" };
}

/**
 * Whether a failed read could be the report's own doing. A throttle and
 * refused credentials never are, and an unreadable body is drift, which no
 * later run retries.
 */
function mayBeReportsOwn(limitation: WarcraftLogsLimitation): boolean {
  return limitation.code === "unavailable" && limitation.failureCode !== "auth";
}

type RankedRef = Readonly<{ code: string; fightId: number; spec?: string }>;

/**
 * Walks a character's historical Mythic rankings in one raid to the reports
 * behind them, hydrating each ranked fight. Resumable: a capped walk returns
 * the cursor to continue from. A report that keeps failing while others can
 * be read is skipped, and the finished walk then carries a limitation that no
 * later run retries (#1063).
 */
export async function getRankedKillReports(
  ctx: ClientContext,
  requestedKey: CharacterKey,
  options: RankedKillOptions
): Promise<WarcraftLogsRankedBackfillResult> {
  const key = validCharacterKey(requestedKey);
  const { realms } = ctx.caches;
  // Names the read a limitation stopped. A decoder check fails on a request
  // that succeeded, so `onRequest` alone never attributes schema drift.
  const noteLimitation = (
    query: WarcraftLogsQueryType,
    limitation: WarcraftLogsLimitation
  ): WarcraftLogsLimitation => {
    try {
      options.onLimitation?.(query, limitation.code);
    } catch {
      /* Observation never changes evidence. */
    }
    return limitation;
  };
  if (!Number.isSafeInteger(options.requestCap) || options.requestCap < 0) {
    return noteLimitation("zone_rankings", {
      kind: "limitation",
      code: "request_cap"
    });
  }
  if (
    options.cursor &&
    options.cursor.journalRaidId !== options.journalRaidId
  ) {
    return noteLimitation("zone_rankings", {
      kind: "limitation",
      code: "schema_drift"
    });
  }
  const lookup = characterLookup(key, options.characterId);
  let spent = 0;
  const kills = new Map<string, WarcraftLogsFirstKillEvidence>();
  let progress: WarcraftLogsRankedBackfillCursor = options.cursor ?? {
    journalRaidId: options.journalRaidId,
    ...(options.characterId ? { characterId: options.characterId } : {}),
    zoneIds: [],
    zonesLoaded: false,
    zoneIndex: 0,
    encounterIds: [],
    encountersLoaded: false,
    encounterIndex: 0,
    metricIndex: 0,
    reportIndex: 0
  };
  // A cursor saved by the first ranked backfill named zones but not their
  // partitions. Restart discovery so it cannot silently skip older ranks.
  if (progress.zonesLoaded && !progress.partitionIds) {
    progress = {
      ...progress,
      zoneIds: [],
      zonesLoaded: false,
      zoneIndex: 0,
      encounterIds: [],
      encountersLoaded: false,
      encounterIndex: 0,
      metricIndex: 0,
      reportIndex: 0
    };
  }
  const acceptedFights = new Set(progress.acceptedFightKeys ?? []);
  const skippedReports = new Set(progress.skippedReportCodes ?? []);
  // The names the character was ranked under in the reports accepted here.
  const rankedNames = new Map<
    string,
    Readonly<{ name: string; realm: string }>
  >();
  // Whether the walk left reports unread because those it read could prove
  // nothing (#742). Unread is not the same as searched and found empty.
  let unreadReports = false;
  const extras = () => ({
    ...(rankedNames.size > 0 ? { rankedNames: [...rankedNames.values()] } : {}),
    ...(unreadReports ? { unreadReports: true as const } : {})
  });
  // What proves a report that ranks nobody: a name the character is known by
  // on its ranked fight (#742).
  const knownNames = () => [
    { name: key.name, realm: key.realm },
    ...(options.formerNames ?? []),
    ...rankedNames.values()
  ];
  const accept = (decoded: readonly WarcraftLogsFirstKillEvidence[]) => {
    for (const kill of decoded) {
      acceptedFights.add(`${kill.reportCode}:${kill.fightId}`);
      kills.set(kill.fightUrl, kill);
    }
  };
  type Scope = Readonly<{ zoneId: number; encounterIds: readonly number[] }>;
  const decode = (value: unknown, ref: RankedRef, scope: Scope) =>
    decodedRankedKills(
      value,
      {
        code: ref.code,
        ranked: ref,
        zoneId: scope.zoneId,
        encounterIds: scope.encounterIds,
        characterId: progress.characterId!,
        journalRaidId: options.journalRaidId,
        region: key.region,
        knownNames: knownNames()
      },
      realms
    );
  // Reports that rank nobody and that none of their ranked fights has proved
  // yet, by scope and code, with every ranked fight of theirs seen so far.
  // Each is decoded again, with no read, when a later ranking names it and
  // whenever the walk proves a new name or learns a realm's spelling, so what
  // it credits does not depend
  // on the order it met them in (#742).
  const unproved = new Map<
    string,
    Scope & { value: unknown; refs: RankedRef[] }
  >();
  const proveAgain = (): WarcraftLogsLimitation | undefined => {
    for (const [entryKey, entry] of unproved) {
      for (const ref of entry.refs) {
        const decoded = decode(entry.value, ref, entry);
        if (isLimitation(decoded)) return decoded;
        if (decoded.length > 0) {
          unproved.delete(entryKey);
          accept(decoded);
          break;
        }
      }
    }
    return undefined;
  };
  const limited = (
    query: WarcraftLogsQueryType,
    limitation: WarcraftLogsLimitation
  ): WarcraftLogsRankedBackfillResult => ({
    kind: "evidence",
    kills: [...kills.values()],
    ...extras(),
    cursor: { ...progress, acceptedFightKeys: [...acceptedFights] },
    limitation: noteLimitation(query, limitation)
  });
  const request = async (
    category: WarcraftLogsQueryType,
    query: string,
    variables: Record<string, string | number>
  ): Promise<GraphqlResult | null> => {
    if (spent >= options.requestCap) return null;
    spent += 1;
    return observedRequest(ctx.monotonic, options.onRequest, category, () =>
      ctx.graphql(query, variables, options.signal)
    );
  };
  /**
   * Another report to read, to tell one that fails from an outage: the last
   * that answered, then others the character is ranked in. Each run that
   * could not read the one it chose moves on to the next, since that one may
   * be broken too. Undefined when the zone ranks the character in no other.
   */
  const otherReport = async (
    failing: Readonly<{ code: string; unanswered: number }>,
    refs: readonly RankedRef[],
    partition: number
  ): Promise<
    | Readonly<{ kind: "report"; code: string | undefined }>
    | WarcraftLogsLimitation
  > => {
    const codes = new Set<string>();
    const add = (code: string | undefined) => {
      if (code && code !== failing.code && !skippedReports.has(code))
        codes.add(code);
    };
    add(
      progress.answeredReportCode ??
        progress.acceptedFightKeys?.at(-1)?.split(":")[0]
    );
    for (const ref of refs) add(ref.code);
    for (const encounterId of progress.encounterIds) {
      for (const metric of ["hps", "dps"] as const) {
        if (codes.size > failing.unanswered) break;
        // Two requests are kept to read the one chosen and the failing one,
        // or a small cap would end every run here with nothing learnt.
        if (codes.size > 0 && options.requestCap - spent <= 2) break;
        // `refs` is this ranking, just asked for.
        if (
          encounterId === progress.encounterIds[progress.encounterIndex] &&
          (metric === "hps" ? 0 : 1) === progress.metricIndex
        )
          continue;
        const ranking = await request(
          "zone_rankings",
          historicEncounterRankingsQuery(metric),
          { characterId: progress.characterId!, encounterId, partition }
        );
        if (!ranking) return { kind: "limitation", code: "request_cap" };
        if (ranking.kind !== "success") return ranking;
        for (const ref of historicReportRefs(ranking.value) ?? [])
          add(ref.code);
      }
    }
    return {
      kind: "report",
      code: [...codes][failing.unanswered % Math.max(1, codes.size)]
    };
  };
  if (!progress.zonesLoaded) {
    const shared = ctx.caches.zones;
    const zones =
      shared && ctx.monotonic() - shared.at < SHARED_ZONES_TTL_MS
        ? { kind: "success" as const, value: shared.value }
        : await request("zone_rankings", historicRaidZonesQuery, {});
    if (!zones)
      return limited("zone_rankings", {
        kind: "limitation",
        code: "request_cap"
      });
    if (zones.kind !== "success") return limited("zone_rankings", zones);
    const scopes = historicZoneIds(zones.value, options.journalRaidId);
    if (!scopes)
      return limited("zone_rankings", {
        kind: "limitation",
        code: "schema_drift"
      });
    // Kept only once it has decoded, so a drifted answer is asked again.
    if (shared?.value !== zones.value) {
      ctx.caches.zones = { value: zones.value, at: ctx.monotonic() };
    }
    progress = { ...progress, ...scopes, zonesLoaded: true };
  }
  while (progress.zoneIndex < progress.zoneIds.length) {
    const zoneId = progress.zoneIds[progress.zoneIndex]!;
    // One read covers every kill of the zone's ranked encounters in a
    // report, so a report is read at most once a zone. Per zone, because a
    // zone walked again under another partition ranks other encounters.
    // Each read report's Mythic kill fights, or "gone" for one Warcraft
    // Logs no longer serves.
    const readReports = new Map<string, ReadonlySet<number> | "gone">();
    // Reads of reports that rank nobody and credited nothing, in this zone
    // and partition. A tier whose logs predate `rankedCharacters` and hold
    // no known name can prove none of its reports: Tomb of Sargeras read 48
    // for nothing, about 100 points a press. So once a few have shown that,
    // while the walk has accepted no kill and this scope has read no report
    // that ranks anyone, the scope's remaining reports go unread (#742).
    // Counted per scope: partitions run oldest first, and a later one's logs
    // may rank the character, or teach the walk a former name.
    let unprovableReads = 0;
    let rankingReports = false;
    const partition = progress.partitionIds?.[progress.zoneIndex];
    if (partition === undefined)
      return limited("zone_rankings", {
        kind: "limitation",
        code: "schema_drift"
      });
    if (!progress.encountersLoaded) {
      const ranking = await request(
        "zone_rankings",
        historicZoneRankingsQuery(lookup),
        {
          ...characterVariables(lookup),
          zoneId,
          partition
        }
      );
      if (!ranking)
        return limited("zone_rankings", {
          kind: "limitation",
          code: "request_cap"
        });
      if (ranking.kind !== "success") return limited("zone_rankings", ranking);
      const found = historicEncounterIds(ranking.value, options.characterId);
      if (!found)
        return limited("zone_rankings", {
          kind: "limitation",
          code: "schema_drift"
        });
      const only = progress.zoneEncounterIds?.[progress.zoneIndex] ?? null;
      progress = {
        ...progress,
        characterId: found.id,
        encounterIds: only
          ? found.encounters.filter((id) => only.includes(id))
          : found.encounters,
        encountersLoaded: true
      };
    }
    while (progress.encounterIndex < progress.encounterIds.length) {
      const encounterId = progress.encounterIds[progress.encounterIndex]!;
      for (
        ;
        progress.metricIndex < 2;
        progress = {
          ...progress,
          metricIndex: progress.metricIndex + 1,
          reportIndex: 0
        }
      ) {
        const metric = progress.metricIndex === 0 ? "hps" : "dps";
        const ranking = await request(
          "zone_rankings",
          historicEncounterRankingsQuery(metric),
          {
            characterId: progress.characterId!,
            encounterId,
            partition
          }
        );
        if (!ranking)
          return limited("zone_rankings", {
            kind: "limitation",
            code: "request_cap"
          });
        if (ranking.kind !== "success")
          return limited("zone_rankings", ranking);
        const refs = historicReportRefs(ranking.value);
        if (!refs)
          return limited("zone_rankings", {
            kind: "limitation",
            code: "schema_drift"
          });
        for (
          ;
          progress.reportIndex < refs.length;
          progress = { ...progress, reportIndex: progress.reportIndex + 1 }
        ) {
          const ref = refs[progress.reportIndex]!;
          const fightKey = `${ref.code}:${ref.fightId}`;
          if (acceptedFights.has(fightKey)) continue;
          if (skippedReports.has(ref.code)) continue;
          const scope = { zoneId, encounterIds: progress.encounterIds };
          const entryKey = `${progress.zoneIndex}\0${ref.code}`;
          const read = readReports.get(ref.code);
          if (read !== undefined) {
            if (read === "gone") continue;
            // The ranking names a Mythic kill of a report whose kills were
            // read without it: not the report the ranking described.
            if (!read.has(ref.fightId)) {
              return limited("report_hydration", {
                kind: "limitation",
                code: "schema_drift"
              });
            }
            const entry = unproved.get(entryKey);
            if (!entry) continue;
            entry.refs.push(ref);
            const decoded = decode(entry.value, ref, scope);
            if (isLimitation(decoded))
              return limited("report_hydration", decoded);
            if (decoded.length > 0) {
              unproved.delete(entryKey);
              accept(decoded);
            }
            continue;
          }
          if (
            unprovableReads >= UNPROVABLE_READS &&
            !rankingReports &&
            acceptedFights.size === 0
          ) {
            unreadReports = true;
            continue;
          }
          // A report that failed an earlier run is asked for only once
          // another has been read, so an outage is never counted against it.
          // Before rather than after: a timeout ends the call's requests.
          const failing =
            progress.failingReport?.code === ref.code
              ? progress.failingReport
              : undefined;
          if (failing) {
            const other = await otherReport(failing, refs, partition);
            if (other.kind === "limitation")
              return limited("zone_rankings", other);
            if (other.code !== undefined) {
              const answer = await request(
                "report_hydration",
                historicRankedReportQuery,
                { code: other.code }
              );
              if (!answer)
                return limited("report_hydration", {
                  kind: "limitation",
                  code: "request_cap"
                });
              const read = reportRead(answer);
              if (read.kind === "failed") {
                if (!mayBeReportsOwn(read.limitation))
                  return limited("report_hydration", read.limitation);
                const unanswered = failing.unanswered + 1;
                progress = {
                  ...progress,
                  failingReport: { ...failing, unanswered }
                };
                return limited("report_hydration", {
                  ...read.limitation,
                  retryAfterMs: Math.max(
                    read.limitation.retryAfterMs ?? 0,
                    Math.min(
                      unanswered * UNREADABLE_WAIT_MS,
                      UNREADABLE_WAIT_MAX_MS
                    )
                  )
                });
              }
              if (read.kind === "read")
                progress = { ...progress, answeredReportCode: other.code };
            }
          }
          const detail = await request(
            "report_hydration",
            historicRankedReportQuery,
            { code: ref.code }
          );
          if (!detail)
            return limited("report_hydration", {
              kind: "limitation",
              code: "request_cap"
            });
          const outcome = reportRead(detail);
          if (outcome.kind === "failed") {
            const { limitation } = outcome;
            // Never sent, after an earlier request of the call timed out.
            if (detail === skippedAfterTimeout || !mayBeReportsOwn(limitation))
              return limited("report_hydration", limitation);
            const attempts = (failing?.attempts ?? 0) + 1;
            if (attempts < REPORT_ATTEMPTS) {
              progress = {
                ...progress,
                failingReport: { code: ref.code, attempts, unanswered: 0 }
              };
              return limited("report_hydration", limitation);
            }
            skippedReports.add(ref.code);
            progress = {
              ...progress,
              failingReport: undefined,
              skippedReportCodes: [...skippedReports]
            };
            // The call asks nothing more after a timeout, so the next run
            // goes on from here.
            if (limitation.failureCode === "timeout")
              return limited("report_hydration", limitation);
            continue;
          }
          if (failing) progress = { ...progress, failingReport: undefined };
          if (outcome.kind === "gone") {
            readReports.set(ref.code, "gone");
            continue;
          }
          progress = { ...progress, answeredReportCode: ref.code };
          const realmsLearnt = learnRankedRealms(realms, outcome.value);
          const decoded = decode(outcome.value, ref, scope);
          if (isLimitation(decoded))
            return limited("report_hydration", decoded);
          const namesBefore = rankedNames.size;
          if (decoded.length > 0) {
            const ranked = rankedCharacterName(
              outcome.value,
              progress.characterId!
            );
            if (ranked) {
              rankedNames.set(
                `${ranked.realm}\0${ranked.name.normalize("NFC").toLocaleLowerCase("en-US")}`,
                ranked
              );
            }
          }
          // Everything the decoder judges -- zone, identity, and every kill
          // of the zone's ranked encounters -- is the report's, not the
          // ranked fight's, so no later ranking of the report can change the
          // answer (#712). Except where identity is the ranked fight's: a
          // report that ranks nobody (#742), kept in `unproved` until proved.
          const entry = record(
            record(record(record(outcome.value)?.data)?.reportData)?.report
          );
          const readFights = entry?.fights;
          readReports.set(
            ref.code,
            new Set(
              (Array.isArray(readFights) ? readFights : []).flatMap(
                (fight: unknown) => {
                  const id = record(fight)?.id;
                  return typeof id === "number" ? [id] : [];
                }
              )
            )
          );
          if (Array.isArray(entry?.rankedCharacters)) rankingReports = true;
          if (entry?.rankedCharacters === null && decoded.length === 0) {
            unprovableReads += 1;
            unproved.set(entryKey, {
              ...scope,
              value: outcome.value,
              refs: [ref]
            });
          }
          accept(decoded);
          // A name proved here, or a realm spelt, may prove a report met
          // before it.
          if (rankedNames.size > namesBefore || realmsLearnt) {
            const limitation = proveAgain();
            if (limitation) return limited("report_hydration", limitation);
          }
        }
      }
      progress = {
        ...progress,
        encounterIndex: progress.encounterIndex + 1,
        metricIndex: 0,
        reportIndex: 0
      };
    }
    progress = {
      ...progress,
      zoneIndex: progress.zoneIndex + 1,
      encounterIds: [],
      encountersLoaded: false,
      encounterIndex: 0,
      metricIndex: 0,
      reportIndex: 0
    };
  }
  return {
    kind: "evidence",
    kills: [...kills.values()],
    ...extras(),
    // Finished, but not searched in full: no cursor, and nothing to retry.
    ...(skippedReports.size > 0
      ? {
          limitation: noteLimitation("report_hydration", {
            kind: "limitation",
            code: "unavailable",
            retryable: false
          })
        }
      : {})
  };
}
