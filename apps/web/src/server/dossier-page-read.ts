import type { ApplicantDossier, CharacterKey } from "@slashwho/contracts";
import { canonicalCharacterId } from "@slashwho/domain/deduplicate";

import { GET } from "../app/api/dossiers/[region]/[realm]/[name]/route";
import { dossierApiPath } from "../lib/dossier-api";
import { dossierReadHeaders } from "../lib/dossier-read-trigger";
import {
  savedKeysCookie,
  type DossierTop,
  type ServerRead
} from "../lib/server-read";
import { operatorSessionCookieName } from "./operator-auth";

/**
 * Whether the server reads the dossier for this page visit (#1068). Only for a
 * browser opening the page itself: a crawler or link preview does not send
 * `Sec-Fetch-Dest: document`, and a prefetch names its purpose, so neither
 * starts evidence collection from here. Signed-in visitors and those with keys
 * saved in the browser keep the browser's own read.
 */
export function serverReadApplies(
  headers: Pick<Headers, "get" | "has">,
  hasCookie: (name: string) => boolean
): boolean {
  return (
    headers.get("sec-fetch-dest") === "document" &&
    !headers.has("sec-purpose") &&
    !headers.has("authorization") &&
    !hasCookie(operatorSessionCookieName) &&
    !hasCookie(savedKeysCookie)
  );
}

/**
 * The page's one dossier read, through the API route's own handler, so the
 * rate limit, account check, removal checks, response contract and request
 * record are the route's and cannot differ from it.
 */
export async function readDossierForPage(
  identity: CharacterKey,
  visitHeaders: Headers
): Promise<ServerRead> {
  const headers = new Headers(visitHeaders);
  for (const [name, value] of Object.entries(dossierReadHeaders("first")))
    headers.set(name, value);
  const response = await GET(
    // The host is never used: the route reads only the query.
    new Request(`http://page.invalid${dossierApiPath(identity)}`, { headers }),
    { params: Promise.resolve(identity) }
  );
  return {
    status: response.status,
    body: await response.text(),
    retryAfter: response.headers.get("retry-after")
  };
}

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
      ({ tierSearch }) =>
        tierSearch?.state !== "queued" && tierSearch?.state !== "running"
    )
  );
}

/**
 * What the server renders of a read: a finished dossier without its raids and
 * guild history, or null for any other answer. The body is the API route's own
 * validated answer, so it is not validated again.
 */
export function topOfRead(
  read: ServerRead,
  identity: CharacterKey,
  now: number
): DossierTop | null {
  if (read.status !== 200) return null;
  const whole = JSON.parse(read.body) as ApplicantDossier;
  if (!isFinishedDossier(whole, identity, now)) return null;
  const dossier = { ...whole, raids: [] };
  delete dossier.guildHistory;
  delete dossier.killedWith;
  return { dossier, renderedAt: now };
}
