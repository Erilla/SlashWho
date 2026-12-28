import {
  applicantDossierSchema,
  frozenBossEvidenceSchema
} from "@slashwho/contracts";
import {
  dossierCheck,
  frozenBossEvidenceCheck
} from "@slashwho/contracts/client";
import { expect, it } from "vitest";

import { bossEvidence, evidenceBosses } from "../app/demo/capture";
import demoDossier from "../app/demo/ryii-dossier.json";

// The checks are held to their schemas in packages/contracts. These put both
// over a whole captured dossier.

it("accepts the frozen demo dossier, as the contract does", () => {
  const checked = dossierCheck.safeParse(demoDossier);
  expect(checked.success).toBe(true);
  // The same object, equal to the copy the full schema makes.
  expect(checked.data).toBe(demoDossier);
  expect(applicantDossierSchema.parse(demoDossier)).toEqual(demoDossier);
});

it("accepts every frozen evidence file, as the contract does", () => {
  expect(evidenceBosses.length).toBeGreaterThan(0);
  for (const { raidId, bossId } of evidenceBosses) {
    const evidence = bossEvidence(raidId, bossId);
    expect(frozenBossEvidenceSchema.parse(evidence)).toEqual(evidence);
    expect(frozenBossEvidenceCheck.safeParse(evidence).data).toBe(evidence);
  }
});
