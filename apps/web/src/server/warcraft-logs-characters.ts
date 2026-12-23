import type { UpstreamKeySource } from "@slashwho/application";
import type { WarcraftLogsCharacterResolution } from "@slashwho/contracts";
import type {
  WarcraftLogsGateway,
  WarcraftLogsLimitation
} from "@slashwho/warcraftlogs";

import type { WarcraftLogsCredentials } from "./config";

/**
 * How long one character-ID lookup may take, token exchange included (#894).
 * The same bound the dossier read gives each provider call: the visitor is
 * waiting on a form, and the lookup is one small GraphQL request.
 */
export const WARCRAFT_LOGS_LOOKUP_DEADLINE_MS = 15_000;

/**
 * What one lookup came to, recorded on its `http_request` as
 * `wclLookupOutcome` (#894). A closed set: the log keeps the value, so it
 * never carries anything from the request or the upstream body.
 */
export type WclLookupOutcome =
  | "identity"
  | "not_found"
  | "private"
  | "schema_drift"
  /** Our credentials were refused, or there were none to use. */
  | "auth"
  | "rate_limited"
  /** Any other failure of Warcraft Logs or the network. */
  | "transient"
  /** The request's own deadline, or the lookup's, passed. */
  | "timeout";

export type CharacterIdResolution =
  | {
      kind: "character";
      outcome: "identity";
      character: WarcraftLogsCharacterResolution;
    }
  | { kind: "not_found"; outcome: "not_found" | "private" }
  | {
      kind: "unavailable";
      outcome: Exclude<WclLookupOutcome, "identity" | "not_found" | "private">;
    };

export type CharacterIdResolver = Readonly<{
  resolve(
    characterId: number,
    visitorCredentials?: Readonly<{ clientId: string; clientSecret: string }>,
    signal?: AbortSignal
  ): Promise<CharacterIdResolution>;
}>;

type CharacterIdGateway = Pick<WarcraftLogsGateway, "resolveCharacterById">;

/**
 * Resolves a pasted Warcraft Logs character-ID URL to the character's current
 * name, realm and region, so the rest of the pipeline can stay name-keyed.
 *
 * A visitor's own credentials are preferred, as for every other provider, so
 * their pastes spend their allowance rather than the server's. The server's
 * gateway is built once: it caches its OAuth token, and a paste should cost a
 * single GraphQL request.
 */
export function createCharacterIdResolver(
  options: Readonly<{
    credentials?: WarcraftLogsCredentials | undefined;
    createGateway(
      credentials: WarcraftLogsCredentials,
      keySource: UpstreamKeySource
    ): CharacterIdGateway;
  }>
): CharacterIdResolver {
  let shared: CharacterIdGateway | undefined;

  function gatewayFor(
    visitor: Readonly<{ clientId: string; clientSecret: string }> | undefined
  ): CharacterIdGateway | undefined {
    const baseUrl = options.credentials?.baseUrl;
    if (visitor) {
      return options.createGateway(
        {
          clientId: visitor.clientId,
          clientSecret: visitor.clientSecret,
          ...(baseUrl ? { baseUrl } : {})
        },
        "visitor"
      );
    }
    if (!options.credentials) return undefined;
    shared ??= options.createGateway(options.credentials, "own");
    return shared;
  }

  return {
    async resolve(characterId, visitorCredentials, signal) {
      const gateway = gatewayFor(visitorCredentials);
      // No credentials at all: nothing Warcraft Logs could have accepted.
      if (!gateway) return { kind: "unavailable", outcome: "auth" };
      const result = await gateway.resolveCharacterById(characterId, signal);
      if (result.kind === "identity") {
        return {
          kind: "character",
          outcome: "identity",
          character: {
            characterId: result.characterId,
            region: result.key.region,
            realm: result.key.realm,
            name: result.displayName
          }
        };
      }
      // A private profile is indistinguishable from an absent one to the
      // visitor: neither can be researched. The log still tells them apart.
      return result.code === "not_found" || result.code === "private"
        ? { kind: "not_found", outcome: result.code }
        : { kind: "unavailable", outcome: unavailableOutcome(result) };
    }
  };
}

function unavailableOutcome(
  limitation: WarcraftLogsLimitation
): Extract<CharacterIdResolution, { kind: "unavailable" }>["outcome"] {
  if (
    limitation.failureCode !== undefined &&
    // Only a zone-rankings request is ever answered with this one.
    limitation.failureCode !== "unranked_zone"
  ) {
    return limitation.failureCode;
  }
  return limitation.code === "schema_drift" ||
    limitation.code === "rate_limited"
    ? limitation.code
    : "transient";
}
