import { foldRealm } from "@slashwho/domain";

import { nonEmptyString, record } from "./primitives";

/** A realm with its case, accents, spaces and punctuation dropped. */
export function foldedRealmSpelling(value: string): string {
  return foldRealm(value).replaceAll(/[^\p{L}\p{N}]/gu, "");
}

/**
 * The spellings Warcraft Logs gives for each realm (#784).
 *
 * It names one realm three ways: a slug (`howling-fjord`), a name in the
 * realm's own language (`Ревущий фьорд`), and in a log that name without its
 * spaces (`Ревущийфьорд`). Only a server object that gives them together says
 * they are one realm, so they are learnt from those and from nothing else:
 * no table of ours, and no guess from who plays there.
 */
export type RealmSpellings = Readonly<{
  /**
   * Learns one upstream server object. One that does not state its slug and
   * its region teaches nothing. Returns whether anything new was learnt.
   */
  learn(server: unknown): boolean;
  /**
   * Whether two spellings name one realm of a region: they fold to the same
   * text, or Warcraft Logs gave both for the same slug. A spelling nobody has
   * explained matches only itself.
   */
  same(region: string, a: string, b: string): boolean;
}>;

export function createRealmSpellings(): RealmSpellings {
  // The slug each spelling belongs to, by region. Null once two slugs have
  // claimed one spelling, which then says nothing about which realm is meant.
  const slugs = new Map<string, string | null>();
  const keyOf = (region: string, folded: string) =>
    `${region.toLocaleLowerCase("en-US")}\0${folded}`;
  return {
    learn(value) {
      const server = record(value);
      const region = nonEmptyString(record(server?.region)?.slug);
      const slug = foldedRealmSpelling(nonEmptyString(server?.slug) ?? "");
      if (!region || !slug) return false;
      let learnt = false;
      for (const spelling of [slug, server?.name, server?.normalizedName]) {
        const folded = foldedRealmSpelling(nonEmptyString(spelling) ?? "");
        if (!folded) continue;
        const key = keyOf(region, folded);
        const known = slugs.get(key);
        if (known === slug || known === null) continue;
        slugs.set(key, known === undefined ? slug : null);
        learnt = true;
      }
      return learnt;
    },
    same(region, a, b) {
      const [left, right] = [foldedRealmSpelling(a), foldedRealmSpelling(b)];
      if (!left || !right) return false;
      if (left === right) return true;
      const slug = slugs.get(keyOf(region, left));
      return Boolean(slug) && slug === slugs.get(keyOf(region, right));
    }
  };
}

/** Whether a server object itself gives this spelling. */
export function serverHasSpelling(server: unknown, spelling: string): boolean {
  const folded = foldedRealmSpelling(spelling);
  const entry = record(server);
  return (
    folded !== "" &&
    [entry?.slug, entry?.name, entry?.normalizedName].some(
      (given) => foldedRealmSpelling(nonEmptyString(given) ?? "") === folded
    )
  );
}

/** Learns the realm of everyone a hydrated report ranks. */
export function learnRankedRealms(
  realms: RealmSpellings,
  value: unknown
): boolean {
  const report = record(record(record(value)?.data)?.reportData)?.report;
  const ranked = record(report)?.rankedCharacters;
  let learnt = false;
  for (const character of Array.isArray(ranked) ? ranked : []) {
    if (realms.learn(record(character)?.server)) learnt = true;
  }
  return learnt;
}
