import { z } from "zod";

import { characterKeySchema, collectionPhaseSchema } from "./dossier";

const timestampSchema = z.iso.datetime({ offset: true });

/**
 * Why an evidence run was queued: the path that reserved it (#708). A class,
 * never an identity -- no visitor, account, request URL or referrer.
 * `unknown` is a run reserved before origins were recorded, and is never a
 * guess at which path that was.
 */
export const evidenceRunOriginSchema = z.enum([
  "dossier_initial",
  "dossier_read",
  "refresh",
  "rebuild",
  "historic_alias",
  "tier_search",
  "resume_sweep",
  "applicant_sheet",
  "discovery",
  "fingerprint_admission",
  "unknown"
]);

export type EvidenceRunOrigin = z.infer<typeof evidenceRunOriginSchema>;

/** Every origin a reservation can be made with; `unknown` is history only. */
export type EvidenceRunRequestOrigin = Exclude<EvidenceRunOrigin, "unknown">;

/** How many more completed runs the monitor reveals each time it loads more. */
export const collectionMonitorCompletedPageSize = 50;
/** The most completed runs one monitor read returns, however far it scrolls. */
export const collectionMonitorCompletedLimitMax = 1_000;
/** How many more failed runs the monitor reveals each time it loads more. */
export const collectionMonitorFailedPageSize = 50;
/** The most failed runs one monitor read returns, however far it scrolls. */
export const collectionMonitorFailedLimitMax = 1_000;

export const collectionMonitorInFlightRunSchema = z
  .object({
    character: characterKeySchema,
    status: z.enum(["queued", "running", "retrying"]),
    origin: evidenceRunOriginSchema,
    /** The dossier root the run was reserved for; null when none was. */
    root: characterKeySchema.nullable(),
    attempt: z.number().int().nonnegative(),
    startedAt: timestampSchema.nullable(),
    elapsedSeconds: z.number().int().nonnegative().nullable(),
    retryAfterAt: timestampSchema.nullable(),
    /** The run's steps, as the dossier shows them; absent without a ledger. */
    collectionProgress: z.array(collectionPhaseSchema).min(1).optional()
  })
  .strict();

export const collectionMonitorCompletedRunSchema = z
  .object({
    character: characterKeySchema,
    state: z.enum(["complete", "partial"]),
    origin: evidenceRunOriginSchema,
    /** The dossier root the run was reserved for; null when none was. */
    root: characterKeySchema.nullable(),
    limitationCode: z.string().min(1).nullable(),
    parseLimitationCode: z.string().min(1).nullable(),
    completedAt: timestampSchema.nullable(),
    evidenceVersion: z.number().int().positive()
  })
  .strict();

export const collectionMonitorFailedRunSchema = z
  .object({
    character: characterKeySchema,
    origin: evidenceRunOriginSchema,
    /** The dossier root the run was reserved for; null when none was. */
    root: characterKeySchema.nullable(),
    errorCode: z.string().min(1).nullable(),
    stoppedAt: timestampSchema.nullable()
  })
  .strict();

/**
 * Why a fingerprint reservation was released without finishing (#882). The
 * worker's own release paths, then the database's: `cycle_ended` is a held
 * reservation the next continuation cleared, `delivery_consumed` one whose
 * fenced delivery was consumed, `delivery_abandoned` one whose admission was
 * retired after its job ended. A closed set, checked by the column too.
 */
export const fingerprintReleaseReasons = [
  "sweep_failed",
  "lifetime_exceeded",
  "superseded",
  "no_progress",
  "error",
  "cancelled",
  "cycle_ended",
  "delivery_consumed",
  "delivery_abandoned"
] as const;

export const fingerprintReleaseReasonSchema = z.enum(fingerprintReleaseReasons);

export type FingerprintReleaseReason = z.infer<
  typeof fingerprintReleaseReasonSchema
>;

/**
 * Where a discovery run's sweep chain stands (#884). Cycle 1 completes the
 * run, so the run's status alone cannot say whether the chain finished.
 *
 * - `none`: the run made no sweep of its own.
 * - `not_started`: the run is active and has not asked for a sweep yet.
 * - `sweeping`: a cycle holds a live reservation.
 * - `waiting_budget`: the next cycle does not fit the hourly budget.
 * - `waiting_turn`: the next cycle is queued and the budget has room.
 * - `retrying`: a failed cycle is backing off until `retryAt`.
 * - `interrupted`: unfinished, with nothing queued or running to resume it.
 * - `sealed`: the last cycle published and the cursor cleared, at `sealedAt`.
 * - `sealed_time_unknown`: sealed before the time was recorded.
 * - `abandoned`: gave up after too many cycles without progress.
 * - `replaced`: a newer run's sweep took the cursor over.
 * - `ended_early`: capped before any candidate, so it left no cursor.
 * - `failed`: the run failed before it published.
 */
export const discoverySweepStateSchema = z.enum([
  "none",
  "not_started",
  "sweeping",
  "waiting_budget",
  "waiting_turn",
  "retrying",
  "interrupted",
  "sealed",
  "sealed_time_unknown",
  "abandoned",
  "replaced",
  "ended_early",
  "failed"
]);

export type DiscoverySweepState = z.infer<typeof discoverySweepStateSchema>;

/**
 * What started a discovery run (#886, #881). A class, never an identity.
 *
 * - `search`: a visitor's search, or a page opened on a character that still
 *   needed one.
 * - `page`: a page refreshing the stale group it opened.
 * - `connection`: a character added to a dossier.
 * - `sweep`: a dossier read that found a connected-character sweep due.
 * - `applicant_sheet`: the applicant watcher.
 * - `bot`: a search made with the bot's API key.
 */
export const discoveryStartSchema = z.enum([
  "search",
  "page",
  "connection",
  "sweep",
  "applicant_sheet",
  "bot"
]);

export type DiscoveryStart = z.infer<typeof discoveryStartSchema>;

export const collectionMonitorDiscoveryRunSchema = z
  .object({
    character: characterKeySchema,
    /** Null when nothing recorded it, which is never a guess at what it was. */
    startedFrom: discoveryStartSchema.nullable(),
    status: z.enum(["queued", "running", "retrying", "complete", "failed"]),
    attempt: z.number().int().nonnegative(),
    requestedAt: timestampSchema,
    startedAt: timestampSchema.nullable(),
    /**
     * When the run failed, or when its first cycle published. A chain can
     * sweep for minutes after that; `sweep.sealedAt` is when it finished.
     */
    completedAt: timestampSchema.nullable(),
    errorCode: z.string().min(1).nullable(),
    /**
     * Why the run's latest fingerprint reservation was released without
     * finishing (#882): a closed code, or null when it finished, is still
     * held, or none was reserved.
     */
    fingerprintReleaseReason: fingerprintReleaseReasonSchema.nullable(),
    sweep: z
      .object({
        state: discoverySweepStateSchema,
        /** When the chain entered an unfinished state; null in every other. */
        since: timestampSchema.nullable(),
        retryAt: timestampSchema.nullable(),
        /** Null unless `state` is `sealed`: an unknown time is never guessed. */
        sealedAt: timestampSchema.nullable(),
        publishedCycles: z.number().int().nonnegative(),
        /**
         * Requests charged to the hourly budget, failed cycles included; null
         * when the run never held a reservation.
         */
        chargedRequests: z.number().int().nonnegative().nullable()
      })
      .strict()
  })
  .strict();

export const collectionMonitorResponseSchema = z
  .object({
    generatedAt: timestampSchema,
    hasActiveRuns: z.boolean(),
    inFlight: z.array(collectionMonitorInFlightRunSchema),
    /** The most recently completed runs, newest first, up to the requested limit. */
    completed: z.array(collectionMonitorCompletedRunSchema),
    /** Whether older completed runs exist beyond the ones returned. */
    hasMoreCompleted: z.boolean(),
    /** The most recently failed runs, newest first, up to the requested limit. */
    failed: z.array(collectionMonitorFailedRunSchema),
    /** Whether older failed runs exist beyond the ones returned. */
    hasMoreFailed: z.boolean(),
    /** The most recently requested discovery runs, newest first. */
    discoveryRuns: z.array(collectionMonitorDiscoveryRunSchema)
  })
  .strict();

export type CollectionMonitorResponse = z.infer<
  typeof collectionMonitorResponseSchema
>;
