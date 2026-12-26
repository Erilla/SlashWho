"use client";

import { lazy, Suspense, useEffect, useState } from "react";

import {
  isLoadedDossierView,
  openDossierLoadView,
  reportDossierShown,
  reportDossierTrouble,
  reportResearchFollowed
} from "../lib/dossier-load-view";

const DossierWebVitals = lazy(() =>
  // Without them the report leaves its web vitals out; the page is unharmed.
  import("./dossier-web-vitals").catch(() => ({ default: () => null }))
);

/**
 * Reports how this dossier page view loaded, once, as it ends (#795). It is
 * rendered inside the page so that its effects run before the page's own: the
 * view is open by the time the first read starts.
 */
export function DossierLoadReporter({
  characterCount,
  rootOnly,
  researching,
  pollUnavailable,
  unreachable
}: Readonly<{
  /** Null until a dossier is on show. */
  characterCount: number | null;
  /** The dossier is only the searched character, with research to follow. */
  rootOnly: boolean;
  researching: boolean;
  pollUnavailable: boolean;
  unreachable: boolean;
}>) {
  const [loaded, setLoaded] = useState(false);
  useEffect(() => {
    const close = openDossierLoadView();
    setLoaded(isLoadedDossierView());
    return close;
  }, []);
  useEffect(() => {
    if (researching) reportResearchFollowed();
  }, [researching]);
  useEffect(() => {
    if (characterCount !== null) reportDossierShown(characterCount, rootOnly);
  }, [characterCount, rootOnly]);
  useEffect(() => {
    if (pollUnavailable) reportDossierTrouble("pollUnavailable");
  }, [pollUnavailable]);
  useEffect(() => {
    if (unreachable) reportDossierTrouble("unreachable");
  }, [unreachable]);

  return loaded ? (
    <Suspense fallback={null}>
      <DossierWebVitals />
    </Suspense>
  ) : null;
}
