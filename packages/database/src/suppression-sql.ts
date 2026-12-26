/** SQL expressions for a character's region, realm slug and normalized name. */
export type CharacterSql = Readonly<{
  region: string;
  realm: string;
  name: string;
}>;

/** The three columns of a table that keys characters the usual way. */
export const characterColumns = (table: string): CharacterSql => ({
  region: `${table}.region`,
  realm: `${table}.realm_slug`,
  name: `${table}.normalized_name`
});

/** The connected side of a `manual_dossier_connections` row. */
export const connectedColumns = (table: string): CharacterSql => ({
  region: `${table}.connected_region`,
  realm: `${table}.connected_realm_slug`,
  name: `${table}.connected_normalized_name`
});

/**
 * SQL that holds when two names are the same character for a removal. Both are
 * compared in one canonical spelling: the realm without its hyphens, and the
 * name in Unicode NFC. Region and name must otherwise match exactly.
 */
export const sameCharacterSpelling = (a: CharacterSql, b: CharacterSql) =>
  `${a.region} = ${b.region}
             AND replace(${a.realm}, '-', '') = replace(${b.realm}, '-', '')
             AND normalize(${a.name}, NFC) = normalize(${b.name}, NFC)`;

/**
 * SQL that holds while the named character is under an active suppression.
 * Every read that hides a removed character uses it, so they all agree. `at`
 * is the SQL time to judge the expiry by.
 */
export const suppressionActive = (name: CharacterSql, at = "now()") =>
  `EXISTS (
          SELECT 1
            FROM suppressed_characters suppression
           WHERE ${sameCharacterSpelling(characterColumns("suppression"), name)}
             AND (suppression.expires_at IS NULL OR suppression.expires_at > ${at})
        )`;
