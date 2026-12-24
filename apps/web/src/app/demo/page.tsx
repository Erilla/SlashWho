import {
  applicantDossierSchema,
  dossierBossEvidenceSchema,
  type CharacterKey,
  type DossierBossEvidence
} from "@slashwho/contracts";
import type { Metadata } from "next";
import { notFound } from "next/navigation";

import { PageViewBeacon } from "../../components/page-view-beacon";
import { DossierPageClient } from "../dossiers/[region]/[realm]/[name]/dossier-page-client";
import capturedEvidence from "./ryii-boss-evidence.json";
import capturedDossier from "./ryii-dossier.json";

/**
 * A frozen dossier for showing the applicant view without touching the API.
 * Refresh the capture with `pnpm capture:demo-dossier`.
 */

const demoIdentity: CharacterKey = {
  region: "eu",
  realm: "silvermoon",
  name: "ryii"
};

export const metadata: Metadata = {
  title: "Demo applicant dossier"
};

/** The evidence panels' contents, which the live page reads one at a time. */
function bossEvidence(): Record<string, Record<string, DossierBossEvidence>> {
  return Object.fromEntries(
    Object.entries(capturedEvidence).map(([raidId, bosses]) => [
      raidId,
      Object.fromEntries(
        Object.entries(bosses).map(([bossId, evidence]) => [
          bossId,
          dossierBossEvidenceSchema.parse(evidence)
        ])
      )
    ])
  );
}

export default function DemoPage() {
  const parsed = applicantDossierSchema.safeParse(capturedDossier);
  if (!parsed.success) notFound();

  return (
    <>
      <DossierPageClient
        bossEvidence={bossEvidence()}
        canAddCharacters={false}
        identity={demoIdentity}
        initialDossier={parsed.data}
        jobId={null}
      />
      <PageViewBeacon page="demo" />
    </>
  );
}
