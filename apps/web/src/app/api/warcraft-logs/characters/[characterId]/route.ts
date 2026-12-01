import { warcraftLogsCharacterResolutionSchema } from "@slashwho/contracts";

import { loadWebConfig } from "../../../../../server/config";
import { getContainer } from "../../../../../server/container";
import { resolveCredentialOverrides } from "../../../../../server/credential-headers";
import { WARCRAFT_LOGS_LOOKUP_DEADLINE_MS } from "../../../../../server/warcraft-logs-characters";
import {
  apiError,
  publicReadAuthorizationResponse,
  withHttpRequest
} from "../../../../../server/http";

type CharacterIdParams = { characterId: string };

function parseCharacterId(value: string): number | undefined {
  if (!/^[1-9][0-9]*$/.test(value)) return undefined;
  const id = Number(value);
  return Number.isSafeInteger(id) ? id : undefined;
}

/**
 * Resolves a pasted Warcraft Logs character-ID URL to the character's current
 * name, realm and region. It spends one Warcraft Logs request, so it is
 * throttled as a public read before anything is asked upstream.
 */
export async function GET(
  request: Request,
  context: { params: Promise<CharacterIdParams> }
): Promise<Response> {
  return withHttpRequest("warcraft_logs_character", async (scope) => {
    const characterId = parseCharacterId((await context.params).characterId);
    if (characterId === undefined) return apiError("invalid_character_url");
    const { characterIds, searches, accountAuth, accountCredentials } =
      await getContainer();
    const denied = publicReadAuthorizationResponse(
      await searches.authorizePublicRead(request.headers, scope)
    );
    if (denied) return denied;
    const { principal } = accountAuth
      ? await accountAuth.authenticate(request, scope)
      : { principal: null };
    const { wclCredentials } = await resolveCredentialOverrides(
      request,
      principal,
      accountCredentials,
      loadWebConfig(),
      scope
    );
    // The lookup's own deadline (#894), beside the visitor's: a stalled
    // Warcraft Logs request must not hold this request open without bound.
    const deadline = AbortSignal.timeout(WARCRAFT_LOGS_LOOKUP_DEADLINE_MS);
    let result;
    try {
      result = await scope.time("warcraftLogs", () =>
        characterIds.resolve(
          characterId,
          wclCredentials ?? undefined,
          AbortSignal.any([request.signal, deadline])
        )
      );
    } catch (error) {
      // The visitor leaving is theirs, not Warcraft Logs' failure.
      if (request.signal.aborted || !deadline.aborted) throw error;
      scope.increment("warcraftLogsTimeoutCalls");
      scope.label("wclLookupOutcome", "timeout");
      return apiError("upstream_unavailable");
    }
    scope.label("wclLookupOutcome", result.outcome);
    if (result.kind === "not_found") return apiError("character_not_found");
    if (result.kind === "unavailable") return apiError("upstream_unavailable");
    return Response.json(
      warcraftLogsCharacterResolutionSchema.parse(result.character),
      { headers: { "cache-control": "no-store" } }
    );
  });
}
