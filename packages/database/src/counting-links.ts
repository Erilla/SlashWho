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
 * The counting links, each with its source (null for a manual link). Built by
 * one function so a variant can only ever drop a rule, never restate one:
 * `rejections: false` is for the replay alone, which explains a removal by
 * comparing reach with and without the rejection rule.
 */
function countingLinksWithStrength(
  options: { rejections: boolean } = { rejections: true }
): string {
  const observedRejection = options.rejections
    ? `AND ${PAIR_NOT_REJECTED("connection.character_low_id", "connection.character_high_id")}`
    : "";
  const manualRejection = options.rejections
    ? `AND ${PAIR_NOT_REJECTED("manual.root_character_id", "target.id")}`
    : "";
  return `
  SELECT DISTINCT connection.character_low_id AS a,
         connection.character_high_id AS b, connection.source AS source
  FROM character_connections connection
  WHERE connection.kind = 'observed'
    ${observedRejection}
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

export const COUNTING_LINKS = `SELECT DISTINCT a, b FROM (${COUNTING_LINKS_WITH_STRENGTH}) counting`;
export const COUNTING_LINKS_FROM = `SELECT a, b FROM (${COUNTING_LINKS}) counting_from WHERE a = ANY($1::uuid[]) OR b = ANY($1::uuid[])`;

/**
 * Whether the counting component of `$1` and that of `$2` (character ids)
 * hold any rejected pair between them: the group-against-group check that a
 * manual add (web or bot) and #813's link step make before linking, so a
 * link never rejoins what a reviewer separated.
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
