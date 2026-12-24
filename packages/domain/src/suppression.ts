import type { CharacterKey } from "./character-key";
import { canonicalCharacterId } from "./deduplicate";

/** Which of `keys` are suppressed now, answered in one read. */
export type FindSuppressed = (
  keys: readonly CharacterKey[]
) => Promise<readonly CharacterKey[]>;

/** The canonical ids of the suppressed `keys`. Asks nothing for no keys. */
export async function suppressedIds(
  findSuppressed: FindSuppressed,
  keys: readonly CharacterKey[]
): Promise<ReadonlySet<string>> {
  if (keys.length === 0) return new Set();
  return new Set((await findSuppressed(keys)).map(canonicalCharacterId));
}
