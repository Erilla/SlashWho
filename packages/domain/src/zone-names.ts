import catalogue from "./raid-catalogue.generated.json";

// Upstream names are unbounded input. Retain a fixed number of pure results,
// evicting the oldest rather than growing the process with every spelling.
export function boundedMemo<T>(
  compute: (key: string) => T
): (key: string) => T {
  const cache = new Map<string, T>();
  return (key) => {
    if (cache.has(key)) return cache.get(key)!;
    const value = compute(key);
    if (cache.size >= 4096) cache.delete(cache.keys().next().value!);
    cache.set(key, value);
    return value;
  };
}

/**
 * The comparison key for an instance or boss name, shared by the raid and
 * dungeon catalogues so the two are keyed alike and a name cannot be a raid
 * under one spelling and a dungeon under another.
 *
 * It lives apart from both because each needs it: the dungeon catalogue asks
 * whether a raid claims a name, and the raid catalogue asks whether a zone is
 * a dungeon.
 */
export const normalizedZoneName = boundedMemo((value: string): string =>
  value
    .normalize("NFKD")
    .replace(/[^\p{L}\p{N}]+/gu, "")
    .toLocaleLowerCase("en-US")
);

const cataloguedRaidNames = new Set(
  catalogue.raids.map((raid) => normalizedZoneName(raid.raidName))
);

/**
 * Whether the raid catalogue claims this name at all.
 *
 * Deliberately not `lookupRaidByName(...) !== null`: an ambiguous name is
 * stored as `null` and still belongs to a raid, so it must not be available
 * for anything else to claim.
 */
export function isCataloguedRaidName(raidName: string): boolean {
  return cataloguedRaidNames.has(normalizedZoneName(raidName));
}
