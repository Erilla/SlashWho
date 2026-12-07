import { logFailure } from "@slashwho/application";

import { getContainer } from "../../server/container";
import { webLogger } from "../../server/logger";

export async function GET(): Promise<Response> {
  const ready = await getContainer()
    .then((container) => container.ready())
    .catch((error: unknown) => {
      // Still a 503, but one the logs can explain (#861). Class only: a
      // connection error's message can carry the database URL.
      logFailure(webLogger, { event: "readiness_check_failed" }, error);
      return false;
    });
  return Response.json(
    { status: ready ? "ready" : "not_ready" },
    { status: ready ? 200 : 503, headers: { "cache-control": "no-store" } }
  );
}
