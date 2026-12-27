/**
 * The one record a dossier page view sends about itself (#795), and all it may
 * hold. The names are the same in the request and on the logged
 * `client_dossier_load` event. The browser code takes only types and limits
 * from here; the lists are for the server, which trusts nothing it is sent.
 */

/** Whether the page was loaded, or reached by a link inside the site. */
export const dossierLoadStarts = ["load", "navigation"] as const;

/** The first full dossier's JSON: under 100 KB, under 500 KB, or more. */
export const dossierSizeBuckets = ["small", "medium", "large"] as const;

/** How many characters the dossier lists, the searched one included. */
export const dossierCharacterBuckets = ["1", "2_to_5", "6_or_more"] as const;

/** Whole milliseconds, from 0 to `DOSSIER_LOAD_MAX_MS`. */
export const dossierLoadTimings = [
  "ttfbMs",
  "lcpMs",
  "inpMs",
  "dossierShownMs",
  "charactersShownMs",
  "firstParseMs",
  "firstValidateMs",
  "parseValidateMs"
] as const;

export const dossierLoadFlags = [
  "earlyRead",
  "followedResearch",
  "serverRead"
] as const;

/** Whole numbers, from 0 to `DOSSIER_LOAD_MAX_COUNT`. */
export const dossierLoadCounts = [
  "fullReads",
  "progressReads",
  "unreachable",
  "pollUnavailable"
] as const;

/**
 * The page's own requests, under the names their routes log. `dossier_initial`
 * is the read of the searched character alone, which the server logs as
 * `dossier` with `readKind` `initial`.
 */
export const dossierLoadEndpoints = [
  "dossier",
  "dossier_initial",
  "dossier_start",
  "dossier_research_status",
  "dossier_evidence_runs",
  "dossier_boss_evidence",
  "dossier_tier_search",
  "dossier_refresh"
] as const;

/**
 * `refused` is a status that is not an answer, `unexpected` a success whose
 * body was not what the page can read, and `network` no answer at all.
 */
export const dossierLoadOutcomes = [
  "refused",
  "unexpected",
  "network"
] as const;

export type DossierLoadEndpoint = (typeof dossierLoadEndpoints)[number];
export type DossierLoadOutcome = (typeof dossierLoadOutcomes)[number];
export type DossierLoadFailure = `${DossierLoadEndpoint}_${DossierLoadOutcome}`;
export type DossierLoadTiming = (typeof dossierLoadTimings)[number];
export type DossierLoadCount = (typeof dossierLoadCounts)[number];

export const dossierLoadFailures: readonly DossierLoadFailure[] =
  dossierLoadEndpoints.flatMap((endpoint) =>
    dossierLoadOutcomes.map((outcome) => `${endpoint}_${outcome}` as const)
  );

/** What a view sends. A value that was not measured is absent, never 0. */
export type DossierLoadReport = {
  viewStart: (typeof dossierLoadStarts)[number];
  sizeBucket?: (typeof dossierSizeBuckets)[number];
  characterBucket?: (typeof dossierCharacterBuckets)[number];
  cls?: number;
} & Partial<Record<DossierLoadTiming, number>> &
  Partial<Record<(typeof dossierLoadFlags)[number], boolean>> &
  Partial<Record<DossierLoadCount | DossierLoadFailure, number>>;

/**
 * Every field of a `client_dossier_load` event besides `event` itself.
 * `failures`, the sum of the per-endpoint counts, is the server's own.
 */
export const dossierLoadFields: readonly string[] = [
  "viewStart",
  "sizeBucket",
  "characterBucket",
  "cls",
  ...dossierLoadTimings,
  ...dossierLoadFlags,
  ...dossierLoadCounts,
  "failures",
  ...dossierLoadFailures
];
