import type { Metadata } from "next";
import { notFound, permanentRedirect } from "next/navigation";
import { Suspense } from "react";

import { PageViewBeacon } from "../../../../../components/page-view-beacon";
import { EarlyDossierReadScript } from "../../../../../components/early-dossier-read-script";
import { SavedKeysNote } from "../../../../../components/saved-keys-note";
import { UnstartedPageScript } from "../../../../../components/unstarted-page-script";
import { parseCharacterRoute } from "../../../../../lib/character-route";
import { dossierApiPath } from "../../../../../lib/dossier-api";
import { dossierTitle } from "../../../../../lib/dossier-title";
import { serverRenderedDossierEnabled } from "../../../../../server/config";
import { DossierPageClient } from "./dossier-page-client";
import { ServerDossier, serverReadsThisVisit } from "./server-dossier";
import { ServerReadBoundary } from "./server-read-dossier";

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

  const serverRendered = serverRenderedDossierEnabled();
  if (serverRendered && !jobId && (await serverReadsThisVisit()))
    return (
      <>
        <UnstartedPageScript />
        <ServerReadBoundary identity={identity}>
          {/* The fallback is the usual loading view, sent at once. React never
              hydrates the fallback of a boundary that is still streaming, so
              it sends no read of its own. */}
          <Suspense
            fallback={
              <DossierPageClient
                identity={identity}
                initialDossier={null}
                jobId={null}
              />
            }
          >
            <ServerDossier identity={identity} />
          </Suspense>
        </ServerReadBoundary>
        <SavedKeysNote />
        <PageViewBeacon page="dossier" />
      </>
    );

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
      />
      {serverRendered ? <SavedKeysNote /> : null}
      <PageViewBeacon page="dossier" />
    </>
  );
}
