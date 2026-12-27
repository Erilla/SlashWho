"use client";

import type { ApplicantDossier, CharacterKey } from "@slashwho/contracts";
import { useState } from "react";

import { dossierApiPath } from "../../../../../lib/dossier-api";
import { dossierCheck } from "../../../../../lib/dossier-check";
import { earlyReadSlot } from "../../../../../lib/early-dossier-read";
import {
  isFinishedDossier,
  type ServerDossierMode,
  type ServerDossierRead
} from "../../../../../lib/server-dossier-prototype";
import { DossierPageClient } from "./dossier-page-client";

type FirstView = Readonly<{
  dossier: ApplicantDossier | null;
  /** The browser fills the raids and guild history in once it has the page. */
  topOnly: boolean;
}>;

function finishedDossier(
  { status, body }: ServerDossierRead,
  identity: CharacterKey
): ApplicantDossier | null {
  if (status !== 200) return null;
  try {
    const parsed = dossierCheck.safeParse(JSON.parse(body));
    return parsed.success &&
      isFinishedDossier(parsed.data, identity, Date.now())
      ? parsed.data
      : null;
  } catch {
    return null;
  }
}

/**
 * Leaves the server's answer where the page looks for its first read, so an
 * unfinished or refused dossier follows today's path with no second request.
 */
function handToPage(path: string, read: ServerDossierRead): void {
  if (typeof window === "undefined") return;
  const response = Promise.resolve(
    new Response(read.body, {
      status: read.status,
      headers: {
        "content-type": "application/json",
        ...(read.retryAfter ? { "retry-after": read.retryAfter } : {})
      }
    })
  );
  (window as unknown as Record<string, unknown>)[earlyReadSlot] = {
    path,
    response
  };
}

/**
 * PROTOTYPE (#1030): the dossier page around a read the server has made. It
 * renders the same first view on the server and as the browser takes over.
 */
export function ServerReadDossier({
  identity,
  read,
  rest,
  mode
}: Readonly<{
  identity: CharacterKey;
  read: ServerDossierRead;
  /** The whole dossier, when `read` holds only its top. */
  rest?: Promise<string> | undefined;
  mode: ServerDossierMode;
}>) {
  const [first] = useState<FirstView>(() => {
    const dossier = finishedDossier(read, identity);
    if (!dossier) handToPage(dossierApiPath(identity), read);
    return {
      dossier,
      topOnly: dossier !== null && (mode === "top" || rest !== undefined)
    };
  });
  return (
    <DossierPageClient
      identity={identity}
      initialDossier={first.dossier}
      jobId={null}
      noteSavedKeys
      splitSections={first.dossier !== null && mode === "split"}
      topFirst={first.topOnly}
      rest={first.topOnly ? rest : undefined}
    />
  );
}
