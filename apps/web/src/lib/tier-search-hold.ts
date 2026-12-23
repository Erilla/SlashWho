import type { ApplicantDossier, CharacterKey } from "@slashwho/contracts";

/** Why no press could queue a search of a tier that is not itself in flight. */
export type TierSearchHold =
  | Readonly<{ kind: "other_tier"; raidName: string }>
  | Readonly<{ kind: "all_busy"; count: number }>;

/** The caller's search limit, as the last refusal described it. */
export type TierSearchLimit = Readonly<{
  /** Epoch milliseconds; null when the refusal gave no usable time. */
  retryAt: number | null;
  /** The time has passed, so the caller may search again. */
  over: boolean;
}>;

export const tierSearchKey = (key: CharacterKey) =>
  `${key.region}/${key.realm}/${key.name}`;

/** Each listed character, and whether a collection is running for it. */
export type CollectingCharacters = ReadonlyMap<string, boolean>;

export function collectingCharacters(
  characters: ApplicantDossier["characters"]
): CollectingCharacters {
  return new Map(
    characters
      .filter((character) => !character.excluded)
      .map((character) => [
        tierSearchKey(character.key),
        // As the page's polling decides it: a snapshot from before
        // `evidenceState` carries a `researchState` no run keeps current, and
        // holding a button on that would hold it for good.
        character.evidenceState === "waiting" ||
          character.evidenceState === "scanning" ||
          (character.evidenceState !== undefined &&
            character.researchState === "gathering")
      ])
  );
}

const inFlight = (raid: ApplicantDossier["raids"][number]) =>
  raid.tierSearch?.state === "queued" || raid.tierSearch?.state === "running";

/**
 * Why a tier cannot be searched right now, from the dossier alone, so it
 * clears as the page's polling sees the work finish (#853). A character past
 * the display cap has no known state, so it is never taken to be busy.
 */
export function tierSearchHold(
  dossier: Pick<ApplicantDossier, "raids" | "characters" | "limitations">,
  raidId: string
): TierSearchHold | null {
  const raid = dossier.raids.find((item) => item.raidId === raidId);
  if (!raid || inFlight(raid)) return null;
  const other = dossier.raids.find(inFlight);
  if (other) return { kind: "other_tier", raidName: other.raidName };

  const collecting = collectingCharacters(dossier.characters);
  const excluded = new Set(
    dossier.characters
      .filter((character) => character.excluded)
      .map((character) => tierSearchKey(character.key))
  );
  const remaining = raid.tierSearch
    ? raid.tierSearch.characters
        .filter((character) => character.state === "not_searched")
        .map((character) => tierSearchKey(character.key))
    : [
        ...collecting.keys(),
        // The dossier names characters past its display cap only here.
        ...dossier.limitations.flatMap((item) =>
          item.character && !excluded.has(tierSearchKey(item.character))
            ? [tierSearchKey(item.character)]
            : []
        )
      ];
  const count = new Set(remaining).size;
  return count > 0 && remaining.every((id) => collecting.get(id) === true)
    ? { kind: "all_busy", count }
    : null;
}
