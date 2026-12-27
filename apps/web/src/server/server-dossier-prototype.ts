import type { CharacterKey } from "@slashwho/domain";
import { cookies, headers } from "next/headers";

import { GET } from "../app/api/dossiers/[region]/[realm]/[name]/route";
import { dossierApiPath } from "../lib/dossier-api";
import { dossierReadHeaders } from "../lib/dossier-read-trigger";
import {
  savedKeysCookie,
  type ServerDossierMode,
  type ServerDossierRead
} from "../lib/server-dossier-prototype";

/**
 * PROTOTYPE (#1030). PROTOTYPE_SERVER_DOSSIER is read on each request, so one
 * build serves every version. Anything but `full`, `split` or `top` is off.
 */
export function serverDossierMode(): ServerDossierMode {
  const value = process.env.PROTOTYPE_SERVER_DOSSIER;
  return value === "full" || value === "split" || value === "top"
    ? value
    : "off";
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
