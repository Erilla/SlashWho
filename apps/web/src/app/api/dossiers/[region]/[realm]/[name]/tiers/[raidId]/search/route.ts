import { dossierTierSearchResponse } from "@slashwho/application";
import {
  dossierTierSearchResponseSchema,
  type DossierTierSearchResponse
} from "@slashwho/contracts";

import { getContainer } from "../../../../../../../../../server/container";
import { loadWebConfig } from "../../../../../../../../../server/config";
import { resolveCredentialOverrides } from "../../../../../../../../../server/credential-headers";
import {
  apiError,
  jsonNoStore,
  publicReadAuthorizationResponse,
  resolveCharacterRoute,
  withHttpRequest
} from "../../../../../../../../../server/http";

function respond(body: DossierTierSearchResponse, status = 200): Response {
  return jsonNoStore(dossierTierSearchResponseSchema, body, { status });
}

/**
 * Queues one explicit search of a tier (#435) for every included character of
 * the dossier (#449). Open to any visitor, like refresh, and limited twice:
 * per caller, and per tier and character where each search is reserved. A
 * press spends the caller's allowance only when it creates a run (#852).
 * It never searches more than the one tier it names.
 */
export async function POST(
  request: Request,
  context: RouteContext<"/api/dossiers/[region]/[realm]/[name]/tiers/[raidId]/search">
): Promise<Response> {
  return withHttpRequest("dossier_tier_search", async (scope) => {
    const character = await resolveCharacterRoute(context, {
      requireCanonical: true
    });
    if ("refusal" in character) return character.refusal;
    let raidId: string;
    try {
      raidId = decodeURIComponent((await context.params).raidId);
    } catch {
      return apiError("tier_not_found");
    }
    if (!/^[A-Za-z0-9-]{1,64}$/.test(raidId)) {
      return apiError("tier_not_found");
    }
    const { dossiers, searches, accountAuth, accountCredentials } =
      await getContainer();
    const admission = await searches.authorizeTierSearch(
      request.headers,
      scope
    );
    if (!admission.allowed) return publicReadAuthorizationResponse(admission)!;
    const { principal } = accountAuth
      ? await accountAuth.authenticate(request, scope)
      : { principal: null };
    // Every caller's keys, as the dossier read resolves them: a signed-in
    // account's saved key, otherwise the visitor's browser-held one (#855),
    // which the service stores on the run only encrypted.
    const overrides = await resolveCredentialOverrides(
      request,
      principal,
      accountCredentials,
      loadWebConfig(),
      scope
    );
    const result = await dossiers.searchTier(
      character.key,
      raidId,
      scope,
      overrides,
      admission.charge
    );
    if (result.kind === "unknown_tier") return apiError("tier_not_found");
    // Another press took the last slot between the check and this one's run.
    if (result.kind === "rate_limited") {
      return apiError("rate_limited", {
        limiter: "tier_search",
        retryAfterSeconds: result.retryAfterSeconds
      });
    }
    // Accepted when any character's search was queued now. A press that
    // queued none is refused only when nothing is in flight or searched to
    // show for it: every character busy, or with nothing to add to. One whose
    // only attempts failed says so, with each character's outcome.
    const { reserved, body } = dossierTierSearchResponse(result.characters);
    // These refusals carry a state, not a public error code, so the record
    // names it (#859).
    if (
      body.state === "busy" ||
      body.state === "no_evidence" ||
      body.state === "failed"
    ) {
      scope.label("tierSearchState", body.state);
    }
    return respond(
      body,
      reserved
        ? 202
        : body.state === "failed"
          ? 503
          : body.state === "busy" || body.state === "no_evidence"
            ? 409
            : 200
    );
  });
}
