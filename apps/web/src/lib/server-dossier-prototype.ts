import type { ApplicantDossier } from "@slashwho/contracts";
import { canonicalCharacterId } from "@slashwho/domain/deduplicate";
import type { CharacterKey } from "@slashwho/domain/character-key";

/**
 * PROTOTYPE (#1030), throwaway: how much of a finished dossier the server
 * renders. `off`, the default, is today's page. `full` renders all of it
 * as one piece; `split` renders all of it with the long sections streamed
 * behind the top; `top` renders the characters and Cutting Edge, and the browser the rest.
 * `late` is `top` with the rest's data sent after the top's HTML instead of
 * ahead of it. `hold` is `late` without a loading view: nothing is sent until
 * the read has answered, so nothing has to be swapped in.
 */
export type ServerDossierMode =
  "off" | "full" | "split" | "top" | "late" | "hold";

/** The dossier API's own answer, as the page's server render received it. */
export type ServerDossierRead = Readonly<{
  status: number;
  body: string;
  retryAfter: string | null;
}>;

/**
 * Says only that this browser has saved provider keys, never what they are,
 * so the server leaves those visitors to the browser's own read.
 */
export const savedKeysCookie = "slashwho-browser-keys";

/** Whether nothing about this dossier is still being researched. */
export function isFinishedDossier(
  dossier: ApplicantDossier,
  identity: CharacterKey,
  now: number
): boolean {
  return (
    canonicalCharacterId(dossier.root) === canonicalCharacterId(identity) &&
    // `partial` is as finished as `complete`: its limitations are on show.
    (dossier.research.state === "complete" ||
      dossier.research.state === "partial") &&
    !dossier.groupStale &&
    dossier.connectionsPending !== true &&
    !dossier.evidenceRunIds?.length &&
    dossier.characters.every(
      (character) =>
        character.source !== "submitted" &&
        (character.excluded ||
          (character.evidenceState !== "waiting" &&
            character.evidenceState !== "scanning" &&
            character.researchState !== "gathering" &&
            (character.evidenceResumesAt === undefined ||
              Date.parse(character.evidenceResumesAt) > now)))
    ) &&
    dossier.raids.every(
      (raid) =>
        raid.tierSearch?.state !== "queued" &&
        raid.tierSearch?.state !== "running"
    )
  );
}
