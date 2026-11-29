import { CONNECTION_MERGE_TTL_DAYS } from "@slashwho/domain";

/**
 * One counting predicate for recompute, rebuild, audit, production reads and
 * #813's link step (#738).
 *
 * Every reader takes the links from `COUNTING_LINKS_WITH_STRENGTH`, or from
 * `COUNTING_LINKS` and `COUNTING_LINKS_FROM`, which are derived from it, so
 * no reader can keep its own copy of the rules.
 */

/**
 * True when the pair `(a, b)` has no `rejected` row. A pair is rejected
 * while any rejection row exists for it, in either order of its ends. It is
 * the single rejection rule for both halves of the counting links: observed
 * and manual (applicant links are manual rows). Phase 1 shipped it on the
 * observed half only, so a rejected manual link still counted (#903).
 */
export function PAIR_NOT_REJECTED(a: string, b: string): string {
  return `NOT EXISTS (
      SELECT 1 FROM character_connections rejection
      WHERE rejection.kind = 'rejected'
        AND rejection.character_low_id = LEAST(${a}, ${b})
        AND rejection.character_high_id = GREATEST(${a}, ${b})
    )`;
}

/**
 * True when an observed row was last observed within
 * `CONNECTION_MERGE_TTL_DAYS` of the transaction's `now()`, so one
 * consistent read sees one cut-off. Manual rows and rejections never expire.
 */
export function OBSERVED_NOT_EXPIRED(observedAt: string): string {
  return `${observedAt} > now() - make_interval(days => ${CONNECTION_MERGE_TTL_DAYS})`;
}

/**
 * The counting links, each with its source (null for a manual link). Built by
 * one function so a variant can only ever drop a rule, never restate one:
 * `rejections: false` is for the replay alone, which explains a removal by
 * comparing reach with and without the rejection rule; `expiry: false` is
 * for a cut's direct links, and for the replay's same comparison of expiry.
 */
function countingLinksWithStrength(
  options: { rejections?: boolean; expiry?: boolean } = {}
): string {
  const { rejections = true, expiry = true } = options;
  const observedRejection = rejections
    ? `AND ${PAIR_NOT_REJECTED("connection.character_low_id", "connection.character_high_id")}`
    : "";
  const observedExpiry = expiry
    ? `AND ${OBSERVED_NOT_EXPIRED("connection.observed_at")}`
    : "";
  const manualRejection = rejections
    ? `AND ${PAIR_NOT_REJECTED("manual.root_character_id", "target.id")}`
    : "";
  return `
  SELECT DISTINCT connection.character_low_id AS a,
         connection.character_high_id AS b, connection.source AS source
  FROM character_connections connection
  WHERE connection.kind = 'observed'
    ${observedRejection}
    ${observedExpiry}
  UNION
  SELECT manual.root_character_id, target.id, NULL
  FROM manual_dossier_connections manual
  JOIN characters target ON target.region = manual.connected_region
    AND target.realm_slug = manual.connected_realm_slug
    AND target.normalized_name = manual.connected_normalized_name
  WHERE target.id <> manual.root_character_id
    ${manualRejection}`;
}

export const COUNTING_LINKS_WITH_STRENGTH = countingLinksWithStrength();

/** The replay's comparison only: what would count were no pair rejected. */
export const LINKS_IGNORING_REJECTIONS = countingLinksWithStrength({
  rejections: false
});

/** The replay's comparison only: what would count were no link expired. */
export const LINKS_IGNORING_EXPIRY = countingLinksWithStrength({
  expiry: false
});

export const COUNTING_LINKS = `SELECT DISTINCT a, b FROM (${COUNTING_LINKS_WITH_STRENGTH}) counting`;

/**
 * Every direct link touching any of $1 that "Not the same person" must
 * reject: the counting links, rejection rule included, at any age. Its
 * only difference from `COUNTING_LINKS_FROM` is expiry, so a cut also
 * rejects an expired link, and its re-observation cannot rejoin (#903).
 */
export const DIRECT_LINKS_FROM = `SELECT DISTINCT a, b FROM (${countingLinksWithStrength({ expiry: false })}) direct_links WHERE a = ANY($1::uuid[]) OR b = ANY($1::uuid[])`;

/**
 * `links_valid_until` for the group of the character ids in $1: the oldest
 * counting observed pair's newest observation, plus the TTL. A pair counts
 * while any of its rows is fresh, so it lasts as long as its newest row.
 * NULL when the group has no counting observed link. Always later than
 * `now()` when not NULL, because only counting rows are read.
 */
export const LINKS_VALID_UNTIL = `
  SELECT min(last_observed) + make_interval(days => ${CONNECTION_MERGE_TTL_DAYS}) AS links_valid_until
  FROM (
    SELECT max(connection.observed_at) AS last_observed
    FROM character_connections connection
    WHERE connection.kind = 'observed'
      AND connection.character_low_id = ANY($1::uuid[])
      AND connection.character_high_id = ANY($1::uuid[])
      AND ${OBSERVED_NOT_EXPIRED("connection.observed_at")}
      AND ${PAIR_NOT_REJECTED("connection.character_low_id", "connection.character_high_id")}
    GROUP BY connection.character_low_id, connection.character_high_id
  ) pairs`;
export const COUNTING_LINKS_FROM = `SELECT a, b FROM (${COUNTING_LINKS}) counting_from WHERE a = ANY($1::uuid[]) OR b = ANY($1::uuid[])`;

/**
 * Whether the counting components of `$1` and `$2` (character ids) hold any
 * rejected pair between them, or within them: the group-against-group check
 * a manual add and #813's link step make before linking, so a link never
 * rejoins what a reviewer separated (#903).
 *
 * This is the strict rule, for links no reviewer chose (a bot add, an
 * applicant link). Two characters already in one component can share it
 * only through a transient rejoin, such as an observed link a later
 * discovery made; a manual or applicant row never expires, so allowing one
 * then would make that rejoin permanent with no alert.
 */
export const REJECTED_BETWEEN_IDS = `
  WITH RECURSIVE edges AS (${COUNTING_LINKS}),
  undirected AS (SELECT a, b FROM edges UNION SELECT b, a FROM edges),
  seeds(side, id) AS (SELECT 0, $1::uuid UNION ALL SELECT 1, $2::uuid),
  reach(side, id) AS (
    SELECT * FROM seeds
    UNION
    SELECT r.side, e.b FROM reach r JOIN undirected e ON e.a = r.id
  )
  SELECT 1 FROM character_connections c
  JOIN reach a ON a.side = 0 JOIN reach b ON b.side = 1
  WHERE c.kind = 'rejected'
    AND c.character_low_id = LEAST(a.id, b.id)
    AND c.character_high_id = GREATEST(a.id, b.id)
  LIMIT 1`;

/**
 * The reviewer's rule, for a web add a reviewer makes: as the strict rule,
 * except that two characters already in one component answer false. The
 * reviewer is looking at that group, and a link inside it merges nothing.
 */
export const REJECTED_BETWEEN_IDS_FOR_REVIEWER = `${REJECTED_BETWEEN_IDS.replace(
  "\n  LIMIT 1",
  "\n    AND NOT EXISTS (SELECT 1 FROM reach same WHERE same.side = 0 AND same.id = $2::uuid)\n  LIMIT 1"
)}`;
