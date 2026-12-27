import type { ApplicantDossier } from "@slashwho/contracts";
import type { CharacterKey } from "@slashwho/domain";
import { cookies, headers } from "next/headers";

import { GET } from "../app/api/dossiers/[region]/[realm]/[name]/route";
import { dossierApiPath } from "../lib/dossier-api";
import { dossierReadHeaders } from "../lib/dossier-read-trigger";
import {
  isFinishedDossier,
  savedKeysCookie,
  type ServerDossierMode,
  type ServerDossierRead
} from "../lib/server-dossier-prototype";

const modes: readonly ServerDossierMode[] = [
  "full",
  "split",
  "top",
  "late",
  "hold"
];

/**
 * PROTOTYPE (#1030). PROTOTYPE_SERVER_DOSSIER is read on each request, so one
 * build serves every version. Any other value is off.
 */
export function serverDossierMode(): ServerDossierMode {
  const value = process.env.PROTOTYPE_SERVER_DOSSIER;
  return modes.find((mode) => mode === value) ?? "off";
}

/**
 * Whether the server may read for this visit. Only a browser opening the page
 * itself: a crawler or link preview names no `Sec-Fetch-Dest`, and a client
 * navigation names `empty`, so neither starts evidence collection from here.
 * Signed-in visitors and those with keys in the browser keep today's path.
 */
export async function serverReadApplies(): Promise<boolean> {
  const requested = await headers();
  if (
    requested.get("sec-fetch-dest") !== "document" ||
    requested.has("sec-purpose") ||
    requested.has("authorization")
  )
    return false;
  const jar = await cookies();
  return !jar
    .getAll()
    .some(({ name }) => name === savedKeysCookie || name.startsWith("__Host-"));
}

/**
 * The page's one dossier read, through the API route's own handler, so the
 * rate limit, account check, removal checks, response contract and request
 * record are the route's and cannot differ from it.
 */
export async function readDossierForPage(
  identity: CharacterKey
): Promise<ServerDossierRead> {
  const requestHeaders = new Headers(await headers());
  for (const [name, value] of Object.entries(dossierReadHeaders("first")))
    requestHeaders.set(name, value);
  // The address is never used for a connection; only its query is read.
  const response = await GET(
    new Request(`http://page.invalid${dossierApiPath(identity)}`, {
      headers: requestHeaders
    }),
    { params: Promise.resolve(identity) }
  );
  return {
    status: response.status,
    body: await response.text(),
    retryAfter: response.headers.get("retry-after")
  };
}

/**
 * A finished dossier's read cut to what the top shows, with the whole of it
 * promised for after that HTML has gone. Null for any other read. The body is
 * the API route's own validated answer, so it is not validated again.
 */
export function topOfRead(
  read: ServerDossierRead,
  identity: CharacterKey
): Readonly<{ top: ServerDossierRead; rest: Promise<string> }> | null {
  if (read.status !== 200) return null;
  const dossier = JSON.parse(read.body) as ApplicantDossier;
  if (!isFinishedDossier(dossier, identity, Date.now())) return null;
  const top = { ...dossier, raids: [] };
  delete top.guildHistory;
  delete top.killedWith;
  return {
    top: { ...read, body: JSON.stringify(top) },
    // Long enough for the top to be rendered and flushed first.
    rest: new Promise((resolve) => setTimeout(() => resolve(read.body), 30))
  };
}
