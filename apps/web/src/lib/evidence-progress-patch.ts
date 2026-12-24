import type {
  ApplicantDossier,
  EvidenceRunProgressResponse
} from "@slashwho/contracts";
import { canonicalCharacterId } from "@slashwho/domain/deduplicate";

type Raid = ApplicantDossier["raids"][number];
type TierSearch = NonNullable<Raid["tierSearch"]>;
type RunProgress = EvidenceRunProgressResponse["runs"][number];

/**
 * Follows a tier search's own runs between full reads (#853): one put off for
 * the hourly allowance, or starting again, changes nothing a full read is
 * otherwise made for. How a search ended is only ever told by a full read.
 */
function patchTierSearch(
  tierSearch: TierSearch,
  runs: ReadonlyMap<string, RunProgress>
): TierSearch {
  let changed = false;
  const characters = tierSearch.characters.map((character) => {
    const run = character.runId ? runs.get(character.runId) : undefined;
    if (!run || run.state === "settled") return character;
    // `state` calls a deferred run queued for as long as it carries the
    // refusal; `evidenceState` is its status, so one claimed again is running.
    const state =
      run.waitingUntil !== undefined
        ? ("waiting" as const)
        : run.evidenceState === "scanning"
          ? ("running" as const)
          : ("queued" as const);
    const waitingUntil = run.waitingUntil ?? undefined;
    if (character.state === state && character.waitingUntil === waitingUntil)
      return character;
    changed = true;
    const next = { ...character, state };
    delete next.waitingUntil;
    return waitingUntil ? { ...next, waitingUntil } : next;
  });
  if (!changed) return tierSearch;
  return {
    ...tierSearch,
    state: characters.some((character) => character.state === "running")
      ? "running"
      : "queued",
    characters
  };
}

/** Patch collection courtesy fields only; published evidence stays authoritative. */
export function patchEvidenceProgress(
  dossier: ApplicantDossier,
  runs: EvidenceRunProgressResponse["runs"],
  hasMissingRuns = false
): ApplicantDossier {
  let changed = false;
  const characters = dossier.characters.map((character) => {
    if (character.excluded) return character;
    const identities = [
      character.key,
      ...(character.warcraftLogsAliases ?? [])
    ];
    const active = identities.flatMap((key) =>
      runs.filter(
        (run) =>
          run.state !== "settled" &&
          canonicalCharacterId(run.key) === canonicalCharacterId(key)
      )
    );
    const selected = active[0];
    if (!selected) return character;

    const evidenceState =
      identities.length > 1
        ? character.evidenceState === "waiting" &&
          !hasMissingRuns &&
          active.every((run) => run.state === "running")
          ? "scanning"
          : character.evidenceState
        : character.evidenceState === "complete" ||
            character.evidenceState === "partial"
          ? character.evidenceState
          : selected.evidenceState;
    // Dossier rows require a non-empty phase list when present. An empty
    // initialised ledger cannot erase progress the authoritative read showed.
    const collectionProgress = selected.collectionProgress.length
      ? selected.collectionProgress
      : character.collectionProgress;
    if (
      character.evidenceState === evidenceState &&
      character.researchState === "gathering" &&
      JSON.stringify(character.collectionProgress) ===
        JSON.stringify(collectionProgress)
    )
      return character;
    changed = true;
    return {
      ...character,
      ...(evidenceState === undefined ? {} : { evidenceState }),
      ...(collectionProgress === undefined ? {} : { collectionProgress }),
      researchState: "gathering" as const
    };
  });
  const byId = new Map(runs.map((run) => [run.id, run]));
  let raidsChanged = false;
  const raids = dossier.raids.map((raid) => {
    if (!raid.tierSearch) return raid;
    const tierSearch = patchTierSearch(raid.tierSearch, byId);
    if (tierSearch === raid.tierSearch) return raid;
    raidsChanged = true;
    return { ...raid, tierSearch };
  });
  if (!changed && !raidsChanged) return dossier;
  return { ...dossier, characters, ...(raidsChanged ? { raids } : {}) };
}
