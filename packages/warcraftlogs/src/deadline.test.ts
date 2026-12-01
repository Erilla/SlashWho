import { describe, expect, it, vi } from "vitest";

import { createWarcraftLogsClient } from "./client";

/**
 * Each GraphQL request's own deadline (#893). Local fakes only: a request
 * that never connects, a body that never finishes, and a hang inside the
 * auth retry.
 */

const never = () => new Promise<Response>(() => undefined);
const hungBody = () =>
  new Response(new ReadableStream({ start: () => undefined }), {
    status: 200,
    headers: { "Content-Type": "application/json" }
  });
const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), {
    status,
    headers: { "Content-Type": "application/json" }
  });
const token = () => json({ access_token: "token", expires_in: 3_600 });
const identity = () =>
  json({
    data: {
      characterData: {
        character: {
          id: 42,
          name: "Sentinel",
          server: { slug: "silvermoon", region: { slug: "eu" } }
        }
      }
    }
  });
const unauthenticated = () =>
  json({ errors: [{ message: "Unauthenticated." }] }, 401);

function clientWith(
  graphql: readonly (() => Response | Promise<Response>)[],
  options: Readonly<{ tokenResponse?: () => Promise<Response> }> = {}
) {
  let requests = 0;
  const onTimeout = vi.fn();
  const client = createWarcraftLogsClient({
    fetch: async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/oauth/token")
        return (options.tokenResponse ?? (async () => token()))();
      const next = graphql[Math.min(requests, graphql.length - 1)]!;
      requests++;
      return next();
    },
    clientId: "id",
    clientSecret: "secret",
    requestDeadlineMs: 20,
    onTimeout
  });
  return { client, onTimeout, requests: () => requests };
}

describe("Warcraft Logs request deadline (#893)", () => {
  it("ends a request that never connects as unavailable, marked timeout", async () => {
    // Break caught: with only the caller's signal, a hung request held the
    // evidence queue's single slot until the 1,800 s job expiry.
    const { client, onTimeout } = clientWith([never]);

    await expect(client.resolveCharacterById(42)).resolves.toEqual({
      kind: "limitation",
      code: "unavailable",
      failureCode: "timeout"
    });
    expect(onTimeout).toHaveBeenCalledOnce();
  });

  it("ends a request whose body never finishes, rather than reading it as schema drift", async () => {
    // Break caught: the deadline covered the fetch but not `response.json()`,
    // where a slow history page actually stalls.
    const { client, onTimeout } = clientWith([hungBody]);

    await expect(client.resolveCharacterById(42)).resolves.toEqual({
      kind: "limitation",
      code: "unavailable",
      failureCode: "timeout"
    });
    expect(onTimeout).toHaveBeenCalledOnce();
  });

  it("gives the auth retry a deadline of its own, and ends it there", async () => {
    // Break caught: one deadline shared by both attempts would charge the
    // first attempt's time to the retry; none at all would hang the retry.
    const { client, onTimeout, requests } = clientWith([
      unauthenticated,
      never
    ]);

    await expect(client.resolveCharacterById(42)).resolves.toEqual({
      kind: "limitation",
      code: "unavailable",
      failureCode: "timeout"
    });
    expect(requests()).toBe(2);
    expect(onTimeout).toHaveBeenCalledOnce();
  });

  it("never reads a timeout as the character being absent", async () => {
    // Break caught: a deadline mapped to an empty answer would say "searched,
    // nothing found", which callers store and do not retry.
    const { client } = clientWith([never]);

    const result = await client.resolveCharacter({
      region: "eu",
      realm: "silvermoon",
      name: "sentinel"
    });

    expect(result).toMatchObject({ kind: "limitation", code: "unavailable" });
    expect(result).not.toMatchObject({ code: "not_found" });
  });

  it("counts a token request its own deadline ended as a timeout", async () => {
    const { client, onTimeout, requests } = clientWith([identity], {
      tokenResponse: never
    });
    const timeout = vi.spyOn(AbortSignal, "timeout");
    // The token source's 15 s deadline, shortened for the test.
    timeout.mockImplementation((ms) => {
      timeout.mockRestore();
      return AbortSignal.timeout(Math.min(ms, 20));
    });

    await expect(client.resolveCharacterById(42)).resolves.toEqual({
      kind: "limitation",
      code: "unavailable",
      failureCode: "timeout"
    });
    expect(requests()).toBe(0);
    expect(onTimeout).toHaveBeenCalledOnce();
  });

  it("answers in time without touching the deadline", async () => {
    const { client, onTimeout } = clientWith([identity]);

    await expect(client.resolveCharacterById(42)).resolves.toMatchObject({
      kind: "identity",
      characterId: 42
    });
    expect(onTimeout).not.toHaveBeenCalled();
  });

  it("throws the caller's own abort, not a timeout, when the caller gives up first", async () => {
    const controller = new AbortController();
    const { client, onTimeout } = clientWith([
      () => {
        queueMicrotask(() => controller.abort(new Error("caller_gone")));
        return never();
      }
    ]);

    await expect(
      client.resolveCharacterById(42, controller.signal)
    ).rejects.toThrow("caller_gone");
    expect(onTimeout).not.toHaveBeenCalled();
  });

  it("refuses a deadline that is not a positive finite number", () => {
    expect(() =>
      createWarcraftLogsClient({
        fetch: vi.fn(),
        clientId: "id",
        clientSecret: "secret",
        requestDeadlineMs: -1
      })
    ).toThrow("invalid_request_deadline");
  });
});
