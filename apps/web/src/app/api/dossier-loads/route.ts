import type { StructuredLogger } from "@slashwho/application";

import { getContainer } from "../../../server/container";
import {
  DOSSIER_LOAD_MAX_BODY_BYTES,
  parseDossierLoad,
  readBoundedText
} from "../../../server/dossier-load";
import {
  askedByPage,
  publicReadAuthorizationResponse,
  withHttpRequest
} from "../../../server/http";
import { createLogLineBudget } from "../../../server/log-line-budget";
import { webLogger } from "../../../server/logger";

/** Reports logged a minute, across all visitors. */
const REPORT_LINES_PER_MINUTE = 60;

const lines = createLogLineBudget();

type RefusalReason =
  | "not_same_origin"
  | "invalid_content_type"
  | "too_large"
  | "invalid_json"
  | "invalid_payload";

/**
 * This endpoint's own `http_request` lines, bounded because anyone can call
 * it: accepted reports as many as are logged, and each kind of refusal once a
 * minute. The kinds are statuses and closed names, so there are few of them.
 */
const boundedLogger: Pick<StructuredLogger, "info" | "warn"> = {
  info(line) {
    const accepted = line.status === 204;
    const taken = lines.take(
      JSON.stringify([line.status, line.code, line.reason]),
      accepted ? REPORT_LINES_PER_MINUTE : 1
    );
    if (taken) webLogger.info({ ...line, suppressed: taken.suppressed });
  },
  warn(line) {
    const taken = lines.take("failed", 1);
    if (taken) webLogger.warn({ ...line, suppressed: taken.suppressed });
  }
};

function empty(status: number): Response {
  return new Response(null, {
    status,
    headers: { "cache-control": "no-store" }
  });
}

/**
 * How one dossier page view loaded, as its browser measured it (#795), logged
 * as one `client_dossier_load` event of known fields and stored nowhere.
 *
 * Only a page of this site may report. The body must be declared as JSON,
 * which another site cannot send without a preflight this route never answers.
 */
export async function POST(request: Request): Promise<Response> {
  return withHttpRequest(
    "dossier_load",
    async (scope) => {
      const refuse = (reason: RefusalReason, status = 400) => {
        scope.label("reason", reason);
        return empty(status);
      };
      if (!askedByPage(request.headers)) return refuse("not_same_origin", 403);
      const [contentType] = (request.headers.get("content-type") ?? "").split(
        ";"
      );
      if (contentType!.trim().toLowerCase() !== "application/json")
        return refuse("invalid_content_type");

      const { searches } = await getContainer();
      const denied = publicReadAuthorizationResponse(
        await searches.authorizeClientReport(request.headers, scope)
      );
      if (denied) return denied;

      const body = await readBoundedText(request, DOSSIER_LOAD_MAX_BODY_BYTES);
      if (body === null) return refuse("too_large");
      let value: unknown;
      try {
        value = JSON.parse(body);
      } catch {
        return refuse("invalid_json");
      }
      const load = parseDossierLoad(value);
      if (load === null) return refuse("invalid_payload");

      const taken = lines.take("report", REPORT_LINES_PER_MINUTE);
      if (taken)
        webLogger.info({
          event: "client_dossier_load",
          ...load,
          suppressed: taken.suppressed
        });
      return empty(204);
    },
    boundedLogger
  );
}
