import { inspect } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  createClientCredentialsTokenSource,
  createTokenCache,
  REFUSED_TOKEN_INTERVAL_MS,
  type ClientCredentialsTokenSourceOptions,
  type TokenCache
} from "./index";

const start = Date.parse("2026-12-25T12:00:00Z");
const hour = 60 * 60_000;

/** A token endpoint that knows one secret per client id. */
function endpoint(options: { expiresIn?: number } = {}) {
  let issued = 0;
  const basics: string[] = [];
  const fetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
    const basic = new Headers(init?.headers).get("authorization")!;
    const pair = Buffer.from(basic.slice(6), "base64").toString();
    basics.push(pair);
    return pair.includes("wrong")
      ? new Response("", { status: 401 })
      : Response.json({
          access_token: `token-${++issued}`,
          expires_in: options.expiresIn ?? 86_400
        });
  });
  return { fetch: fetch as unknown as typeof globalThis.fetch, basics };
}

function source(
  fetch: typeof globalThis.fetch,
  tokenCache: TokenCache | undefined,
  overrides: Partial<ClientCredentialsTokenSourceOptions> = {}
) {
  return createClientCredentialsTokenSource({
    provider: "test",
    fetch,
    url: new URL("https://auth.test/oauth/token"),
    clientId: "client-a",
    clientSecret: "secret-a",
    tokenCache,
    ...overrides
  });
}

/** An endpoint whose answers the test releases by hand. */
function heldEndpoint() {
  const answers: Array<(response: Response) => void> = [];
  const fetch = vi.fn(
    () => new Promise<Response>((resolve) => answers.push(resolve))
  );
  return { fetch: fetch as unknown as typeof globalThis.fetch, answers };
}

const issue = (value: string) =>
  Response.json({ access_token: value, expires_in: 3_600 });

describe("createTokenCache", () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: start, toFake: ["Date"] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("reuses a token across sources, counting each caller's own part", async () => {
    const { fetch } = endpoint();
    const cache = createTokenCache();
    const uses: string[][] = [[], []];
    for (const seen of uses) {
      await expect(
        source(fetch, cache, { onTokenUse: (use) => seen.push(use) }).token()
      ).resolves.toBe("token-1");
    }
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(uses).toEqual([["exchange"], ["reuse"]]);
  });

  it("shares nothing between sources that were given no cache", async () => {
    // Break caught: a default cache would hand the service's own token to a
    // visitor's client, and the reverse.
    const { fetch } = endpoint();
    const cache = createTokenCache();
    await source(fetch, cache).token();
    await expect(source(fetch, undefined).token()).resolves.toBe("token-2");
    await expect(source(fetch, undefined).token()).resolves.toBe("token-3");
    await expect(source(fetch, cache).token()).resolves.toBe("token-1");
  });

  it("stops reusing a token at the provider's expiry, less a minute", async () => {
    const { fetch } = endpoint({ expiresIn: 600 });
    const cache = createTokenCache();
    await source(fetch, cache).token();
    vi.setSystemTime(start + 540_000 - 1);
    await expect(source(fetch, cache).token()).resolves.toBe("token-1");
    vi.setSystemTime(start + 540_000);
    await expect(source(fetch, cache).token()).resolves.toBe("token-2");
  });

  it("stops reusing a token an hour after it was issued, however busy", async () => {
    // Break caught: an hour counted from last use would never end for a key
    // in steady use, though it had been withdrawn at the provider.
    const { fetch } = endpoint();
    const cache = createTokenCache();
    await source(fetch, cache).token();
    for (const at of [0.5, 0.9, 0.999]) {
      vi.setSystemTime(start + hour * at);
      await expect(source(fetch, cache).token()).resolves.toBe("token-1");
    }
    vi.setSystemTime(start + hour);
    await expect(source(fetch, cache).token()).resolves.toBe("token-2");
  });

  it("evicts the least recently used token once full", async () => {
    const { fetch, basics } = endpoint();
    const cache = createTokenCache({ maxEntries: 2 });
    const use = (clientId: string) =>
      source(fetch, cache, { clientId }).token();
    await use("a");
    await use("b");
    await use("a");
    await use("c");
    await use("a");
    await use("b");
    expect(basics.map((pair) => pair.split(":")[0])).toEqual([
      "a",
      "b",
      "c",
      "b"
    ]);
  });

  it("never answers another secret, provider or endpoint from an entry", async () => {
    const { fetch } = endpoint();
    const cache = createTokenCache();
    await source(fetch, cache).token();
    await expect(
      source(fetch, cache, { clientSecret: "wrong" }).token()
    ).rejects.toMatchObject({ status: 401 });
    for (const [index, other] of [
      { clientSecret: "secret-b" },
      { provider: "other" },
      { url: new URL("https://other.test/oauth/token") },
      // The same characters, split elsewhere.
      { clientId: "client-", clientSecret: "asecret-a" },
      { clientId: 'client-a","secret-a', clientSecret: "" }
    ].entries()) {
      await expect(source(fetch, cache, other).token()).resolves.toBe(
        `token-${index + 2}`
      );
    }
  });

  it("keeps no failed exchange, and loses no good token to one", async () => {
    const { fetch, basics } = endpoint();
    const cache = createTokenCache({ maxEntries: 1 });
    await source(fetch, cache).token();
    const wrong = () => source(fetch, cache, { clientSecret: "wrong" }).token();
    await expect(wrong()).rejects.toMatchObject({ status: 401 });
    await expect(wrong()).rejects.toMatchObject({ status: 401 });
    expect(basics).toHaveLength(3);
    await expect(source(fetch, cache).token()).resolves.toBe("token-1");
  });

  it("shares one exchange, and an abort ends only that caller's wait", async () => {
    const { fetch, answers } = heldEndpoint();
    const cache = createTokenCache();
    const leaving = new AbortController();
    const reason = new Error("visitor_left");
    const uses: string[] = [];
    // The caller that leaves is the one whose request started the exchange.
    const first = source(fetch, cache).token(leaving.signal);
    const second = source(fetch, cache, {
      onTokenUse: (use) => uses.push(use)
    }).token();
    leaving.abort(reason);
    // Before the endpoint has answered.
    await expect(first).rejects.toBe(reason);
    answers[0]!(issue("shared"));
    await expect(second).resolves.toBe("shared");
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(uses).toEqual(["reuse"]);
  });

  it("reports a shared exchange's failure to each caller still waiting", async () => {
    // Break caught: a failure known only to the source that ran the exchange
    // would go unreported by every other request it reached.
    const { fetch, answers } = heldEndpoint();
    const cache = createTokenCache();
    const leaving = new AbortController();
    const failures = [vi.fn(), vi.fn(), vi.fn()];
    const uses = vi.fn();
    const waits = failures.map((onFailure, index) =>
      source(fetch, cache, {
        onFailure,
        ...(index > 0 ? { onTokenUse: uses } : {})
      }).token(index === 0 ? leaving.signal : undefined)
    );
    const settled = Promise.allSettled(waits);
    leaving.abort(new Error("visitor_left"));
    answers[0]!(new Response("", { status: 401 }));
    await settled;
    const event = {
      callKind: "token",
      failureKind: "auth_rejected",
      status: 401
    };
    expect(failures.map((failure) => failure.mock.calls)).toEqual([
      [],
      [[event]],
      [[event]]
    ]);
    // Nothing was reused: no token came of it.
    expect(uses).not.toHaveBeenCalled();
  });

  it("runs exchanges past the bound unshared rather than refusing them", async () => {
    const { fetch, answers } = heldEndpoint();
    const cache = createTokenCache({ maxEntries: 1 });
    const waits = ["a", "b", "b"].map((clientId) =>
      source(fetch, cache, { clientId }).token()
    );
    expect(answers).toHaveLength(3);
    answers.forEach((answer, index) => answer(issue(`t${index}`)));
    await expect(Promise.all(waits)).resolves.toEqual(["t0", "t1", "t2"]);
  });

  it("replaces a refused token once, for every caller refused it", async () => {
    const { fetch } = endpoint();
    const cache = createTokenCache();
    const tokens = source(fetch, cache);
    await tokens.token();
    await expect(
      Promise.all([tokens.refresh("token-1"), tokens.refresh("token-1")])
    ).resolves.toEqual(["token-2", "token-2"]);
    await expect(tokens.refresh("token-1")).resolves.toBe("token-2");
    await expect(tokens.refresh("token-2")).resolves.toBeNull();
    await expect(tokens.token()).resolves.toBe("token-2");
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("takes a replacement another request already fetched", async () => {
    const { fetch } = endpoint();
    const cache = createTokenCache();
    const [mine, theirs] = [source(fetch, cache), source(fetch, cache)];
    await mine.token();
    await theirs.token();
    await expect(theirs.refresh("token-1")).resolves.toBe("token-2");
    await expect(mine.refresh("token-1")).resolves.toBe("token-2");
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("shows nothing it holds, or how it finds it, when inspected", async () => {
    const { fetch } = endpoint();
    const cache = createTokenCache();
    const tokens = source(fetch, cache);
    await tokens.token();
    const store = cache.storeFor({
      provider: "test",
      url: new URL("https://auth.test/oauth/token"),
      clientId: "client-a",
      clientSecret: "secret-a"
    });
    const error = await source(fetch, cache, { clientSecret: "wrong" })
      .token()
      .catch((thrown: unknown) => thrown);
    const shown = [cache, store, tokens, error].map(
      (value) =>
        inspect(value, { depth: null, showHidden: true }) +
        JSON.stringify(value)
    );
    expect(shown.join("\n")).not.toMatch(
      /client-a|secret-a|wrong|token-1|[A-Za-z0-9+/]{43}=/
    );
  });
});

describe("replacing a refused token in a long-lived source (#1023)", () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: start });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("replaces a token refused again later, once a minute at most", async () => {
    // Break caught: one replacement for the source's whole life, which left a
    // process that lives for days unable to recover a second time.
    const { fetch } = endpoint();
    const tokens = source(fetch, undefined);
    await tokens.token();
    await expect(tokens.refresh("token-1")).resolves.toBe("token-2");
    vi.advanceTimersByTime(REFUSED_TOKEN_INTERVAL_MS - 1);
    await expect(tokens.refresh("token-2")).resolves.toBeNull();
    expect(fetch).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(1);
    await expect(
      Promise.all([tokens.refresh("token-2"), tokens.refresh("token-2")])
    ).resolves.toEqual(["token-3", "token-3"]);
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("lets a replacement expire like any other token", async () => {
    // Break caught: a replacement kept for good would be handed out long after
    // it had expired.
    const { fetch } = endpoint({ expiresIn: 3_600 });
    const tokens = source(fetch, undefined);
    await tokens.token();
    await tokens.refresh("token-1");
    vi.advanceTimersByTime(hour);
    await expect(tokens.token()).resolves.toBe("token-3");
  });

  it("keeps a token that replaced the refused one already", async () => {
    // A slow call can be refused a token that has since expired and gone.
    const { fetch } = endpoint({ expiresIn: 3_600 });
    const tokens = source(fetch, undefined);
    await tokens.token();
    vi.advanceTimersByTime(hour);
    await tokens.token();
    await expect(tokens.refresh("token-1")).resolves.toBe("token-2");
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it.each([
    [401, 1],
    [403, 5],
    [503, 5]
  ])(
    "after a %i to a first token request, five calls make %i",
    async (status, requests) => {
      // Break caught: a key refused from the start, or since its token
      // expired, costing a token request a call. Any other failure can pass
      // at any moment, so it is still asked again at once.
      const fetch = vi.fn(async () => new Response("", { status }));
      const tokens = source(fetch, undefined);
      for (let call = 0; call < 5; call += 1) {
        await expect(tokens.token()).rejects.toMatchObject({ status });
      }
      expect(fetch).toHaveBeenCalledTimes(requests);
      vi.advanceTimersByTime(REFUSED_TOKEN_INTERVAL_MS);
      await expect(tokens.token()).rejects.toMatchObject({ status });
      expect(fetch).toHaveBeenCalledTimes(requests + 1);
    }
  );

  it("never hands back a token its caller has invalidated", async () => {
    // Break caught: Warcraft Logs drops a refused token and asks again. After
    // a refused exchange, it was given the token it had just dropped.
    let status = 401;
    let issued = 0;
    const fetch = vi.fn(async () =>
      status === 200 ? issue(`token-${++issued}`) : new Response("", { status })
    );
    const tokens = source(fetch, undefined);
    await expect(tokens.token()).rejects.toMatchObject({ status: 401 });
    vi.advanceTimersByTime(REFUSED_TOKEN_INTERVAL_MS);
    status = 200;
    await expect(tokens.token()).resolves.toBe("token-1");
    tokens.invalidate("token-1");
    await expect(tokens.token()).resolves.toBe("token-2");
  });

  it("asks once a minute while the endpoint refuses, then recovers", async () => {
    // Break caught: a failed replacement leaves nothing cached, so every
    // later call would ask the token endpoint for itself.
    let status = 200;
    let issued = 0;
    const fetch = vi.fn(async () =>
      status === 200 ? issue(`token-${++issued}`) : new Response("", { status })
    );
    const tokens = source(fetch, undefined);
    await tokens.token();
    status = 401;
    const refused = { kind: "transient", status: 401 };
    await expect(tokens.refresh("token-1")).rejects.toMatchObject(refused);
    for (let minute = 1; minute <= 3; minute += 1) {
      for (let call = 0; call < 5; call += 1) {
        await expect(tokens.token()).rejects.toMatchObject(refused);
        await expect(tokens.refresh("token-1")).rejects.toMatchObject(refused);
      }
      expect(fetch).toHaveBeenCalledTimes(1 + minute);
      vi.advanceTimersByTime(REFUSED_TOKEN_INTERVAL_MS);
    }
    status = 200;
    await expect(tokens.token()).resolves.toBe("token-2");
    await expect(tokens.token()).resolves.toBe("token-2");
    expect(fetch).toHaveBeenCalledTimes(5);
  });
});
