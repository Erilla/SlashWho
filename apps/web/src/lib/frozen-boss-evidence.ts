import {
  dossierBossEvidenceSchema,
  dossierFirstKillSchema
} from "@slashwho/contracts";

/**
 * One boss's evidence as a frozen dossier's own files hold it (#837). Such a
 * dossier is sent with only the kills its closed cards can lead with, so the
 * file carries all of them, in the order its evidence is listed.
 */
export const frozenBossEvidenceSchema = dossierBossEvidenceSchema.extend({
  firstKills: dossierFirstKillSchema.array()
});

export type FrozenBossEvidence = ReturnType<
  typeof frozenBossEvidenceSchema.parse
>;
