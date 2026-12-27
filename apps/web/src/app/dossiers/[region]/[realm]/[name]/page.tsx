import type { CharacterKey } from "@slashwho/contracts";
import type { Metadata } from "next";
import { notFound, permanentRedirect } from "next/navigation";
import { Suspense } from "react";

import { PageViewBeacon } from "../../../../../components/page-view-beacon";
import { EarlyDossierReadScript } from "../../../../../components/early-dossier-read-script";
import { parseCharacterRoute } from "../../../../../lib/character-route";
import { dossierApiPath } from "../../../../../lib/dossier-api";
import { dossierTitle } from "../../../../../lib/dossier-title";
import {
  readDossierForPage,
  serverDossierMode,
  serverReadApplies,
  topOfRead
} from "../../../../../server/server-dossier-prototype";
import type { ServerDossierMode } from "../../../../../lib/server-dossier-prototype";
import { DossierPageClient } from "./dossier-page-client";
import { ServerReadDossier } from "./server-read-dossier";

type DossierPageProps = Readonly<{
  params: Promise<{ region: string; realm: string; name: string }>;
  searchParams: Promise<{ job?: string | string[] }>;
}>;

function parseRoute(params: { region: string; realm: string; name: string }) {
  try {
    return parseCharacterRoute(params);
  } catch {
    notFound();
  }
}

/**
 * The guild is not known here: a dossier is read by the browser, and reading
 * it server-side just to title the tab would cost a request on every view. The
 * character and realm are in the route, so the tab is correct immediately and
 * the client adds the guild once the dossier arrives.
 */
export async function generateMetadata({
  params
}: Pick<DossierPageProps, "params">): Promise<Metadata> {
  const parsed = parseRoute(await params);
  return { title: dossierTitle(parsed.key, null) };
}

/** PROTOTYPE (#1030): streamed in once the server's read has answered. */
async function ServerDossier({
  identity,
  mode
}: Readonly<{ identity: CharacterKey; mode: ServerDossierMode }>) {
  const read = await readDossierForPage(identity);
  const parts =
    mode === "late" || mode === "hold" ? topOfRead(read, identity) : null;
  return (
    <ServerReadDossier
      identity={identity}
      read={parts?.top ?? read}
      rest={parts?.rest}
      mode={mode}
    />
  );
}

export default async function DossierPage({
  params,
  searchParams
}: DossierPageProps) {
  const raw = await params;
  const parsed = parseRoute(raw);
  const identity = parsed.key;
  const jobParam = (await searchParams).job;
  const jobId = typeof jobParam === "string" ? jobParam : null;
  const canonicalPath = `/dossiers/${identity.region}/${identity.realm}/${identity.name}`;

  if (!parsed.canonical) {
    permanentRedirect(jobId ? `${canonicalPath}?job=${jobId}` : canonicalPath);
  }

  const mode = serverDossierMode();
  if (mode !== "off" && !jobId && (await serverReadApplies())) {
    if (mode === "hold")
      return (
        <>
          <ServerDossier identity={identity} mode={mode} />
          <PageViewBeacon page="dossier" />
        </>
      );
    return (
      <>
        {/* The fallback is today's loading view. React never hydrates the
            fallback of a boundary still streaming, so it sends no read. */}
        <Suspense
          fallback={
            <DossierPageClient
              identity={identity}
              initialDossier={null}
              jobId={null}
            />
          }
        >
          <ServerDossier identity={identity} mode={mode} />
        </Suspense>
        <PageViewBeacon page="dossier" />
      </>
    );
  }

  // The read starts from the HTML rather than waiting for the client (#667).
  // It goes out from the browser, not from here, so it carries the visitor's
  // own session and passes the read route's credentials and rate limit.
  return (
    <>
      <EarlyDossierReadScript path={dossierApiPath(identity)} />
      <DossierPageClient
        identity={identity}
        initialDossier={null}
        jobId={jobId}
        noteSavedKeys={mode !== "off"}
      />
      <PageViewBeacon page="dossier" />
    </>
  );
}
