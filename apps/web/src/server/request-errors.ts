import { errorFields, type StructuredLogger } from "@slashwho/application";

/**
 * The parts of Next's `onRequestError` arguments this service reads. The
 * request (its path, method and headers) is deliberately not among them:
 * a path names a character, and headers carry cookies and client addresses.
 */
export type RequestErrorContext = Readonly<{
  routerKind: string;
  routePath: string;
  routeType: string;
}>;

const routerKinds: Readonly<Record<string, "app" | "pages">> = {
  "App Router": "app",
  "Pages Router": "pages"
};

const routeTypes = new Set([
  "render",
  "route",
  "action",
  "proxy",
  "middleware"
] as const);

/**
 * A route template such as `/dossiers/[region]/[realm]/[name]`. Next passes
 * the route's own file path here, never the requested URL, but the shape is
 * checked anyway: no query string, fragment, percent-escape, space or
 * separator other than `/` gets through, and nor does anything long.
 */
const routeTemplate = /^\/[A-Za-z0-9_\-[\].()@/]{0,159}$/;

/**
 * Next's digest is a numeric hash of the error, or a control-flow marker
 * such as `NEXT_HTTP_ERROR_FALLBACK;404`. A marker can carry a URL after its
 * first `;` (a redirect's target), so only the part before it is kept, and
 * only when it is a bare identifier.
 */
const digestShape = /^[A-Za-z0-9_]{1,64}$/;

function digestOf(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("digest" in error))
    return undefined;
  const { digest } = error;
  if (typeof digest !== "string") return undefined;
  const head = digest.split(";", 1)[0] ?? "";
  return digestShape.test(head) ? head : undefined;
}

/**
 * One `web_request_error` record for an error Next caught while rendering a
 * page, running a route handler or a server action, or in the proxy (#860).
 * Named fields only: the error's message is left out because it can echo
 * client input (a bogus server-action id, a path), and so is everything
 * about the request.
 *
 * Route handlers wrapped in `withHttpRequest` catch their own errors and log
 * them on their `http_request` record, so Next does not see those.
 */
export function logRequestError(
  logger: Pick<StructuredLogger, "error">,
  error: unknown,
  context: RequestErrorContext
): void {
  const digest = digestOf(error);
  logger.error({
    event: "web_request_error",
    errorName: errorFields(error).errorName,
    ...(digest === undefined ? {} : { digest }),
    routerKind: routerKinds[context.routerKind] ?? "unknown",
    routeType: routeTypes.has(context.routeType as never)
      ? context.routeType
      : "unknown",
    routePath: routeTemplate.test(context.routePath)
      ? context.routePath
      : "unknown"
  });
}
