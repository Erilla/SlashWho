import type { CharacterKey } from "@slashwho/contracts";
import type { Metadata } from "next";

import { PageViewBeacon } from "../../components/page-view-beacon";
import { DossierPageClient } from "../dossiers/[region]/[realm]/[name]/dossier-page-client";
import { evidencePath, initialDossier } from "./capture";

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

export default function DemoPage() {
  return (
    <>
      <DossierPageClient
        canAddCharacters={false}
        frozenEvidencePath={evidencePath}
        identity={demoIdentity}
        initialDossier={initialDossier}
        jobId={null}
      />
      <PageViewBeacon page="demo" />
    </>
  );
}
