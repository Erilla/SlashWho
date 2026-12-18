import {
  PAGE_VIEW_MAX_BODY_BYTES,
  parsePageView
} from "../../../lib/page-view";
import { withHttpRequest } from "../../../server/http";

function rejected(): Response {
  return new Response(null, {
    status: 400,
    headers: { "cache-control": "no-store" }
  });
}

/**
 * One hard page load's navigation timing (#860), recorded as this request's
 * `http_request` record: endpoint `page_view`, the closed `pageType` literal
 * and three whole-millisecond timings. Nothing else from the body is kept,
 * and a body that is not exactly that shape is refused with a closed
 * `reason`.
 */
export async function POST(request: Request): Promise<Response> {
  return withHttpRequest("page_view", async (scope) => {
    const declared = Number(request.headers.get("content-length") ?? 0);
    if (declared > PAGE_VIEW_MAX_BODY_BYTES) {
      scope.label("reason", "too_large");
      return rejected();
    }
    const body = await request.text();
    if (Buffer.byteLength(body, "utf8") > PAGE_VIEW_MAX_BODY_BYTES) {
      scope.label("reason", "too_large");
      return rejected();
    }
    let value: unknown;
    try {
      value = JSON.parse(body);
    } catch {
      scope.label("reason", "invalid_json");
      return rejected();
    }
    const view = parsePageView(value);
    if (view === null) {
      scope.label("reason", "invalid_payload");
      return rejected();
    }
    scope.label("pageType", view.page);
    scope.observe("navTtfbMs", view.ttfbMs);
    scope.observe("navDomContentLoadedMs", view.domContentLoadedMs);
    scope.observe("navLoadMs", view.loadMs);
    return new Response(null, {
      status: 204,
      headers: { "cache-control": "no-store" }
    });
  });
}
