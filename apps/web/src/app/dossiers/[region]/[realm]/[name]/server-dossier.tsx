import type { CharacterKey } from "@slashwho/contracts";
import { cookies, headers } from "next/headers";

import {
  readDossierForPage,
  serverReadApplies,
  topOfRead
} from "../../../../../server/dossier-page-read";
import { DossierPageClient } from "./dossier-page-client";
import { ServerReadDossier } from "./server-read-dossier";

/** `serverReadApplies` for the visit being rendered. */
export async function serverReadsThisVisit(): Promise<boolean> {
  const jar = await cookies();
  return serverReadApplies(await headers(), (name) => jar.has(name));
}

/**
 * A dossier read by the server and streamed in behind the loading view: the
 * top as HTML and then the whole dossier as data, or just the answer when
 * there is no finished dossier to show (#1068).
 */
export async function ServerDossier({
  identity
}: Readonly<{ identity: CharacterKey }>) {
  const visitHeaders = new Headers(await headers());
  let read, top;
  try {
    read = await readDossierForPage(identity, visitHeaders);
    top = topOfRead(read, identity, Date.now());
  } catch {
    // The route records its own failures. The browser reads for itself.
    return (
      <DossierPageClient
        identity={identity}
        initialDossier={null}
        jobId={null}
      />
    );
  }
  // The data goes as a promise of its own, though it has already arrived: sent
  // with the top, it would go ahead of the top's HTML and hold a phone up.
  return (
    <ServerReadDossier
      identity={identity}
      read={Promise.resolve(read)}
      top={top}
    />
  );
}
