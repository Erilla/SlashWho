import { describe, expect, it, vi } from "vitest";

import { onRequestError } from "../instrumentation";
import { createWebLogger } from "./logger";
import { logRequestError } from "./request-errors";

const dossierRender = {
  routerKind: "App Router",
  routePath: "/dossiers/[region]/[realm]/[name]",
  routeType: "render"
} as const;

function failure(message: string, digest?: unknown): Error {
  const error = new TypeError(message);
  if (digest !== undefined) Object.assign(error, { digest });
  return error;
}

describe("logRequestError (#860)", () => {
  it("writes one web_request_error record of named fields only", () => {
    // Break caught: a server-action error reached Railway as three plain
    // stderr lines with no event, endpoint or route.
    const logger = { error: vi.fn() };

    logRequestError(logger, failure("boom", "2475861027"), dossierRender);

    expect(logger.error).toHaveBeenCalledExactlyOnceWith({
      event: "web_request_error",
      errorName: "TypeError",
      digest: "2475861027",
      routerKind: "app",
      routeType: "render",
      routePath: "/dossiers/[region]/[realm]/[name]"
    });
  });

  it("never carries the message, even one that echoes client input", () => {
    // Break caught: Next's own message for a stale server action quotes the
    // id the client sent; any message can quote a path or a name.
    const logger = { error: vi.fn() };

    logRequestError(
      logger,
      failure('Server action "eu/silvermoon/ryii?x=1" not found'),
      { routerKind: "App Router", routePath: "/", routeType: "action" }
    );

    const serialized = JSON.stringify(logger.error.mock.calls);
    expect(serialized).not.toContain("ryii");
    expect(serialized).not.toContain("silvermoon");
    expect(serialized).not.toContain("x=1");
    expect(logger.error.mock.calls[0]![0]).not.toHaveProperty("digest");
  });

  it.each([
    ["/dossiers/eu/silvermoon/ryii?tab=raids", "a query string"],
    ["/dossiers/eu/silvermoon/r%C3%BFii", "a percent-escape"],
    ["dossiers/[region]", "no leading slash"],
    ["/x y", "a space"],
    [`/${"a".repeat(200)}`, "an oversized value"]
  ])("logs %s as an unknown route (%s)", (routePath) => {
    const logger = { error: vi.fn() };

    logRequestError(logger, failure("x"), { ...dossierRender, routePath });

    expect(logger.error.mock.calls[0]![0]).toMatchObject({
      routePath: "unknown"
    });
  });

  it("keeps only the identifier head of a control-flow digest", () => {
    // A redirect's digest carries its target after the first `;`.
    const logger = { error: vi.fn() };

    logRequestError(
      logger,
      failure("x", "NEXT_REDIRECT;replace;/dossiers/eu/silvermoon/ryii;308;"),
      dossierRender
    );

    expect(logger.error.mock.calls[0]![0]).toMatchObject({
      digest: "NEXT_REDIRECT"
    });
    expect(JSON.stringify(logger.error.mock.calls)).not.toContain("ryii");
  });

  it.each([42, "has space", "", "a".repeat(65)])(
    "drops a digest of the wrong shape (%s)",
    (digest) => {
      const logger = { error: vi.fn() };

      logRequestError(logger, failure("x", digest), dossierRender);

      expect(logger.error.mock.calls[0]![0]).not.toHaveProperty("digest");
    }
  );

  it("maps router kinds and route types to closed literals", () => {
    const logger = { error: vi.fn() };

    logRequestError(logger, "thrown string", {
      routerKind: "Pages Router",
      routePath: "/proxy",
      routeType: "proxy"
    });
    logRequestError(logger, null, {
      routerKind: "Something Else",
      routePath: "/",
      routeType: "<script>"
    });

    expect(logger.error.mock.calls.map(([record]) => record)).toEqual([
      expect.objectContaining({
        errorName: "string",
        routerKind: "pages",
        routeType: "proxy"
      }),
      expect.objectContaining({
        routerKind: "unknown",
        routeType: "unknown"
      })
    ]);
  });

  it("keeps every field through the web logger's allowlist", () => {
    // Break caught: a field missing from the allowlist is dropped before
    // serialization, leaving a record that names no route.
    const lines: string[] = [];
    const logger = createWebLogger({
      write: (line: string) => lines.push(line)
    });

    logRequestError(logger, failure("x", "123"), dossierRender);

    const record = JSON.parse(lines[0]!) as Record<string, unknown>;
    expect(record).toMatchObject({
      event: "web_request_error",
      errorName: "TypeError",
      digest: "123",
      routerKind: "app",
      routeType: "render",
      routePath: "/dossiers/[region]/[realm]/[name]"
    });
    expect(record).not.toHaveProperty("droppedFields");
  });
});

describe("instrumentation onRequestError (#860)", () => {
  it("writes the record through the web logger without reading the request", async () => {
    const { webLogger } = await import("./logger");
    const error = vi.spyOn(webLogger, "error").mockImplementation(() => {});
    vi.stubEnv("NEXT_RUNTIME", "nodejs");
    const request = new Proxy(
      {},
      {
        get() {
          throw new Error("the request must not be read");
        }
      }
    ) as Parameters<typeof onRequestError>[1];
    try {
      await onRequestError(failure("x"), request, {
        ...dossierRender,
        revalidateReason: undefined
      });

      expect(error).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          event: "web_request_error",
          routePath: "/dossiers/[region]/[realm]/[name]"
        })
      );
    } finally {
      error.mockRestore();
      vi.unstubAllEnvs();
    }
  });
});
