"use client";

import { useReportWebVitals } from "next/web-vitals";

import { reportDossierVital } from "../lib/dossier-load-view";

/** Loaded on demand: the library is not needed to show a dossier (#1030). */
export default function DossierWebVitals() {
  useReportWebVitals(reportDossierVital);
  return null;
}
