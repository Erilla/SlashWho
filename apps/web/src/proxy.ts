import { NextRequest, NextResponse } from "next/server";
import { loadWebConfig } from "./server/config";
import { getContainer } from "./server/container";
import { withHttpRequest } from "./server/http";
import { authorizes } from "./server/operator-auth";

/** Anything under the pages that need an administrator, however it ends. */
const adminPage = /^\/(?:operations\/collection-monitor|admin\/settings)/i;

/** The host the visitor used, when it is a `www.` one. */
function wwwHost(request: NextRequest): string | null {
  const host = request.headers.get("host")?.toLowerCase();
  return host?.startsWith("www.") ? host : null;
}

/**
 * Where a page visit on `www.` plus the configured host belongs (#1013), or
 * null for every other host. Account actions accept the configured origin
 * only, so a page left open on `www` cannot sign anyone in.
 *
 * The target's origin comes from configuration alone. The request supplies the
 * path and query, set on a parsed URL so that neither can change the host.
 */
function configuredAddress(request: NextRequest): URL | null {
  const host = wwwHost(request);
  if (!host) return null;
  let target: URL;
  try {
    target = new URL(loadWebConfig().operatorAuth.origin);
  } catch {
    // Without a usable origin there is nowhere to send the visit: serve it.
    return null;
  }
  if (host !== `www.${target.host}`) return null;
  // Next makes a redirect to the address it listens on relative, which would
  // lead straight back here. Both sides are read as Next reads them.
  if (new NextRequest(target).nextUrl.host === request.nextUrl.host)
    return null;
  target.pathname = request.nextUrl.pathname;
  target.search = request.nextUrl.search;
  return target;
}

export async function proxy(request: NextRequest): Promise<Response> {
  // Session mutations are handled exclusively by their guarded API routes.
  if (request.method !== "GET" && request.method !== "HEAD")
    return NextResponse.next();

  const address = configuredAddress(request);
  if (address)
    // Permanent for search engines, but not stored by browsers, so that it can
    // be undone.
    return NextResponse.redirect(address, {
      status: 308,
      headers: { "cache-control": "no-store" }
    });
  // Only the www matcher brings other pages here. On any other host an admin
  // matcher matched, so the guard always runs.
  if (wwwHost(request) && !adminPage.test(request.nextUrl.pathname))
    return NextResponse.next();

  return withHttpRequest("admin_page_session", async (scope) => {
    const { accountAuth } = await getContainer();
    const authentication = await accountAuth.authenticate(request, scope);
    const response = authorizes(authentication.principal, "admin")
      ? NextResponse.next()
      : NextResponse.redirect(
          new URL("/operations/login", loadWebConfig().operatorAuth.origin)
        );
    response.headers.set("cache-control", "no-store");
    if (authentication.cookie)
      response.headers.set("set-cookie", authentication.cookie.header);
    return response;
  });
}

export const config = {
  matcher: [
    "/operations/collection-monitor",
    "/admin/settings/:path*",
    // Page visits on a `www.` host. The API, the health checks and files (Next
    // assets, `public/brand` and root files such as the icon) keep answering
    // there. Next reads this at build time, so it cannot name the host.
    {
      source:
        "/((?!api(?:/|$)|_next(?:/|$)|brand/|health$|ready$|[^/]+\\.[a-z0-9]+$).*)",
      has: [{ type: "host", value: "www\\..+" }]
    }
  ]
};
