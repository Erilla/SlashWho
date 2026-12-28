/**
 * The contract as the browser needs it (#830): the words it shares with the
 * server, and a check for each response a page reads. It must never reach zod,
 * which was a seventh of the dossier page's JavaScript; the schemas are imported
 * here as types alone. `client.test.ts` holds every check to its schema.
 */
import type {
  ApplicantDossier,
  ApplicantDossierCharacterParses,
  ApplicantDossierParseMetric,
  CharacterKey,
  CollectionPhase,
  DossierBossEvidence,
  DossierCharacter,
  DossierCuttingEdge,
  DossierKillRoster,
  DossierLimitation,
  DossierLimitationEncounter,
  DossierRefreshResponse,
  DossierResearch,
  DossierStartResponse,
  DossierTierSearch,
  DossierTierSearchCharacter,
  DossierTierSearchOutcome,
  DossierTierSearchResponse,
  DossierWipe,
  EvidenceRunProgressResponse,
  FrozenBossEvidence,
  RecentDossierSearchesResponse,
  WarcraftLogsCharacterResolution
} from "./dossier";
import type { SafeApiError, SafeErrorDetail } from "./errors";
import {
  amount,
  count,
  flag,
  instant,
  list,
  matching,
  nullable,
  oneOf,
  optional,
  percentile,
  position,
  record,
  text,
  url,
  uuid,
  variant,
  type Guard
} from "./guard";
import type { DossierResearchStatus } from "./search";
import {
  activeRunStatuses,
  characterResearchStates,
  collectionPhaseIds,
  collectionPhaseStates,
  discoveryRunStatuses,
  dossierEvidenceStates,
  dossierLimitationAreas,
  dossierLimitationCodes,
  dossierLimitationSources,
  dossierRefreshModes,
  dossierResearchStates,
  dossierSourceLabels,
  evidenceRunProgressStates,
  limitationRecoveries,
  publicErrorCodes,
  publishedVersionPattern,
  raiderIoLogStates,
  raidRoles,
  realmSlugPattern,
  recentSearchStates,
  regions,
  reportSources,
  rosterUnavailableReasons,
  tierSearchCharacterStates,
  tierSearchOutcomes,
  tierSearchResponseStates,
  tierSearchStates
} from "./values";

/** Read as a schema is, so a caller does not care which it was given. */
export type ResponseCheck<T> = Readonly<{
  safeParse(
    value: unknown
  ): { success: true; data: T } | { success: false; data?: undefined };
}>;

/** The value is returned as it came, where a schema returns a copy. */
function checkWith<T>(guard: Guard, exact: boolean): ResponseCheck<T> {
  return {
    safeParse: (value) =>
      guard(value, exact)
        ? { success: true, data: value as T }
        : { success: false }
  };
}

/** Accepts and refuses exactly what the response's schema does. */
const exactly = <T>(guard: Guard) => checkWith<T>(guard, true);

const region = oneOf(...regions);
const realmSlug = matching(realmSlugPattern);
const publishedVersion = matching(publishedVersionPattern);

const characterKey = record<CharacterKey>({
  region,
  realm: realmSlug,
  name: text
});
const characterKeys = list(characterKey);
const someCharacterKeys = list(characterKey, 1);

type Guild = NonNullable<DossierCharacter["guild"]>;
const guild = record<Guild>({ name: text, region, realm: text });

const evidenceState = oneOf(...dossierEvidenceStates);
const reportSource = oneOf(...reportSources);
const limitationCode = oneOf(...dossierLimitationCodes);

const collectionPhase = record<CollectionPhase>({
  id: oneOf(...collectionPhaseIds),
  state: oneOf(...collectionPhaseStates),
  limitationCode: optional(limitationCode)
});

const errorDetail = record<SafeErrorDetail>({
  code: oneOf(...publicErrorCodes),
  message: text
});

type ParseIn<State> = Extract<ApplicantDossierParseMetric, { state: State }>;
const parseMetric = variant<ApplicantDossierParseMetric, "state">("state", {
  available: record<ParseIn<"available">>({
    state: oneOf("available"),
    percentile,
    reportUrl: url
  }),
  not_applicable: record<ParseIn<"not_applicable">>({
    state: oneOf("not_applicable")
  }),
  unavailable: record<ParseIn<"unavailable">>({ state: oneOf("unavailable") })
});

const parses = list(
  record<ApplicantDossierCharacterParses>({
    character: text,
    spec: optional(
      nullable(
        record<NonNullable<ApplicantDossierCharacterParses["spec"]>>({
          name: text,
          iconUrl: url
        })
      )
    ),
    loggedAs: optional(characterKey),
    damage: parseMetric,
    healing: parseMetric,
    bossDamage: parseMetric
  })
);

type Raid = ApplicantDossier["raids"][number];
type BossIn<State> = Extract<Raid["bosses"][number], { state: State }>;
const firstKill = record<BossIn<"kill">["firstKills"][number]>({
  killedAt: instant,
  guild: nullable(guild),
  historicWorldRank: nullable(position),
  reportUrl: nullable(url),
  characters: characterKeys,
  parses,
  hasRoster: optional(oneOf(true))
});

type RosterIn<State> = Extract<DossierKillRoster, { state: State }>;
type Roster = RosterIn<"available">;
const roster = variant<DossierKillRoster, "state">("state", {
  available: record<Roster>({
    state: oneOf("available"),
    playerCount: count,
    roleCounts: record<Roster["roleCounts"]>({
      tank: count,
      healer: count,
      dps: count
    }),
    itemLevel: record<Roster["itemLevel"]>({
      average: amount,
      min: amount,
      max: amount
    }),
    pulledAt: instant,
    durationMs: count,
    deathCount: count,
    vantusCount: nullable(count),
    members: list(
      record<Roster["members"][number]>({
        name: text,
        realm: text,
        region: text,
        className: text,
        specName: text,
        role: oneOf(...raidRoles),
        itemLevel: nullable(amount),
        isDossierCharacter: flag
      }),
      1
    )
  }),
  unavailable: record<RosterIn<"unavailable">>({
    state: oneOf("unavailable"),
    reason: oneOf(...rosterUnavailableReasons)
  })
});

type EvidenceKill = DossierBossEvidence["kills"][number];
const bossEvidence = {
  publishedVersion,
  kills: list(
    record<EvidenceKill>({
      killedAt: instant,
      reportUrl: nullable(url),
      reports: list(
        record<EvidenceKill["reports"][number]>({
          reportUrl: url,
          source: reportSource,
          uploader: nullable(text),
          guild: optional(nullable(guild))
        })
      ),
      roster: optional(roster)
    })
  ),
  wipes: list(
    record<DossierWipe>({
      attemptedAt: instant,
      reportUrl: url,
      source: optional(reportSource),
      uploader: optional(nullable(text)),
      guild: optional(nullable(guild)),
      characters: someCharacterKeys
    })
  )
};

export const safeApiErrorCheck = exactly<SafeApiError>(
  record<SafeApiError>({ error: errorDetail })
);

export const dossierResearchStatusCheck = exactly<DossierResearchStatus>(
  record<DossierResearchStatus>({
    status: oneOf(...discoveryRunStatuses),
    error: nullable(errorDetail)
  })
);

type StartOf<Kind> = Extract<DossierStartResponse, { kind: Kind }>;
export const dossierStartResponseCheck = exactly<DossierStartResponse>(
  variant<DossierStartResponse, "kind">("kind", {
    ready: record<StartOf<"ready">>({ kind: oneOf("ready") }),
    job: record<StartOf<"job">>({
      kind: oneOf("job"),
      jobId: uuid,
      status: oneOf(...activeRunStatuses)
    })
  })
);

export const dossierRefreshResponseCheck = exactly<DossierRefreshResponse>(
  record<DossierRefreshResponse>({
    mode: oneOf(...dossierRefreshModes),
    lastCollectedAt: nullable(instant)
  })
);

export const dossierTierSearchResponseCheck =
  exactly<DossierTierSearchResponse>(
    record<DossierTierSearchResponse>({
      state: oneOf(...tierSearchResponseStates),
      searchableAgainAt: nullable(instant),
      characters: list(
        record<DossierTierSearchOutcome>({
          key: characterKey,
          displayName: text,
          outcome: oneOf(...tierSearchOutcomes),
          searchedAt: optional(instant),
          searchableAgainAt: nullable(instant)
        })
      )
    })
  );

export const evidenceRunProgressResponseCheck =
  exactly<EvidenceRunProgressResponse>(
    record<EvidenceRunProgressResponse>({
      runs: list(
        record<EvidenceRunProgressResponse["runs"][number]>({
          id: uuid,
          key: characterKey,
          state: oneOf(...evidenceRunProgressStates),
          version: text,
          waitingUntil: optional(nullable(instant)),
          collectionProgress: list(collectionPhase),
          evidenceState
        })
      )
    })
  );

export const recentDossierSearchesResponseCheck =
  exactly<RecentDossierSearchesResponse>(
    record<RecentDossierSearchesResponse>({
      searches: list(
        record<RecentDossierSearchesResponse["searches"][number]>({
          character: characterKey,
          displayName: text,
          searchedAt: instant,
          state: oneOf(...recentSearchStates)
        })
      )
    })
  );

export const warcraftLogsCharacterResolutionCheck =
  exactly<WarcraftLogsCharacterResolution>(
    record<WarcraftLogsCharacterResolution>({
      characterId: position,
      region,
      realm: realmSlug,
      name: text
    })
  );

export const dossierBossEvidenceCheck = exactly<DossierBossEvidence>(
  record<DossierBossEvidence>(bossEvidence)
);

export const frozenBossEvidenceCheck = exactly<FrozenBossEvidence>(
  record<FrozenBossEvidence>({ ...bossEvidence, firstKills: list(firstKill) })
);

const boss = {
  bossId: text,
  bossName: text,
  bossOrder: count,
  imageUrl: nullable(url)
};

type LatestWipe = BossIn<"wipe">["wipe"];
const latestWipe = record<LatestWipe>({
  attemptedAt: instant,
  reportUrl: url,
  characters: someCharacterKeys
});

type GuildHistory = NonNullable<ApplicantDossier["guildHistory"]>[number];
type KilledWith = NonNullable<ApplicantDossier["killedWith"]>[number];
type MarkedKill = KilledWith["kills"][number];

/**
 * The browser's check of a dossier. The server ran the full contract over the
 * same value before sending it (#828), so this one checks the structure alone
 * and leaves the form of a string and the range of a number to the server.
 *
 * It also ignores keys the contract does not have, so a page open across a
 * deployment keeps working when the dossier gains a field. A change to what an
 * existing field means therefore needs a new state, not a flag beside it: this
 * page would not see the flag.
 */
export const dossierCheck = checkWith<ApplicantDossier>(
  record<ApplicantDossier>({
    root: characterKey,
    publishedVersion,
    groupStale: optional(flag),
    rejected: optional(
      list(
        record<NonNullable<ApplicantDossier["rejected"]>[number]>({
          characterUrl: url,
          displayName: text
        })
      )
    ),
    research: record<DossierResearch>({
      state: oneOf(...dossierResearchStates),
      message: text
    }),
    characters: list(
      record<DossierCharacter>({
        key: characterKey,
        displayName: text,
        className: nullable(text),
        raiderIoUrl: url,
        historicAliases: optional(characterKeys),
        warcraftLogsAliases: optional(characterKeys),
        guild: optional(nullable(guild)),
        source: oneOf(...dossierSourceLabels),
        hasManualConnection: optional(flag),
        origin: optional(oneOf("application")),
        evidenceState: optional(evidenceState),
        evidenceResumesAt: optional(instant),
        excluded: optional(oneOf(true)),
        collectionProgress: optional(list(collectionPhase, 1)),
        researchState: optional(oneOf(...characterResearchStates))
      })
    ),
    raids: list(
      record<Raid>({
        raidId: text,
        raidName: text,
        imageUrl: nullable(url),
        cuttingEdge: nullable(oneOf(true)),
        bosses: list(
          variant<Raid["bosses"][number], "state">("state", {
            kill: record<BossIn<"kill">>({
              ...boss,
              state: oneOf("kill"),
              firstKills: list(firstKill, 1),
              bestParses: parses,
              latestWipes: list(latestWipe)
            }),
            wipe: record<BossIn<"wipe">>({
              ...boss,
              state: oneOf("wipe"),
              wipe: latestWipe,
              latestWipes: list(latestWipe, 1)
            }),
            no_logs: record<BossIn<"no_logs">>({
              ...boss,
              state: oneOf("no_logs")
            }),
            incomplete: record<BossIn<"incomplete">>({
              ...boss,
              state: oneOf("incomplete")
            })
          })
        ),
        tierSearch: optional(
          record<DossierTierSearch>({
            state: oneOf(...tierSearchStates),
            searchedAt: instant,
            searchableAgainAt: instant,
            characters: list(
              record<DossierTierSearchCharacter>({
                key: characterKey,
                displayName: text,
                state: oneOf(...tierSearchCharacterStates),
                waitingUntil: optional(instant),
                runId: optional(uuid),
                searchedAt: optional(instant),
                searchableAgainAt: optional(instant)
              }),
              1
            )
          })
        )
      })
    ),
    cuttingEdges: list(
      record<DossierCuttingEdge>({
        achievementId: text,
        achievementName: text,
        description: text,
        iconUrl: nullable(url),
        completedAt: instant
      })
    ),
    limitations: list(
      record<DossierLimitation>({
        source: oneOf(...dossierLimitationSources),
        character: nullable(characterKey),
        code: limitationCode,
        message: text,
        affects: oneOf(...dossierLimitationAreas),
        recovery: oneOf(...limitationRecoveries),
        encounters: optional(
          list(
            record<DossierLimitationEncounter>({
              raidName: text,
              bossName: nullable(text),
              kills: position
            })
          )
        ),
        observedAt: instant,
        retryAt: optional(instant)
      })
    ),
    guildHistory: optional(
      list(
        record<GuildHistory>({
          guild,
          nights: list(
            record<GuildHistory["nights"][number]>({
              date: text,
              characters: someCharacterKeys
            }),
            1
          )
        })
      )
    ),
    killedWith: optional(
      list(
        record<KilledWith>({
          date: text,
          kills: list(
            record<MarkedKill>({
              raidName: text,
              bossName: text,
              killedAt: instant,
              guild: nullable(guild),
              characters: someCharacterKeys,
              loggedNights: list(
                record<MarkedKill["loggedNights"][number]>({
                  character: characterKey,
                  guild
                })
              ),
              log: oneOf(...raiderIoLogStates),
              logUrl: optional(url)
            }),
            1
          )
        })
      )
    ),
    lastCollectedAt: optional(nullable(instant)),
    evidenceRunIds: optional(list(uuid, 1)),
    connectionsPending: optional(oneOf(true))
  }),
  false
);
