import {
  collectionMonitorCompletedLimitMax,
  collectionMonitorCompletedPageSize,
  collectionMonitorFailedLimitMax,
  collectionMonitorFailedPageSize
} from "@slashwho/contracts";

import { getContainer } from "../../../../server/container";
import { apiError, withHttpRequest } from "../../../../server/http";
import { authorizes } from "../../../../server/operator-auth";

function unauthorized(): Response {
  const response = apiError("unauthorized");
  response.headers.set("www-authenticate", "Bearer");
  return response;
}

/** A requested run limit, held to between one page and what a read may return. */
function runLimit(
  value: string | null,
  bounds: Readonly<{ pageSize: number; max: number }>
): number {
  const requested = Number(value);
  if (!Number.isSafeInteger(requested)) return bounds.pageSize;
  return Math.min(bounds.max, Math.max(bounds.pageSize, requested));
}

export async function GET(request: Request): Promise<Response> {
  return withHttpRequest("collection_monitor", async (scope) => {
    const { collectionMonitor, accountAuth } = await getContainer();
    const authentication = await accountAuth.authenticate(request, scope);
    if (
      authentication.principal?.kind === "account" &&
      !authorizes(authentication.principal, "admin")
    ) {
      return Response.json(
        { error: "forbidden" },
        {
          status: 403,
          headers: {
            "cache-control": "no-store",
            ...(authentication.cookie
              ? { "set-cookie": authentication.cookie.header }
              : {})
          }
        }
      );
    }
    if (!authentication.principal) {
      const response = unauthorized();
      if (authentication.cookie)
        response.headers.set("set-cookie", authentication.cookie.header);
      return response;
    }
    const { searchParams } = new URL(request.url);
    // The service validates what it returns, so it is not parsed again here.
    const monitor = await collectionMonitor.list(
      {
        completedLimit: runLimit(searchParams.get("completedLimit"), {
          pageSize: collectionMonitorCompletedPageSize,
          max: collectionMonitorCompletedLimitMax
        }),
        failedLimit: runLimit(searchParams.get("failedLimit"), {
          pageSize: collectionMonitorFailedPageSize,
          max: collectionMonitorFailedLimitMax
        })
      },
      scope
    );
    return Response.json(monitor, {
      headers: {
        "cache-control": "no-store",
        ...(authentication.cookie
          ? { "set-cookie": authentication.cookie.header }
          : {})
      }
    });
  });
}
