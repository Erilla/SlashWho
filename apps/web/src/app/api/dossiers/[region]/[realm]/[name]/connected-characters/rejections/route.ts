import {
  createDossierRequestSchema,
  dossierStartResponseSchema
} from "@slashwho/contracts";

import { getContainer } from "../../../../../../../../server/container";
import {
  apiError,
  jsonNoStore,
  publicReadAuthorizationResponse,
  resolveCharacterRoute,
  withHttpRequest
} from "../../../../../../../../server/http";

type CharacterContext =
  RouteContext<"/api/dossiers/[region]/[realm]/[name]/connected-characters/rejections">;

const changed = () =>
  jsonNoStore(dossierStartResponseSchema, { kind: "ready" });

/**
 * "Not the same person" (#903): POST cuts the character from this dossier's
 * group, DELETE undoes this page's rejection of it. Both are charged to the
 * connection mutation allowance, once per request (#774). A character that is
 * not on the page, is suppressed or was never rejected answers
 * `connection_not_found` alike.
 */
async function handle(
  request: Request,
  context: CharacterContext,
  action: "reject" | "undo"
): Promise<Response> {
  return withHttpRequest(
    action === "reject"
      ? "dossier_connection_rejection"
      : "dossier_connection_rejection_undo",
    async (scope) => {
      const root = await resolveCharacterRoute(context, {
        requireCanonical: true
      });
      if ("refusal" in root) return root.refusal;
      const body = createDossierRequestSchema.safeParse(
        await request.json().catch(() => null)
      );
      if (!body.success) return apiError("invalid_character_url");
      const { dossiers, searches } = await getContainer();
      const refusal = publicReadAuthorizationResponse(
        await searches.authorizeConnectionMutation(request.headers, scope)
      );
      if (refusal) return refusal;
      const input = { characterUrl: body.data.characterUrl };
      const result =
        action === "reject"
          ? await dossiers.rejectConnectedCharacter(root.key, input, scope)
          : await dossiers.undoConnectedCharacterRejection(
              root.key,
              input,
              scope
            );
      if (result.kind === "rejected" || result.kind === "undone")
        return changed();
      if (result.kind === "invalid") return apiError(result.code);
      if (result.kind === "unavailable")
        return apiError("connection_rejection_unavailable");
      return apiError("connection_not_found");
    }
  );
}

export function POST(
  request: Request,
  context: CharacterContext
): Promise<Response> {
  return handle(request, context, "reject");
}

export function DELETE(
  request: Request,
  context: CharacterContext
): Promise<Response> {
  return handle(request, context, "undo");
}
