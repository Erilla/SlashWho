import { z } from "zod";

import { regionSchema } from "./character";

export const characterKeySchema = z
  .object({
    region: regionSchema,
    realm: z.string().regex(/^[a-z0-9-]+$/),
    name: z.string().min(1)
  })
  .strict();

export const dossierSourceLabelSchema = z.enum([
  "submitted",
  "raiderio_declared",
  "fingerprint_derived",
  "manually_added"
]);

export const dossierEvidenceStateSchema = z.enum([
  "waiting",
  "scanning",
  "complete",
  "partial"
]);

export const dossierGuildSchema = z
  .object({
    name: z.string().min(1),
    region: regionSchema,
    realm: z.string().min(1)
  })
  .strict();

export const dossierReportSchema = z
  .object({
    reportUrl: z.url(),
    source: z.enum(["guild_log", "personal_log"]),
    uploader: z.string().min(1).nullable(),
    guild: dossierGuildSchema.nullable().optional()
  })
  .strict();

export const dossierLimitationCodeSchema = z.enum([
  "not_found",
  "private",
  "rate_limited",
  "points_budget_low",
  "collection_failed",
  "request_cap",
  "history_limit",
  "unavailable",
  "schema_changed",
  "invalid_fight_timestamp",
  "parse_private",
  "parse_rate_limited",
  "parse_request_cap",
  "parse_unavailable",
  "parse_schema_drift",
  "parse_identity_unmatched",
  "current_content_window_unknown",
  "current_content_evidence_withheld",
  "unmatched_encounter"
]);

/**
 * One step of the evidence run collecting a character right now, in run order.
 * An operational projection of the phase ledger (#431): it names the step and
 * how it stands, and carries no provider result.
 */
export const collectionPhaseSchema = z
  .object({
    id: z.enum([
      "warcraft_logs_identity_resolution",
      "warcraft_logs_history",
      "warcraft_logs_tier_bests",
      "warcraft_logs_fight_parses",
      "warcraft_logs_ranking_identities",
      "raiderio_rankings",
      "raiderio_logged_encounters",
      "blizzard_achievements",
      "publication"
    ]),
    state: z.enum([
      "pending",
      "active",
      "completed",
      "skipped",
      "limited",
      "failed",
      "cancelled"
    ]),
    /** The limitation this step raised, on the step that raised it. */
    limitationCode: dossierLimitationCodeSchema.optional()
  })
  .strict();

export const dossierCharacterSchema = z
  .object({
    key: characterKeySchema,
    displayName: z.string().min(1),
    className: z.string().min(1).nullable(),
    raiderIoUrl: z.url(),
    historicAliases: z.array(characterKeySchema).optional(),
    /**
     * Other names that resolved to this character's Warcraft Logs ID, so are
     * the same character (#423). Unlike `historicAliases` they are verified by
     * the provider rather than declared by a reviewer, and cannot be removed.
     */
    warcraftLogsAliases: z.array(characterKeySchema).optional(),
    /**
     * The character's guild as at the snapshot. Optional as well as nullable:
     * snapshots committed before this field existed carry no guild at all, and
     * this schema is strict, so requiring it would make them unreadable.
     */
    guild: dossierGuildSchema.nullable().optional(),
    source: dossierSourceLabelSchema,
    hasManualConnection: z.boolean().optional(),
    /**
     * Set only on a manual connection the applicant sheet watcher made from an
     * application. It changes the label alone; the connection is otherwise a
     * manual one, with the same Remove and Exclude actions.
     */
    origin: z.literal("application").optional(),
    evidenceState: dossierEvidenceStateSchema.optional(),
    /**
     * When the next read may collect this character's evidence again (#663).
     * Present only while the last run asked to be retried later, or a capped
     * tier search is due to continue: partial evidence without it is final
     * until it goes stale, so a page has nothing to wait for.
     */
    evidenceResumesAt: z.iso.datetime().optional(),
    /** A manually added character a reviewer has excluded from the evidence. */
    excluded: z.literal(true).optional(),
    /** The in-flight run's steps; absent when nothing is collecting. */
    collectionProgress: z.array(collectionPhaseSchema).min(1).optional(),
    /** @deprecated Use evidenceState for the precise scan state. */
    researchState: z.enum(["complete", "gathering"]).optional()
  })
  .strict();

export const applicantDossierParseMetricSchema = z.discriminatedUnion("state", [
  z
    .object({
      state: z.literal("available"),
      percentile: z.number().min(0).max(100),
      reportUrl: z.url()
    })
    .strict(),
  z.object({ state: z.literal("not_applicable") }).strict(),
  z.object({ state: z.literal("unavailable") }).strict()
]);

export const applicantDossierCharacterParsesSchema = z
  .object({
    character: z.string().min(1),
    spec: z
      .object({ name: z.string().min(1), iconUrl: z.url() })
      .strict()
      .nullable()
      .optional(),
    /**
     * The identity the row's leading parse was logged under, present only when
     * that is not the character's current name. Optional, so older snapshots
     * stay valid (#721).
     */
    loggedAs: characterKeySchema.optional(),
    damage: applicantDossierParseMetricSchema,
    healing: applicantDossierParseMetricSchema,
    bossDamage: applicantDossierParseMetricSchema
  })
  .strict();

/** One raider on a Raider.IO logged encounter's roster (#732). No Raider.IO id. */
export const dossierRosterMemberSchema = z
  .object({
    name: z.string().min(1),
    realm: z.string().min(1),
    region: z.string().min(1),
    className: z.string().min(1),
    specName: z.string().min(1),
    role: z.enum(["tank", "healer", "dps"]),
    /** Null when Raider.IO did not say; never zero. */
    itemLevel: z.number().nonnegative().nullable(),
    isDossierCharacter: z.boolean()
  })
  .strict();

/**
 * Who was in the raid, from Raider.IO's logged encounter of the kill, or why
 * that cannot be shown. Unavailable is its own state: never "not present".
 * The counts are Raider.IO's, so they can exceed the raiders listed: a raider
 * removed from SlashWho is counted and never named.
 */
export const dossierKillRosterSchema = z.discriminatedUnion("state", [
  z
    .object({
      state: z.literal("available"),
      playerCount: z.number().int().nonnegative(),
      roleCounts: z
        .object({
          tank: z.number().int().nonnegative(),
          healer: z.number().int().nonnegative(),
          dps: z.number().int().nonnegative()
        })
        .strict(),
      itemLevel: z
        .object({
          average: z.number().nonnegative(),
          min: z.number().nonnegative(),
          max: z.number().nonnegative()
        })
        .strict(),
      pulledAt: z.iso.datetime(),
      durationMs: z.number().int().nonnegative(),
      deathCount: z.number().int().nonnegative(),
      // Null where Raider.IO gives no Vantus data for the boss (#747): no
      // answer, never zero runes.
      vantusCount: z.number().int().nonnegative().nullable(),
      members: z.array(dossierRosterMemberSchema).min(1)
    })
    .strict(),
  z
    .object({
      state: z.literal("unavailable"),
      reason: z.enum(["private", "no_logged_encounter", "not_read"])
    })
    .strict()
]);

export const dossierFirstKillSchema = z
  .object({
    killedAt: z.iso.datetime(),
    guild: dossierGuildSchema.nullable(),
    historicWorldRank: z.number().int().positive().nullable(),
    /**
     * The kill's preferred report, and so also whether it has any: null only
     * when it has none. The whole list is in the boss's evidence detail.
     */
    reportUrl: z.url().nullable(),
    characters: z.array(characterKeySchema),
    parses: z.array(applicantDossierCharacterParsesSchema),
    /**
     * Set when a Raider.IO first kill was matched to this kill, so its detail
     * holds a roster or the reason there is none to show.
     */
    hasRoster: z.literal(true).optional()
  })
  .strict();

const dossierBossMetadata = {
  bossId: z.string().min(1),
  bossName: z.string().min(1),
  bossOrder: z.number().int().nonnegative(),
  imageUrl: z.url().nullable()
};

const dossierWipeSchema = z
  .object({
    attemptedAt: z.iso.datetime(),
    reportUrl: z.url(),
    source: z.enum(["guild_log", "personal_log"]).optional(),
    uploader: z.string().min(1).nullable().optional(),
    guild: dossierGuildSchema.nullable().optional(),
    characters: z.array(characterKeySchema).min(1)
  })
  .strict();

/** A wiped night as a closed boss card shows it: when, and who was there. */
export const dossierLatestWipeSchema = dossierWipeSchema.pick({
  attemptedAt: true,
  reportUrl: true,
  characters: true
});

export const dossierBossSchema = z.discriminatedUnion("state", [
  z
    .object({
      ...dossierBossMetadata,
      state: z.literal("kill"),
      /** Latest first, so the boss's first kill is the last of them (#826). */
      firstKills: z.array(dossierFirstKillSchema).min(1),
      bestParses: z.array(applicantDossierCharacterParsesSchema),
      /**
       * For each character with a wipe on the boss, the newest wiped night
       * they were in, newest first. Whichever characters a viewer keeps, the
       * newest night any of them was in is here (#827).
       */
      latestWipes: z.array(dossierLatestWipeSchema)
    })
    .strict(),
  z
    .object({
      ...dossierBossMetadata,
      state: z.literal("wipe"),
      wipe: dossierLatestWipeSchema,
      latestWipes: z.array(dossierLatestWipeSchema).min(1)
    })
    .strict(),
  z.object({ ...dossierBossMetadata, state: z.literal("no_logs") }).strict(),
  z.object({ ...dossierBossMetadata, state: z.literal("incomplete") }).strict()
]);

/**
 * Names the published evidence a dossier read was assembled from. Opaque to
 * the client, which sends it back to ask for a boss's detail.
 */
export const dossierPublishedVersionSchema = z
  .string()
  .regex(/^[A-Za-z0-9._-]{1,64}$/);

/**
 * What a boss's evidence panel shows that the dossier read leaves out (#827):
 * every kill's reports and roster, and its wiped nights. `kills` follows the
 * dossier's `firstKills`, one for one, and each repeats that kill's time and
 * report so the client can check they are the same kill.
 */
export const dossierBossEvidenceSchema = z
  .object({
    publishedVersion: dossierPublishedVersionSchema,
    kills: z.array(
      z
        .object({
          killedAt: z.iso.datetime(),
          reportUrl: z.url().nullable(),
          reports: z.array(dossierReportSchema),
          /** Absent when no Raider.IO first kill was matched to this kill. */
          roster: dossierKillRosterSchema.optional()
        })
        .strict()
    ),
    wipes: z.array(dossierWipeSchema)
  })
  .strict();

/**
 * Where one dossier character's search of a tier stands. `completed`,
 * `partial` and `failed` are how a search in the rate limit's window ended;
 * `partial` did not search the whole tier. `not_searched` means no search of the
 * tier is in flight or in that window for the character. `no_evidence` means
 * the character has nothing collected for a search to add to, so no search
 * can run for it until an ordinary collection has. `waiting` is a search put
 * off until the hourly Warcraft Logs allowance resets.
 */
export const dossierTierSearchCharacterSchema = z
  .object({
    key: characterKeySchema,
    displayName: z.string().min(1),
    state: z.enum([
      "queued",
      "running",
      "waiting",
      "completed",
      "partial",
      "failed",
      "not_searched",
      "no_evidence"
    ]),
    /**
     * When a `waiting` search may next start; absent when that is not known.
     * It is the next try, not a promise: the allowance may still be spent.
     */
    waitingUntil: z.iso.datetime().optional(),
    /** An in-flight search's run, one of the dossier's `evidenceRunIds`. */
    runId: z.uuid().optional(),
    searchedAt: z.iso.datetime().optional(),
    searchableAgainAt: z.iso.datetime().optional()
  })
  .strict();

/**
 * Where the dossier's explicit search of this tier stands, across every
 * included character (#435, #449). `queued` and `running` mean some
 * character's search is in flight, `queued` covering one that is waiting for
 * the hourly allowance. `searched` means every character that can
 * be searched has a search in the rate limit's window, so nothing can be searched until
 * `searchableAgainAt`, the earliest any of them may run again.
 * `partly_searched` means some characters have been searched and others have
 * not, so the tier may be searched again for those. `searchedAt` is the
 * newest search. Absent means no character has searched it.
 */
export const dossierTierSearchSchema = z
  .object({
    state: z.enum(["queued", "running", "searched", "partly_searched"]),
    searchedAt: z.iso.datetime(),
    searchableAgainAt: z.iso.datetime(),
    characters: z.array(dossierTierSearchCharacterSchema).min(1)
  })
  .strict();

export const dossierRaidSchema = z
  .object({
    raidId: z.string().min(1),
    raidName: z.string().min(1),
    imageUrl: z.url().nullable(),
    cuttingEdge: z.literal(true).nullable(),
    bosses: z.array(dossierBossSchema),
    tierSearch: dossierTierSearchSchema.optional()
  })
  .strict();

export const dossierCuttingEdgeSchema = z
  .object({
    achievementId: z.string().regex(/^\d+$/),
    achievementName: z.string().min(1),
    description: z.string().min(1),
    iconUrl: z.url().nullable(),
    completedAt: z.iso.datetime()
  })
  .strict();

export const dossierLimitationAffectsSchema = z.enum([
  "kill_history",
  "parses",
  "world_ranks",
  "cutting_edge",
  "hidden_kills"
]);

export const dossierLimitationEncounterSchema = z
  .object({
    raidName: z.string().min(1),
    /** Null when the shortfall is about the raid as a whole. */
    bossName: z.string().min(1).nullable(),
    kills: z.number().int().positive()
  })
  .strict();

export const dossierLimitationSchema = z
  .object({
    source: z.enum(["raiderio", "warcraft_logs", "blizzard"]),
    character: characterKeySchema.nullable(),
    code: dossierLimitationCodeSchema,
    message: z.string().min(1),
    /** The part of the dossier this shortfall leaves incomplete. */
    affects: dossierLimitationAffectsSchema,
    /**
     * Whether collection clears this on its own (`automatic`, at `retryAt`
     * when one is known) or waiting changes nothing (`none`).
     */
    recovery: z.enum(["automatic", "none"]),
    /** The raids and bosses affected, when the shortfall can name them. */
    encounters: z.array(dossierLimitationEncounterSchema).optional(),
    observedAt: z.iso.datetime(),
    retryAt: z.iso.datetime().optional()
  })
  .strict();

export const dossierResearchSchema = z
  .object({
    state: z.enum([
      "initial",
      "provisional",
      "gathering",
      "complete",
      "partial"
    ]),
    message: z.string().min(1)
  })
  .strict();

export const createDossierRequestSchema = z
  .object({ characterUrl: z.url(), startedFrom: z.literal("page").optional() })
  .strict();

/**
 * A pasted Warcraft Logs character-ID URL, resolved to the character's current
 * name, realm and region. `name` keeps Warcraft Logs' display casing so the
 * form can show it as the reviewer would recognise it.
 */
export const warcraftLogsCharacterResolutionSchema = z
  .object({
    characterId: z.number().int().positive(),
    region: regionSchema,
    realm: z.string().regex(/^[a-z0-9-]+$/),
    name: z.string().min(1)
  })
  .strict();

/** Hides a manually added character from the dossier evidence, or restores it. */
export const connectedCharacterExclusionRequestSchema = z
  .object({ characterUrl: z.url(), excluded: z.boolean() })
  .strict();

export const dossierStartResponseSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("ready") }).strict(),
  z
    .object({
      kind: z.literal("job"),
      jobId: z.uuid(),
      status: z.enum(["queued", "running", "retrying"])
    })
    .strict()
]);

/**
 * The landing page's list of recently searched characters, one entry per
 * character, newest first. It names what was searched and never who searched.
 */
export const recentDossierSearchesResponseSchema = z
  .object({
    searches: z.array(
      z
        .object({
          character: characterKeySchema,
          displayName: z.string().min(1),
          searchedAt: z.iso.datetime(),
          state: z.enum(["in_progress", "complete"])
        })
        .strict()
    )
  })
  .strict();

/**
 * The raid nights a dossier's stored Mythic kills place in one guild (#611).
 * A night is a UTC calendar day; kills whose report names no guild are not
 * counted, so an absent night is "not seen", never "guildless".
 */
export const dossierGuildHistoryEntrySchema = z
  .object({
    guild: dossierGuildSchema,
    nights: z
      .array(
        z
          .object({
            date: z.iso.date(),
            characters: z.array(characterKeySchema).min(1)
          })
          .strict()
      )
      .min(1)
  })
  .strict();

/**
 * One UTC night of Raider.IO-logged Mythic kills (#921). A "killed with" mark,
 * never membership: guild history is unchanged by it. A null guild is one
 * Raider.IO did not name. `loggedNights` lists the characters whose Warcraft
 * Logs kill of the same boss on the same UTC day names a guild; the timeline
 * draws no skull for them only where that guild's bar is drawn. `log` is
 * whether Raider.IO's own log of the kill was read, is still to be read, or
 * does not exist.
 */
export const dossierKilledWithMarkSchema = z
  .object({
    date: z.iso.date(),
    kills: z
      .array(
        z
          .object({
            raidName: z.string().min(1),
            bossName: z.string().min(1),
            killedAt: z.iso.datetime(),
            guild: dossierGuildSchema.nullable(),
            characters: z.array(characterKeySchema).min(1),
            loggedNights: z.array(
              z
                .object({
                  character: characterKeySchema,
                  guild: dossierGuildSchema
                })
                .strict()
            ),
            log: z.enum(["read", "not_read", "none"]),
            /**
             * Raider.IO's public page for its log of the kill (#926), only
             * where that log was read, its roster can be shown, and the
             * character's own Raider.IO id was found on it. Exactly the
             * permalink form: a host check alone lets userinfo, a port, a
             * query or another path through.
             */
            logUrl: z
              .url({ protocol: /^https$/, hostname: /^raider\.io$/ })
              .regex(
                /^https:\/\/raider\.io\/raid-logged-encounters\/[a-z0-9]+(?:-[a-z0-9]+)*\/[1-9][0-9]*$/
              )
              .optional()
          })
          .strict()
      )
      .min(1)
  })
  .strict();

export const applicantDossierSchema = z
  .object({
    root: characterKeySchema,
    publishedVersion: dossierPublishedVersionSchema,
    groupStale: z.boolean().optional(),
    /**
     * Characters "Not the same person" cut from this page, made on this page,
     * each with its undo (#903). Absent when there are none, and on payloads
     * written before this field existed.
     */
    rejected: z
      .array(
        z
          .object({
            characterUrl: z.url({
              protocol: /^https$/,
              hostname: /^raider\.io$/
            }),
            displayName: z.string().min(1)
          })
          .strict()
      )
      .optional(),
    research: dossierResearchSchema,
    characters: z.array(dossierCharacterSchema),
    raids: z.array(dossierRaidSchema),
    cuttingEdges: z.array(dossierCuttingEdgeSchema),
    limitations: z.array(dossierLimitationSchema),
    /**
     * Each guild's raid nights, oldest guild first. Absent on payloads written
     * before this field existed, including the frozen demo snapshot.
     */
    guildHistory: z.array(dossierGuildHistoryEntrySchema).optional(),
    /**
     * Raider.IO kills drawn beside the guild history, oldest night first.
     * Absent on payloads written before this field existed.
     */
    killedWith: z.array(dossierKilledWithMarkSchema).optional(),
    /**
     * When this dossier's evidence was last collected, as the oldest of its
     * characters' completed runs — so it reads as "everything is at least this
     * fresh" rather than flattering the dossier with the most recent one.
     * Null before anything has been collected, and absent on payloads written
     * before this field existed — including the frozen demo snapshot.
     */
    lastCollectedAt: z.string().datetime().nullable().optional(),
    /**
     * Every evidence run this dossier is waiting on, including a tier search
     * for a character past the display cap (#690). The page watches these
     * through `GET /api/dossiers/evidence-runs` and re-reads the dossier only
     * when one of them moves. Absent when nothing is collecting.
     */
    evidenceRunIds: z.array(z.uuid()).min(1).optional(),
    /**
     * More linked characters may still join this dossier, because its own
     * discovery sweep is part way through (#796). The page reads the dossier
     * again until this goes. Absent once the sweep has finished, given up, or
     * run for longer than a page should wait. Sent only to a page that asks
     * for it: this contract is strict, so one loaded before the field existed
     * would refuse the whole dossier.
     */
    connectionsPending: z.literal(true).optional()
  })
  .strict();

/** The most runs one progress read accepts: a dossier's worth, with room. */
export const evidenceRunProgressMaxIds = 64;

/**
 * Where each watched evidence run has got to (#690). `version` changes
 * whenever the run's status or any of its steps does, and says nothing else;
 * a run left out no longer exists or may no longer be shown.
 */
export const evidenceRunProgressResponseSchema = z
  .object({
    runs: z.array(
      z
        .object({
          id: z.uuid(),
          key: characterKeySchema,
          state: z.enum(["queued", "running", "settled"]),
          version: z.string().min(1),
          /**
           * Present only while the run waits for the hourly Warcraft Logs
           * allowance: when it may next start, or null when that is not known.
           */
          waitingUntil: z.iso.datetime().nullable().optional(),
          collectionProgress: z.array(collectionPhaseSchema),
          evidenceState: dossierEvidenceStateSchema
        })
        .strict()
    )
  })
  .strict();

export type CharacterKey = z.infer<typeof characterKeySchema>;
export type DossierSourceLabel = z.infer<typeof dossierSourceLabelSchema>;
export type DossierEvidenceState = z.infer<typeof dossierEvidenceStateSchema>;
export type DossierCharacter = z.infer<typeof dossierCharacterSchema>;
export type DossierCuttingEdge = z.infer<typeof dossierCuttingEdgeSchema>;
export type DossierBossEvidence = z.infer<typeof dossierBossEvidenceSchema>;
export type DossierWipe = z.infer<typeof dossierWipeSchema>;
export type DossierKillRoster = z.infer<typeof dossierKillRosterSchema>;
export type DossierLimitation = z.infer<typeof dossierLimitationSchema>;
export type DossierLimitationCode = z.infer<typeof dossierLimitationCodeSchema>;
export type DossierLimitationAffects = z.infer<
  typeof dossierLimitationAffectsSchema
>;
export type DossierLimitationEncounter = z.infer<
  typeof dossierLimitationEncounterSchema
>;
export type CollectionPhase = z.infer<typeof collectionPhaseSchema>;
export type EvidenceRunProgressResponse = z.infer<
  typeof evidenceRunProgressResponseSchema
>;
export type DossierResearch = z.infer<typeof dossierResearchSchema>;
export type ApplicantDossierParseMetric = z.infer<
  typeof applicantDossierParseMetricSchema
>;
export type ApplicantDossierCharacterParses = z.infer<
  typeof applicantDossierCharacterParsesSchema
>;
export type CreateDossierRequest = z.infer<typeof createDossierRequestSchema>;
export type WarcraftLogsCharacterResolution = z.infer<
  typeof warcraftLogsCharacterResolutionSchema
>;
export type ConnectedCharacterExclusionRequest = z.infer<
  typeof connectedCharacterExclusionRequestSchema
>;
export const dossierRefreshResponseSchema = z
  .object({
    /**
     * `full` re-collects the character's history. `light` reads only the most
     * recent reports, which is what a refresh inside its cooldown does, so the
     * control can say which happened rather than pretending they are the same.
     */
    mode: z.enum(["full", "light"]),
    lastCollectedAt: z.string().datetime().nullable()
  })
  .strict();
export type DossierRefreshResponse = z.infer<
  typeof dossierRefreshResponseSchema
>;

/**
 * What a "search this tier" press did for one dossier character (#449).
 * `queued` reserved a search now; `already_queued` and `running` are this
 * tier's search already in flight. `searched` means the tier was searched too
 * recently, so it may run again at `searchableAgainAt`. `busy` means another
 * collection is in flight for the character, so nothing was reserved.
 * `no_evidence` means the character has nothing collected yet to add to.
 * `over_limit` means the character was beyond the most one press may queue.
 * `failed` means the search could not be queued. `settled` means nothing was
 * queued because the search made at `searchedAt`, more than a day ago, went
 * through the whole tier and found nothing, and nothing stored since could
 * change that (#851); a press queues it again from `searchableAgainAt`.
 */
export const dossierTierSearchOutcomeSchema = z
  .object({
    key: characterKeySchema,
    displayName: z.string().min(1),
    outcome: z.enum([
      "queued",
      "already_queued",
      "running",
      "searched",
      "busy",
      "no_evidence",
      "over_limit",
      "failed",
      "settled"
    ]),
    /** When a `settled` character was searched; absent for the rest. */
    searchedAt: z.iso.datetime().optional(),
    searchableAgainAt: z.iso.datetime().nullable()
  })
  .strict();

/**
 * What a "search this tier" press did across the dossier's characters.
 * `state` summarises them: `queued` when any search was reserved, then
 * `running` or `queued` when one was already in flight, then `searched`, for a
 * recent or a `settled` search, with the earliest `searchableAgainAt`, then `busy`, then `failed` when a search
 * could not be queued, then `no_evidence`.
 * `characters` says what happened to each one.
 */
export const dossierTierSearchResponseSchema = z
  .object({
    state: z.enum([
      "queued",
      "running",
      "searched",
      "busy",
      "failed",
      "no_evidence"
    ]),
    searchableAgainAt: z.iso.datetime().nullable(),
    characters: z.array(dossierTierSearchOutcomeSchema)
  })
  .strict();
export type DossierTierSearchResponse = z.infer<
  typeof dossierTierSearchResponseSchema
>;
export type DossierTierSearch = z.infer<typeof dossierTierSearchSchema>;
export type DossierTierSearchCharacter = z.infer<
  typeof dossierTierSearchCharacterSchema
>;
export type DossierTierSearchOutcome = z.infer<
  typeof dossierTierSearchOutcomeSchema
>;
export type DossierStartResponse = z.infer<typeof dossierStartResponseSchema>;
export type RecentDossierSearchesResponse = z.infer<
  typeof recentDossierSearchesResponseSchema
>;
export type ApplicantDossier = z.infer<typeof applicantDossierSchema>;

/**
 * Marks a dossier the schema accepted. The member is private so that TypeScript
 * drops the mark from any spread or rebuilt copy: a field added to a dossier
 * after validation leaves it unvalidated, and it no longer compiles where a
 * validated one is needed. Used only as a type and never constructed. It is not
 * a `declare class` because Playwright's Babel transform rejects those.
 */
abstract class ValidatedMark {
  private readonly validated = true;
}
export type ValidatedApplicantDossier = ApplicantDossier & ValidatedMark;

/** The one way to a `ValidatedApplicantDossier`. Throws on an invalid one. */
export function parseApplicantDossier(
  value: unknown
): ValidatedApplicantDossier {
  return applicantDossierSchema.parse(value) as ValidatedApplicantDossier;
}
