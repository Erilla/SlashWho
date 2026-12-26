import { dossierResearchStatusSchema } from "@slashwho/contracts";

import { getContainer } from "../../../../../server/container";
import {
  apiError,
  askedByPage,
  jsonNoStore,
  publicReadAuthorizationResponse,
  recordDiscoveryRun,
  withHttpRequest
} from "../../../../../server/http";

export async function GET(
  request: Request,
  context: RouteContext<"/api/dossiers/jobs/[jobId]">
): Promise<Response> {
  return withHttpRequest("dossier_research_status", async (scope) => {
    const { jobId } = await context.params;
    if (
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
        jobId
      )
    ) {
      return apiError("character_not_found");
    }
    const { searches } = await getContainer();
    const denied = publicReadAuthorizationResponse(
      await searches.authorizePublicRead(request.headers, scope)
    );
    if (denied) return denied;
    const run = await searches.getRun(jobId, scope, {
      seenByPage: askedByPage(request.headers)
    });
    if (!run) return apiError("character_not_found");
    // Built first: the schema proves the status is one of the closed set.
    const response = jsonNoStore(dossierResearchStatusSchema, {
      status: run.status,
      error: run.error
    });
    recordDiscoveryRun(scope, run.jobId);
    scope.label("jobStatus", run.status);
    return response;
  });
}
