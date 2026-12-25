import { getContainer } from "../../../../server/container";
import { apiError, withHttpRequest } from "../../../../server/http";

export async function POST(request: Request): Promise<Response> {
  return withHttpRequest("operator_session_login", async (scope) => {
    const { accountAuth } = await getContainer();
    const result = await accountAuth.signIn(request, scope);
    if (result.refusal)
      return Response.json(
        { error: result.refusal },
        { status: 403, headers: { "cache-control": "no-store" } }
      );
    if (!result.principal) return apiError("unauthorized");
    return new Response(null, {
      status: 204,
      headers: {
        "cache-control": "no-store",
        "x-password-change-required":
          result.principal.kind === "account" &&
          result.principal.passwordChangeRequired
            ? "1"
            : "0",
        ...(result.cookie ? { "set-cookie": result.cookie.header } : {})
      }
    });
  });
}
