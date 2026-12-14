import { applicantDossierSchema } from "@slashwho/contracts";

import { parseDossierReadTrigger } from "../../../../../../lib/dossier-read-trigger";
import { compactDossierWipes } from "../../../../../../lib/dossier-wipes";
import { loadWebConfig } from "../../../../../../server/config";
import { resolveCredentialOverrides } from "../../../../../../server/credential-headers";
import { getContainer } from "../../../../../../server/container";
import {
  apiError,
  jsonNoStore,
  publicReadAuthorizationResponse,
  resolveCharacterRoute,
  withTimedHttpRequest
} from "../../../../../../server/http";

export async function GET(
  request: Request,
  context: RouteContext<"/api/dossiers/[region]/[realm]/[name]">
): Promise<Response> {
  return withTimedHttpRequest("dossier", async (scope) => {
    const initialScope =
      new URL(request.url).searchParams.get("scope") === "initial";
    // Which read this is, as the server decides it, so an initial read is
    // never mixed into the full reads' latency (#863). The client's own word
    // for what triggered it is kept only when it names a known trigger.
    scope.label("readKind", initialScope ? "initial" : "full");
    const trigger = parseDossierReadTrigger(request.headers);
    if (trigger !== undefined) scope.label("readTrigger", trigger);
    // A non-canonical spelling redirects rather than being refused.
    const parsed = await resolveCharacterRoute(context, {
      requireCanonical: false
    });
    if ("refusal" in parsed) return parsed.refusal;
    if (!parsed.canonical) {
      return new Response(null, {
        status: 308,
        headers: {
          "cache-control": "no-store",
          location: `/api/dossiers/${parsed.key.region}/${parsed.key.realm}/${parsed.key.name}${initialScope ? "?scope=initial" : ""}`
        }
      });
    }
    const { dossiers, searches, accountAuth, accountCredentials } =
      await getContainer();
    const denied = publicReadAuthorizationResponse(
      await searches.authorizePublicRead(request.headers, scope)
    );
    if (denied) return denied;
    const { principal } = accountAuth
      ? await accountAuth.authenticate(request, scope)
      : { principal: null };
    const overrides = await resolveCredentialOverrides(
      request,
      principal,
      accountCredentials,
      loadWebConfig(),
      scope
    );
    const result = initialScope
      ? await dossiers.readInitial(parsed.key, request.signal, overrides, scope)
      : await dossiers.read(parsed.key, request.signal, overrides, scope);
    if (result.kind === "not_ready") return apiError("discovery_not_ready");
    // Compaction, validation and serialisation are CPU work on a finished
    // dossier, timed as `respond` (#687); `withHttpRequest` adds its count.
    const { dossier } = result;
    return scope.time("respond", () =>
      Promise.resolve().then(() =>
        jsonNoStore(applicantDossierSchema, compactDossierWipes(dossier))
      )
    );
  });
}
