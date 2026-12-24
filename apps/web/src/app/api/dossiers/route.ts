import {
  createDossierRequestSchema,
  dossierStartResponseSchema
} from "@slashwho/contracts";

import { getContainer } from "../../../server/container";
import {
  apiError,
  jsonNoStore,
  recordDiscoveryRun,
  startResultOf,
  startResultResponse,
  withHttpRequest
} from "../../../server/http";

export async function POST(request: Request): Promise<Response> {
  return withHttpRequest("dossier_start", async (scope, correlationId) => {
    // Until the start answers: a throw leaves it at this.
    scope.label("startResult", "failed");
    const body = createDossierRequestSchema.safeParse(
      await request.json().catch(() => null)
    );
    if (!body.success) {
      scope.label("startResult", "refused");
      return apiError("invalid_character_url");
    }
    const { dossiers } = await getContainer();
    const result = await dossiers.start(
      {
        characterUrl: body.data.characterUrl,
        headers: request.headers,
        correlationId,
        startedFrom: body.data.startedFrom
      },
      scope
    );
    scope.label("startResult", startResultOf(result));
    if (result.kind === "job") recordDiscoveryRun(scope, result.jobId);
    if ("joinedExistingRun" in result && result.joinedExistingRun) {
      scope.mark("runJoined");
    }
    if (result.kind === "character" || result.kind === "group_ready") {
      return jsonNoStore(dossierStartResponseSchema, { kind: "ready" });
    }
    return startResultResponse(result);
  });
}
