import type { CharacterKey } from "@slashwho/domain";
import type {
  ThrottleObserver,
  TimeoutObserver,
  TokenCache,
  TokenUse,
  UpstreamFailureObserver
} from "@slashwho/upstream-http";

import { stopAfterFirstTimeout, type ClientContext } from "./collect/context";
import { collectFirstKillReports } from "./collect/first-kill";
import { getRankedKillReports } from "./collect/ranked-backfill";
import { canonicalIdentity } from "./decode/character";
import { positiveInteger, validCharacterKey } from "./decode/primitives";
import { rateLimitFacts } from "./decode/rate-limit";
import { createRealmSpellings } from "./decode/realms";
import {
  rateLimitQuery,
  rateLimitWithCharacterQuery,
  resolveCharacterByIdQuery,
  resolveCharacterQuery
} from "./queries";
import { createTransport } from "./transport";
import type {
  WarcraftLogsGateway,
  WarcraftLogsIdentityResult,
  WarcraftLogsRateLimitResult
} from "./types";

export type CreateWarcraftLogsClientOptions = Readonly<{
  fetch: typeof globalThis.fetch;
  clientId: string;
  clientSecret: string;
  /** Overrides the Warcraft Logs origin for deterministic local integration tests. */
  baseUrl?: string | undefined;
  onThrottle?: ThrottleObserver;
  /**
   * How long one GraphQL request may take, body read included (#893).
   * Defaults to `WARCRAFT_LOGS_REQUEST_DEADLINE_MS`.
   */
  requestDeadlineMs?: number;
  /** Called for each request its own deadline ended, to be counted. */
  onTimeout?: TimeoutObserver;
  /** Called for each request that failed, token included (#895). */
  onFailure?: UpstreamFailureObserver;
  /**
   * Shares this client's OAuth token with later clients built from the same
   * credentials (#857). Only for a visitor's own credentials, whose client
   * lives for one request: the service's own clients must not be given one.
   */
  tokenCache?: TokenCache;
  /** Called for each caller given a token, by how it came by it (#857). */
  onTokenUse?: (use: TokenUse) => void;
  /** Times each request for `onRequest`. Injected so tests control it. */
  monotonic?: () => number;
}>;

export function createWarcraftLogsClient(
  options: CreateWarcraftLogsClientOptions
): WarcraftLogsGateway {
  if (!options.clientId || !options.clientSecret) {
    throw new Error("invalid_client_credentials");
  }
  const baseUrl = options.baseUrl ? new URL(options.baseUrl) : undefined;
  if (baseUrl && !/^https?:$/.test(baseUrl.protocol)) {
    throw new Error("invalid_base_url");
  }
  const { graphql } = createTransport({
    fetch: options.fetch,
    clientId: options.clientId,
    clientSecret: options.clientSecret,
    ...(baseUrl ? { baseUrl } : {}),
    ...(options.onThrottle ? { onThrottle: options.onThrottle } : {}),
    ...(options.requestDeadlineMs === undefined
      ? {}
      : { requestDeadlineMs: options.requestDeadlineMs }),
    ...(options.onTimeout ? { onTimeout: options.onTimeout } : {}),
    ...(options.onFailure ? { onFailure: options.onFailure } : {}),
    ...(options.tokenCache ? { tokenCache: options.tokenCache } : {}),
    ...(options.onTokenUse ? { onTokenUse: options.onTokenUse } : {})
  });
  const ctx: ClientContext = {
    graphql,
    monotonic: options.monotonic ?? (() => performance.now()),
    caches: { attendanceWalks: new Map(), realms: createRealmSpellings() }
  };

  async function getRateLimit(
    signal?: AbortSignal
  ): Promise<WarcraftLogsRateLimitResult> {
    const result = await graphql(rateLimitQuery, {}, signal);
    return result.kind === "success" ? rateLimitFacts(result.value) : result;
  }

  async function resolveCharacter(
    requestedKey: CharacterKey,
    signal?: AbortSignal
  ): Promise<WarcraftLogsIdentityResult> {
    const key = validCharacterKey(requestedKey);
    const result = await graphql(
      resolveCharacterQuery,
      { name: key.name, realm: key.realm, region: key.region },
      signal
    );
    return result.kind === "success"
      ? canonicalIdentity(result.value, ctx.caches.realms)
      : result;
  }

  async function getRateLimitWithIdentity(
    requestedKey: CharacterKey,
    signal?: AbortSignal
  ): ReturnType<WarcraftLogsGateway["getRateLimitWithIdentity"]> {
    const key = validCharacterKey(requestedKey);
    const result = await graphql(
      rateLimitWithCharacterQuery,
      { name: key.name, realm: key.realm, region: key.region },
      signal
    );
    if (result.kind !== "success") {
      // A GraphQL error about the character fails the whole document, but it
      // answers the identity question: asking again says the same. The
      // allowance is still worth its own point, since without it the
      // admission gate would fail open for every such character.
      if (result.code === "private" || result.code === "not_found") {
        return { rateLimit: await getRateLimit(signal), identity: result };
      }
      // A body that could not be read answers neither question.
      if (result.code === "schema_drift") {
        return { rateLimit: await getRateLimit(signal), identity: null };
      }
      // A failing upstream would only fail again, and cost a point to.
      return { rateLimit: result, identity: result };
    }
    return {
      rateLimit: rateLimitFacts(result.value),
      identity: canonicalIdentity(result.value, ctx.caches.realms)
    };
  }

  async function resolveCharacterById(
    characterId: number,
    signal?: AbortSignal
  ): Promise<WarcraftLogsIdentityResult> {
    if (positiveInteger(characterId) === null) {
      throw new Error("invalid_character_id");
    }
    const result = await graphql(
      resolveCharacterByIdQuery,
      { id: characterId },
      signal
    );
    if (result.kind !== "success") return result;
    const identity = canonicalIdentity(result.value, ctx.caches.realms);
    // The payload must answer for the ID asked about, or a pasted ID would
    // be attached to some other character's name and realm.
    return identity.kind === "identity" && identity.characterId !== characterId
      ? { kind: "limitation", code: "schema_drift" }
      : identity;
  }

  return {
    getRateLimit,
    getRateLimitWithIdentity,
    resolveCharacter,
    resolveCharacterById,
    // Each call stops asking once one of its requests has timed out, so a
    // hung Warcraft Logs costs a call one deadline, not one per request.
    getRankedKillReports: (key, rankedOptions) =>
      getRankedKillReports(stopAfterFirstTimeout(ctx), key, rankedOptions),
    getFirstKillReports: (key, firstKillOptions) =>
      collectFirstKillReports(stopAfterFirstTimeout(ctx), key, firstKillOptions)
  };
}
