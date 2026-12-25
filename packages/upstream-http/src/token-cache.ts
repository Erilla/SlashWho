import { createHmac, randomBytes } from "node:crypto";

/** A token as its endpoint issued it, with the time it stops being used. */
export type IssuedToken = Readonly<{ value: string; expiresAt: number }>;

/** What one request for a token was given. */
export type TokenLease = Readonly<{
  value: Promise<string>;
  /** Whether this request started the exchange, rather than reusing one. */
  exchanged: boolean;
}>;

/** Where one token source keeps the token for its own credentials. */
export type TokenStore = Readonly<{
  /** The kept token, the exchange already in flight, or a new `exchange`. */
  lease(exchange: () => Promise<IssuedToken>): TokenLease;
  /** Drops `value` if it is still the token kept. */
  drop(value: string): void;
}>;

export type TokenIdentity = Readonly<{
  provider: string;
  url: URL;
  clientId: string;
  clientSecret: string;
}>;

/**
 * Tokens kept across clients, for credentials that arrive with each request
 * (#857). Opaque on purpose: it offers a store for one exact set of
 * credentials and nothing that lists, counts or describes what it holds.
 */
export type TokenCache = Readonly<{
  storeFor(identity: TokenIdentity): TokenStore;
}>;

/** A token source's own store: one token, held as long as the source is. */
export function createTokenStore(): TokenStore {
  let kept: IssuedToken | undefined;
  let pending: Promise<string> | undefined;
  return {
    lease(exchange) {
      if (pending) return { value: pending, exchanged: false };
      if (kept && kept.expiresAt > Date.now()) {
        return { value: Promise.resolve(kept.value), exchanged: false };
      }
      pending = exchange()
        .then((issued) => {
          kept = issued;
          return issued.value;
        })
        .finally(() => {
          pending = undefined;
        });
      return { value: pending, exchanged: true };
    },
    drop(value) {
      if (kept?.value === value) kept = undefined;
    }
  };
}

/** Most tokens a cache keeps, and most exchanges it shares at once. */
export const TOKEN_CACHE_MAX_ENTRIES = 200;

/**
 * Longest a token is reused, counted from when it was issued and never from
 * its last use. Providers issue tokens lasting a day or far more, and one
 * kept that long would go on working for a key withdrawn at the provider.
 */
export const TOKEN_CACHE_MAX_AGE_MS = 60 * 60_000;

/**
 * Keeps access tokens in this process's memory only, never the credentials
 * they came from. An entry, stored or in flight, is found by an HMAC over the
 * provider, token endpoint, client id and secret under a random key that
 * never leaves this closure, so a client id with any other secret is a miss
 * and has to pass its own exchange. A failed exchange is not kept, and so
 * cannot push out a token that works.
 */
export function createTokenCache(
  options: Readonly<{ maxEntries?: number; maxAgeMs?: number }> = {}
): TokenCache {
  const maxEntries = options.maxEntries ?? TOKEN_CACHE_MAX_ENTRIES;
  const maxAgeMs = options.maxAgeMs ?? TOKEN_CACHE_MAX_AGE_MS;
  const secret = randomBytes(32);
  // Least recently used first: a hit re-inserts its entry.
  const tokens = new Map<string, IssuedToken>();
  const pending = new Map<string, Promise<string>>();

  function keep(key: string, issued: IssuedToken): void {
    const now = Date.now();
    const expiresAt = Math.min(issued.expiresAt, now + maxAgeMs);
    if (expiresAt <= now) return;
    tokens.delete(key);
    if (tokens.size >= maxEntries) {
      tokens.delete(tokens.keys().next().value!);
    }
    tokens.set(key, { value: issued.value, expiresAt });
  }

  /** Every expired token goes, whoever's it is, so none outlives its hour. */
  function sweep(): void {
    const now = Date.now();
    for (const [key, token] of tokens) {
      if (token.expiresAt <= now) tokens.delete(key);
    }
  }

  return {
    storeFor({ provider, url, clientId, clientSecret }) {
      // JSON keeps the parts apart: `a` + `bc` is not `ab` + `c`.
      const key = createHmac("sha256", secret)
        .update(JSON.stringify([provider, url.href, clientId, clientSecret]))
        .digest("base64");
      return {
        lease(exchange) {
          sweep();
          const kept = tokens.get(key);
          if (kept) {
            tokens.delete(key);
            tokens.set(key, kept);
            return { value: Promise.resolve(kept.value), exchanged: false };
          }
          const shared = pending.get(key);
          if (shared) return { value: shared, exchanged: false };

          const issuing = exchange().then((issued) => {
            keep(key, issued);
            return issued.value;
          });
          // Past the bound an exchange runs unshared rather than refused.
          if (pending.size >= maxEntries) {
            return { value: issuing, exchanged: true };
          }
          const value = issuing.finally(() => pending.delete(key));
          pending.set(key, value);
          return { value, exchanged: true };
        },
        drop(value) {
          if (tokens.get(key)?.value === value) tokens.delete(key);
        }
      };
    }
  };
}
