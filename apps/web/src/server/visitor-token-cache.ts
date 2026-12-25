import { createTokenCache, type TokenCache } from "@slashwho/application";

const visitorTokenCacheKey = Symbol.for("slashwho.web.visitor-token-cache");

/**
 * The OAuth tokens of visitors' own Blizzard and Warcraft Logs keys, reused
 * across requests (#857). In this process's memory only, never logged or
 * stored. Given only to clients built from a visitor's credentials, saved to
 * an account or sent with the request: the server's own clients keep a token
 * of their own.
 *
 * One per process, not per copy of this module, for the reason the container
 * is (#819).
 */
export function visitorTokenCache(): TokenCache {
  const holder = globalThis as Record<symbol, TokenCache | undefined>;
  return (holder[visitorTokenCacheKey] ??= createTokenCache());
}
