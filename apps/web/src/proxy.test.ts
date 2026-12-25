import { unstable_doesMiddlewareMatch } from "next/experimental/testing/server";
import { NextRequest } from "next/server";
import { readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  automationKey,
  accountAuthFixture,
  operatorOrigin
} from "./server/operator-auth-test-fixture";

let fixture: Awaited<ReturnType<typeof accountAuthFixture>>;
vi.mock("./server/container", () => ({
  getContainer: async () => ({ accountAuth: fixture.auth })
}));
const configuredOrigin = vi.hoisted(() => vi.fn<() => string>());
vi.mock("./server/config", () => ({
  loadWebConfig: () => ({ operatorAuth: { origin: configuredOrigin() } })
}));
const withHttpRequest = vi.hoisted(() => vi.fn());
vi.mock("./server/http", async (importOriginal) => {
  const original = await importOriginal<typeof import("./server/http")>();
  withHttpRequest.mockImplementation(original.withHttpRequest);
  return { ...original, withHttpRequest };
});

import { config, proxy } from "./proxy";

function navigation(headers: Record<string, string> = {}, method = "GET") {
  return new NextRequest(`${operatorOrigin}/operations/collection-monitor`, {
    method,
    headers
  });
}

beforeEach(async () => {
  configuredOrigin.mockReset().mockReturnValue(operatorOrigin);
  withHttpRequest.mockClear();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-09-21T12:00:00.000Z"));
  fixture = await accountAuthFixture();
  fixture.setAccount({ role: "admin" });
  fixture.setTime(new Date("2026-09-21T12:00:00.000Z"));
});
afterEach(() => vi.useRealTimers());

it("renews the browser cookie during page-only navigation beyond its initial idle expiry", async () => {
  const cookie = await fixture.cookie();
  vi.setSystemTime(new Date("2026-09-22T12:20:00.000Z"));
  fixture.setTime(new Date("2026-09-22T12:20:00.000Z"));
  const first = await proxy(navigation({ cookie }));
  expect(first.headers.get("x-middleware-next")).toBe("1");
  expect(first.headers.get("cache-control")).toBe("no-store");
  expect(first.headers.get("set-cookie")).toContain(cookie);
  expect(first.headers.get("set-cookie")).toContain(
    "Expires=Wed, 27 Oct 2027 12:20:00 GMT"
  );
  expect(first.headers.get("set-cookie")).toContain(
    "HttpOnly; Secure; SameSite=Strict"
  );

  // Past the 400-day deadline set at sign-in, inside the one renewed above.
  vi.setSystemTime(new Date("2027-10-27T12:10:00.000Z"));
  fixture.setTime(new Date("2027-10-27T12:10:00.000Z"));
  const second = await proxy(navigation({ cookie }));
  expect(second.headers.get("x-middleware-next")).toBe("1");
  expect(second.headers.get("set-cookie")).toContain(
    "Expires=Thu, 30 Nov 2028 12:10:00 GMT"
  );
});

it.each(["legacy.signed.cookie", "invalid"])(
  "expires stale page cookie %s before redirecting to sign-in",
  async (value) => {
    const response = await proxy(
      navigation({ cookie: `__Host-slashwho-operator=${value}` })
    );
    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toBe(
      `${operatorOrigin}/operations/login`
    );
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("set-cookie")).toContain("Max-Age=0");
    expect(response.headers.get("set-cookie")).toContain(
      "HttpOnly; Secure; SameSite=Strict"
    );
    expect(response.headers.get("x-middleware-next")).toBeNull();
  }
);

it("denies an invalid Bearer credential without falling back to or mutating a valid browser session", async () => {
  const cookie = await fixture.cookie();
  vi.mocked(fixture.repository.useSession).mockClear();
  const response = await proxy(
    navigation({ cookie, authorization: "Bearer invalid" })
  );
  expect(response.status).toBe(307);
  expect(response.headers.get("set-cookie")).toBeNull();
  expect(fixture.repository.useSession).not.toHaveBeenCalled();
});

it("denies valid Bearer navigation without touching stale cookies", async () => {
  const response = await proxy(
    navigation({
      authorization: `Bearer ${automationKey}`,
      cookie: "__Host-slashwho-operator=legacy"
    })
  );
  expect(response.status).toBe(307);
  expect(response.headers.get("set-cookie")).toBeNull();
  expect(fixture.repository.useSession).not.toHaveBeenCalled();
});

it("does not apply cookies on a non-navigation method", async () => {
  const cookie = await fixture.cookie();
  vi.mocked(fixture.repository.useSession).mockClear();
  const response = await proxy(navigation({ cookie }, "POST"));
  expect(response.headers.get("set-cookie")).toBeNull();
  expect(fixture.repository.useSession).not.toHaveBeenCalled();
});

it.each([
  ["/operations/collection-monitor", true],
  ["/operations/collection-monitor?_rsc=abc", true],
  ["/admin/settings", true],
  ["/operations/login", false],
  ["/api/operations/session", false],
  ["/api/operations/session/logout", false],
  ["/api/operations/collection-monitor", false],
  ["/", false]
])("intercepts only protected page navigation: %s", (url, expected) => {
  expect(
    unstable_doesMiddlewareMatch({ config, url: `${operatorOrigin}${url}` })
  ).toBe(expected);
});

describe("the www address", () => {
  const wwwHost = `www.${new URL(operatorOrigin).host}`;

  // Next builds the request URL from the server's own address, so only the
  // Host header says which address the visitor used.
  function visit(
    path: string,
    host = wwwHost,
    headers: Record<string, string> = {},
    method = "GET"
  ) {
    return new NextRequest(`http://0.0.0.0:3000${path}`, {
      method,
      headers: { host, ...headers }
    });
  }

  function matched(path: string, host = wwwHost) {
    return unstable_doesMiddlewareMatch({
      config,
      url: `https://${host}${path}`,
      headers: { host }
    });
  }

  it.each([
    "/",
    "/changelog",
    "/operations/login",
    "/dossiers/eu/silvermoon/somebody?tab=kills&q=a%20b%26c",
    "/dossiers/eu/silvermoon/%C3%A9lune"
  ])(
    "sends %s to the same path and query on the configured origin",
    async (path) => {
      expect(matched(path)).toBe(true);
      const response = await proxy(visit(path));
      expect(response.status).toBe(308);
      expect(response.headers.get("location")).toBe(`${operatorOrigin}${path}`);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(response.headers.get("set-cookie")).toBeNull();
    }
  );

  it("redirects a HEAD request and a differently cased host", async () => {
    const response = await proxy(
      visit("/changelog", wwwHost.toUpperCase(), {}, "HEAD")
    );
    expect(response.headers.get("location")).toBe(
      `${operatorOrigin}/changelog`
    );
  });

  it("does not redirect again at the target", async () => {
    const first = await proxy(visit("/changelog?a=1"));
    const target = new URL(first.headers.get("location")!);
    expect(matched(`${target.pathname}${target.search}`, target.host)).toBe(
      false
    );
  });

  it.each([
    "www.evil.example",
    `${wwwHost}.evil.example`,
    `www.${wwwHost}`,
    `${wwwHost}:8443`,
    "www.preview.up.railway.app"
  ])("serves the page on the host %s", async (host) => {
    const response = await proxy(
      visit("/changelog", host, { "x-forwarded-host": wwwHost })
    );
    expect(response.headers.get("location")).toBeNull();
    expect(response.headers.get("x-middleware-next")).toBe("1");
    expect(withHttpRequest).not.toHaveBeenCalled();
  });

  it.each([
    new URL(operatorOrigin).host,
    "preview.up.railway.app",
    "healthcheck.railway.app",
    "localhost:3000",
    "127.0.0.1:3000"
  ])("does not run for a page on the host %s", (host) => {
    expect(matched("/changelog", host)).toBe(false);
    expect(matched("/", host)).toBe(false);
  });

  // Only the admin matchers bring such a host here, so the guard must not
  // depend on a second pattern agreeing with them.
  it.each([
    ["/admin/settings.json", new URL(operatorOrigin).host],
    ["/changelog", new URL(operatorOrigin).host],
    ["/", "preview.up.railway.app"],
    ["/anything", "localhost:3000"]
  ])("always guards %s on the non-www host %s", async (path, host) => {
    const response = await proxy(
      visit(path, host, { "x-forwarded-host": wwwHost })
    );
    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toBe(
      `${operatorOrigin}/operations/login`
    );
  });

  it.each(["//evil.example/a", "/\\evil.example/a", "/@evil.example"])(
    "never takes the target host from the path %s",
    async (path) => {
      const request = visit("/");
      request.nextUrl.pathname = path;
      const response = await proxy(request);
      expect(new URL(response.headers.get("location")!).origin).toBe(
        operatorOrigin
      );
    }
  );

  it("does not take the target host from a forwarded header", async () => {
    const response = await proxy(
      visit("/changelog", wwwHost, { "x-forwarded-host": "evil.example" })
    );
    expect(response.headers.get("location")).toBe(
      `${operatorOrigin}/changelog`
    );
  });

  it("does not redirect a mutation", async () => {
    const response = await proxy(visit("/changelog", wwwHost, {}, "POST"));
    expect(response.headers.get("location")).toBeNull();
  });

  it.each(["/admin/settings", "/operations/collection-monitor"])(
    "redirects %s before the session lookup and its request record",
    async (path) => {
      const response = await proxy(
        visit(path, wwwHost, { cookie: "__Host-slashwho-operator=legacy" })
      );
      expect(response.status).toBe(308);
      expect(response.headers.get("location")).toBe(`${operatorOrigin}${path}`);
      expect(response.headers.get("set-cookie")).toBeNull();
      expect(withHttpRequest).not.toHaveBeenCalled();
      expect(fixture.repository.useSession).not.toHaveBeenCalled();
    }
  );

  it.each([
    "/admin/settings",
    "/admin/settings.json",
    "/admin/settings/accounts",
    "/operations/collection-monitor"
  ])("still guards %s on another www host", async (path) => {
    const response = await proxy(visit(path, "www.evil.example"));
    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toBe(
      `${operatorOrigin}/operations/login`
    );
  });

  it("redirects nothing when the configured origin is itself a www host", async () => {
    configuredOrigin.mockReturnValue(`https://${wwwHost}`);
    const response = await proxy(visit("/changelog"));
    expect(response.headers.get("location")).toBeNull();
    expect(response.headers.get("x-middleware-next")).toBe("1");
    expect(matched("/changelog", new URL(operatorOrigin).host)).toBe(false);
  });

  it.each(["http://127.0.0.1:3000", "http://localhost:3000"])(
    "does not loop when the server listens on the configured origin itself, %s",
    async (origin) => {
      // Next makes a redirect to its own address relative, which a browser
      // would follow back to www.
      configuredOrigin.mockReturnValue("http://127.0.0.1:3000");
      const response = await proxy(
        new NextRequest(`${origin}/changelog`, {
          headers: { host: "www.127.0.0.1:3000" }
        })
      );
      expect(response.headers.get("location")).toBeNull();
      expect(response.headers.get("x-middleware-next")).toBe("1");
    }
  );

  it("serves the page when no origin is configured", async () => {
    configuredOrigin.mockImplementation(() => {
      throw new Error("invalid_operator_origin");
    });
    const response = await proxy(visit("/changelog"));
    expect(response.headers.get("location")).toBeNull();
    expect(response.headers.get("x-middleware-next")).toBe("1");
  });

  it.each([
    "/api/operations/session",
    "/api/v1/dossiers/eu/silvermoon/somebody",
    "/api/dossiers?x=1",
    "/health",
    "/ready",
    "/_next/static/chunks/main.js",
    "/_next/image?url=x",
    "/icon.svg?icon.abc123.svg",
    "/favicon.ico",
    "/robots.txt",
    "/sitemap.xml",
    "/manifest.webmanifest"
  ])("leaves %s to answer on www", (path) => {
    expect(matched(path)).toBe(false);
  });

  it("leaves every file in public/ to answer on www", () => {
    const root = fileURLToPath(new URL("../public", import.meta.url));
    const files = readdirSync(root, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) =>
        `${entry.parentPath}/${entry.name}`
          .slice(root.length)
          .replaceAll("\\", "/")
      );
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) expect(matched(file), file).toBe(false);
  });
});
