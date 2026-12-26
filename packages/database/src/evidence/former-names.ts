import {
  canonicalCharacterId,
  parseApplicantCharacterUrl,
  type CharacterKey
} from "@slashwho/domain";

import type { Queryable } from "../sql";

/**
 * Former names follow the same removal rules as connected characters: one
 * under an active suppression is neither shown, collected nor accepted. The
 * rows are kept and filtered as they are read, so a suppression that expires
 * or is lifted needs no data change.
 */

/** SQL that holds while the named character is under an active suppression. */
export const suppressionActive = (
  name: Readonly<{ region: string; realm: string; name: string }>
) => `EXISTS (
          SELECT 1
            FROM suppressed_characters suppression
           WHERE suppression.region = ${name.region}
             AND suppression.realm_slug = ${name.realm}
             AND suppression.normalized_name = ${name.name}
             AND (suppression.expires_at IS NULL OR suppression.expires_at > now())
        )`;

/** The same for a `character_historic_aliases` row read as `alias`. */
export const aliasSuppressed = suppressionActive({
  region: "alias.region",
  realm: "alias.realm_slug",
  name: "alias.normalized_name"
});

/**
 * A run's stored `historic_alias_progress`, without the former names under an
 * active suppression: a scan nobody will resume must not read as unfinished.
 */
export const collectableAliasProgress = `(
          SELECT COALESCE(jsonb_agg(progress.item ORDER BY progress.ordinal), '[]'::jsonb)
            FROM jsonb_array_elements(
                   CASE WHEN jsonb_typeof(historic_alias_progress) = 'array'
                        THEN historic_alias_progress ELSE '[]'::jsonb END
                 ) WITH ORDINALITY AS progress(item, ordinal)
           WHERE NOT ${suppressionActive({
             region: "progress.item #>> '{key,region}'",
             realm: "progress.item #>> '{key,realm}'",
             name: "progress.item #>> '{key,name}'"
           })}
        ) AS historic_alias_progress`;

/** The character a tier best's rankings page belongs to. */
function rankingsCharacter(rankingsUrl: string): CharacterKey | null {
  try {
    const url = new URL(rankingsUrl);
    url.hash = "";
    url.search = "";
    return parseApplicantCharacterUrl(url.href);
  } catch {
    return null;
  }
}

/**
 * Tier bests as a reader may see them. One read under a former name links to
 * that name's rankings page, so it is left out while the name is under an
 * active suppression. Queries only when a former name's page is among them.
 */
export async function withoutSuppressedTierBests<
  T extends Readonly<{ rankingsUrl: string }>
>(client: Queryable, key: CharacterKey, tierBests: readonly T[]): Promise<T[]> {
  const own = canonicalCharacterId(key);
  const named = tierBests.map((tierBest) => {
    const character = rankingsCharacter(tierBest.rankingsUrl);
    const id = character && canonicalCharacterId(character);
    return { tierBest, character, id: id === own ? null : id };
  });
  const others = new Map(
    named.flatMap(({ character, id }) =>
      character && id ? [[id, character] as const] : []
    )
  );
  if (others.size === 0) return [...tierBests];
  const keys = [...others.values()];
  const { rows } = await client.query<CharacterKey>(
    `SELECT alias.region, alias.realm_slug AS realm,
            alias.normalized_name AS name
       FROM unnest($1::text[], $2::text[], $3::text[])
              AS alias(region, realm_slug, normalized_name)
      WHERE ${aliasSuppressed}`,
    [
      keys.map((item) => item.region),
      keys.map((item) => item.realm),
      keys.map((item) => item.name)
    ]
  );
  const suppressed = new Set(rows.map(canonicalCharacterId));
  return named.flatMap(({ tierBest, id }) =>
    id && suppressed.has(id) ? [] : [tierBest]
  );
}
