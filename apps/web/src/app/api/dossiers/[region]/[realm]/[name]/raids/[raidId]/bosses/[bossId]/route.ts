import {
  dossierBossEvidenceSchema,
  dossierPublishedVersionSchema
} from "@slashwho/contracts";

import { getContainer } from "../../../../../../../../../../../server/container";
import {
  apiError,
  jsonNoStore,
  publicReadAuthorizationResponse,
  resolveCharacterRoute,
  withHttpRequest
} from "../../../../../../../../../../../server/http";

const IDENTIFIER = /^[A-Za-z0-9-]{1,64}$/;

/**
 * One boss's reports, rosters and wiped nights, read when a visitor opens its
 * evidence panel (#827). It answers only for the version of the dossier that
 * is current, from stored evidence alone, so it takes no credentials.
 */
export async function GET(
  request: Request,
  context: RouteContext<"/api/dossiers/[region]/[realm]/[name]/raids/[raidId]/bosses/[bossId]">
): Promise<Response> {
  return withHttpRequest("dossier_boss_evidence", async (scope) => {
    const character = await resolveCharacterRoute(context, {
      requireCanonical: true
    });
    if ("refusal" in character) return character.refusal;
    let boss: { raidId: string; bossId: string };
    try {
      const params = await context.params;
      boss = {
        raidId: decodeURIComponent(params.raidId),
        bossId: decodeURIComponent(params.bossId)
      };
    } catch {
      return apiError("boss_evidence_not_found");
    }
    if (!IDENTIFIER.test(boss.raidId) || !IDENTIFIER.test(boss.bossId))
      return apiError("boss_evidence_not_found");
    const { dossiers, searches } = await getContainer();
    const denied = publicReadAuthorizationResponse(
      await searches.authorizePublicRead(request.headers, scope)
    );
    if (denied) return denied;
    // A missing or malformed version names no dossier shown now, so the page
    // is told what an old one is told: read the dossier again.
    const version = dossierPublishedVersionSchema.safeParse(
      new URL(request.url).searchParams.get("version")
    );
    if (!version.success) return apiError("dossier_version_stale");
    const result = await dossiers.readBossEvidence(
      character.key,
      boss,
      version.data,
      scope
    );
    switch (result.kind) {
      case "ready":
        return jsonNoStore(dossierBossEvidenceSchema, result.evidence);
      case "stale":
        return apiError("dossier_version_stale");
      case "not_found":
        return apiError("boss_evidence_not_found");
      case "not_ready":
        return apiError("discovery_not_ready");
    }
  });
}
