import {
  isFingerprintCapReached,
  isValidCharacterKey,
  isValidGuild,
  type CharacterGuild,
  type CharacterKey
} from "@slashwho/domain";
import {
  bodyFailureCause,
  classifyResponse,
  createClientCredentialsTokenSource,
  createUpstreamError,
  finiteNumber,
  isUpstreamFailure,
  nonEmptyString,
  record as valueRecord,
  reportFailure,
  reportTimeout,
  requestDeadline,
  responseFailureEvent,
  type ThrottleObserver,
  type TimeoutObserver,
  type TokenCache,
  type TokenUse,
  type UpstreamCallKind,
  type UpstreamError,
  type UpstreamFailure,
  type UpstreamFailureCause,
  type UpstreamFailureEvent,
  type UpstreamFailureObserver
} from "@slashwho/upstream-http";

import type {
  AchievementFingerprint,
  BlizzardGateway,
  BlizzardProfileRequestObserver,
  BlizzardSlotWait,
  BlizzardRosterCharacter,
  CompletedAchievement,
  FingerprintReadObserver
} from "./types";
import {
  fingerprintFromResponse,
  type FingerprintParser
} from "./fingerprint-parser";
import { createRequestLimiter, type RequestLimits } from "./request-limiter";

export type CreateBlizzardClientOptions = Readonly<{
  fetch: typeof globalThis.fetch;
  clientId: string;
  clientSecret: string;
  /** Overrides both Blizzard hosts for deterministic local integration tests. */
  baseUrl?: string | undefined;
  onThrottle?: ThrottleObserver;
  /**
   * Bounds every API read this client makes, across all of its callers. A
   * process that shares one client between several consumers of the same
   * credentials shares these limits too; the OAuth token fetch is exempt.
   */
  requestLimits?: RequestLimits;
  /**
   * Where an achievements body is parsed into a fingerprint. Defaults to the
   * calling thread; a process that sweeps many characters passes a pool so the
   * 1.9 MB parse does not queue behind everything else on its main thread.
   */
  fingerprintParser?: FingerprintParser;
  /**
   * How long one API read may take, from the request leaving to its body
   * being read (#893). Defaults to {@link BLIZZARD_REQUEST_DEADLINE_MS}. Time
   * queued for a limiter slot is not part of it.
   */
  requestDeadlineMs?: number;
  /** Called for each read its own deadline ended, to be counted. */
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
}>;

/**
 * One Blizzard API read's own deadline (#893). The issue proposed 15 s, the
 * figure the web already gives a whole dossier read: Blizzard answers in
 * about 100 ms, so 15 s is far outside a normal read and only ever ends a
 * hung one, which would otherwise hold the evidence queue's single slot
 * until its 1,800 s job expiry.
 */
export const BLIZZARD_REQUEST_DEADLINE_MS = 15_000;

type CachedPlayableClassNames = Readonly<{
  names: ReadonlyMap<number, string>;
  expiresAt: number;
}>;

// Playable classes are static data, but a live patch can change them. A daily
// refresh bounds the maximum patch staleness without retaining any profile,
// roster, or fingerprint material.
const PLAYABLE_CLASS_CACHE_TTL_MS = 24 * 60 * 60 * 1_000;

/** A 401: our token refused, and what to report if nothing replaces it. */
class RefusedToken {
  constructor(
    readonly failure: UpstreamFailure,
    readonly event: UpstreamFailureEvent
  ) {}
}

type BodyReader = (response: Response) => Promise<unknown>;

const readJson: BodyReader = (response) => response.json();

function createBlizzardError(failure: UpstreamFailure): UpstreamError {
  return createUpstreamError("blizzard", failure);
}

/**
 * This client has always read a 403 as transient, never as a refusal about
 * the character, and its callers retry on that basis. Kept as it was: this
 * client never throws `forbidden`.
 */
function responseFailure(
  response: Response,
  onThrottle?: ThrottleObserver
): UpstreamFailure {
  const failure = classifyResponse(response, onThrottle);
  return failure.kind === "forbidden"
    ? { kind: "transient", status: response.status }
    : failure;
}

function validCharacterKey(value: CharacterKey): CharacterKey {
  if (!isValidCharacterKey(value)) throw new Error("invalid_character_key");
  return value;
}

function validGuild(value: CharacterGuild): CharacterGuild {
  if (!isValidGuild(value)) throw new Error("invalid_guild_identity");
  return value;
}

function normalizedRosterCharacter(
  value: unknown,
  region: CharacterKey["region"],
  classNames: ReadonlyMap<number, string>,
  guild: BlizzardRosterCharacter["guild"]
): BlizzardRosterCharacter | null {
  const member = valueRecord(value);
  const character = member && valueRecord(member.character);
  const realm = character && valueRecord(character.realm);
  const playableClass = character && valueRecord(character.playable_class);
  const displayName = character && nonEmptyString(character.name);
  const realmSlug = realm && nonEmptyString(realm.slug);
  // A roster member carries only its class id; Blizzard sends the name from the
  // static playable-class index, not from the roster itself.
  const classId = playableClass && finiteNumber(playableClass.id);
  const className =
    (playableClass && nonEmptyString(playableClass.name)) ??
    (classId === null ? null : (classNames.get(classId) ?? null));
  const level = character && finiteNumber(character.level);
  if (
    !displayName ||
    !realmSlug ||
    !className ||
    level === null ||
    !Number.isInteger(level) ||
    level < 0
  ) {
    return null;
  }

  const key = {
    region,
    realm: realmSlug.toLocaleLowerCase("en-US"),
    name: displayName.toLocaleLowerCase("en-US")
  } as CharacterKey;
  try {
    validCharacterKey(key);
  } catch {
    return null;
  }

  return { key, displayName, className, level, guild };
}

function completedAchievementsFromResponse(
  value: unknown
): readonly CompletedAchievement[] | null {
  const response = valueRecord(value);
  if (!response || !Array.isArray(response.achievements)) return null;

  const achievements: CompletedAchievement[] = [];
  for (const achievement of response.achievements) {
    const entry = valueRecord(achievement);
    const id = entry && finiteNumber(entry.id);
    if (entry === null || id === null || !Number.isSafeInteger(id) || id <= 0)
      return null;
    if (!("completed_timestamp" in entry)) continue;
    const timestamp = finiteNumber(entry.completed_timestamp);
    if (
      timestamp === null ||
      !Number.isSafeInteger(timestamp) ||
      timestamp <= 0
    )
      return null;
    const completedDate = new Date(timestamp);
    if (Number.isNaN(completedDate.getTime())) return null;
    const completedAt = completedDate.toISOString();
    achievements.push({ achievementId: String(id), completedAt });
  }
  return achievements;
}

function blizzardSlug(value: string): string {
  return value.trim().toLocaleLowerCase("en-US").replace(/\s+/g, "-");
}

export function createBlizzardClient(
  options: CreateBlizzardClientOptions
): BlizzardGateway {
  const deadlineMs = options.requestDeadlineMs ?? BLIZZARD_REQUEST_DEADLINE_MS;
  // Checked here rather than on the first read.
  if (!Number.isFinite(deadlineMs) || deadlineMs <= 0) {
    throw new Error("invalid_request_deadline");
  }
  const tokens = createClientCredentialsTokenSource({
    provider: "blizzard",
    fetch: options.fetch,
    url: new URL("/token", options.baseUrl ?? "https://oauth.battle.net"),
    clientId: options.clientId,
    clientSecret: options.clientSecret,
    onThrottle: options.onThrottle,
    onFailure: options.onFailure,
    tokenCache: options.tokenCache,
    onTokenUse: options.onTokenUse
  });
  const cachedClassNames = new Map<
    CharacterKey["region"],
    CachedPlayableClassNames
  >();
  const classNameReads = new Map<
    CharacterKey["region"],
    Promise<ReadonlyMap<number, string>>
  >();
  const limiter = options.requestLimits
    ? createRequestLimiter(options.requestLimits)
    : undefined;

  async function request<T>(
    callKind: UpstreamCallKind,
    url: URL,
    normalize: (value: unknown) => T | null,
    signal?: AbortSignal,
    onProfileRequest?: BlizzardProfileRequestObserver,
    waitForSlot?: BlizzardSlotWait,
    readBody: BodyReader = readJson,
    onRead?: FingerprintReadObserver
  ): Promise<T> {
    const attempt = async (token: string): Promise<T | RefusedToken> => {
      await onProfileRequest?.();
      signal?.throwIfAborted();
      let release: (() => void) | undefined;
      if (limiter) {
        const acquire = () => limiter.acquire(signal);
        release = await (waitForSlot ? waitForSlot(acquire) : acquire());
      }
      // The slot is held until the body is read, so a slow body still counts
      // against the requests in flight.
      try {
        return await send(
          callKind,
          url,
          token,
          normalize,
          signal,
          readBody,
          onRead
        );
      } finally {
        onRead?.settled();
        release?.();
      }
    };

    const token = await accessToken(() => tokens.token(signal));
    let outcome = await attempt(token);
    // A kept token can have been withdrawn since an earlier request, so a
    // refusal is worth one more try with a fresh one. That try is a request
    // like any other: charged by its caller and held to the limits (#1023).
    if (outcome instanceof RefusedToken) {
      const fresh = await accessToken(() => tokens.refresh(token, signal));
      if (fresh !== null) {
        try {
          outcome = await attempt(fresh);
        } catch (error) {
          // With no budget left for the retry, the refusal stands: a sweep on
          // a revoked key must not read as one that only ran out of requests.
          if (!isFingerprintCapReached(error)) throw error;
        }
      }
    }
    if (!(outcome instanceof RefusedToken)) return outcome;
    reportFailure(options.onFailure, outcome.event);
    throw createBlizzardError(outcome.failure);
  }

  // A token request its own deadline ended is counted as a timeout, as the
  // Warcraft Logs transport counts its own, then thrown as it always was.
  async function accessToken<T>(ask: () => Promise<T>): Promise<T> {
    try {
      return await ask();
    } catch (error) {
      if (
        isUpstreamFailure(error) &&
        error.kind === "transient" &&
        error.failureCode === "timeout"
      ) {
        reportTimeout(options.onTimeout);
      }
      throw error;
    }
  }

  async function send<T>(
    callKind: UpstreamCallKind,
    url: URL,
    token: string,
    normalize: (value: unknown) => T | null,
    signal: AbortSignal | undefined,
    readBody: BodyReader,
    onRead?: FingerprintReadObserver
  ): Promise<T | RefusedToken> {
    signal?.throwIfAborted();
    // Started once the slot is held, so queue wait is never charged to it,
    // and covering the body read, which is where a large body stalls. The
    // body is read once, never through a clone: in undici a collected clone
    // cancels the unread original.
    const deadline = requestDeadline(deadlineMs, signal);
    const report = (failureKind: UpstreamFailureCause) =>
      reportFailure(options.onFailure, { callKind, failureKind });
    const timedOut = () => {
      reportTimeout(options.onTimeout);
      report("timeout");
      return createBlizzardError({ kind: "transient", failureCode: "timeout" });
    };
    let response: Response;
    onRead?.sent();
    try {
      response = await deadline.race(
        options.fetch(url.toString(), {
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: "application/json"
          },
          signal: deadline.signal
        })
      );
    } catch {
      if (signal?.aborted) throw signal.reason;
      if (deadline.expired()) throw timedOut();
      report("network");
      throw createBlizzardError({ kind: "transient" });
    }

    signal?.throwIfAborted();
    if (!response.ok) {
      const failure = responseFailure(response, options.onThrottle);
      const event = responseFailureEvent(callKind, response);
      if (event?.failureKind === "auth_rejected") {
        return new RefusedToken(failure, event);
      }
      reportFailure(options.onFailure, event);
      throw createBlizzardError(failure);
    }

    let normalized: T | null;
    let read = false;
    onRead?.received();
    try {
      const body = await deadline.race(readBody(response));
      read = true;
      normalized = normalize(body);
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      if (deadline.expired()) throw timedOut();
      report(read ? "unexpected_shape" : bodyFailureCause(error));
      throw createBlizzardError({ kind: "schema_drift" });
    }
    signal?.throwIfAborted();
    if (normalized === null) {
      report("unexpected_shape");
      throw createBlizzardError({ kind: "schema_drift" });
    }
    return normalized;
  }

  function profileUrl(key: CharacterKey): URL {
    const url = new URL(
      `/profile/wow/character/${encodeURIComponent(key.realm)}/${encodeURIComponent(key.name)}`,
      options.baseUrl ?? `https://${key.region}.api.blizzard.com`
    );
    url.searchParams.set("namespace", `profile-${key.region}`);
    url.searchParams.set("locale", "en_GB");
    return url;
  }

  function achievementsUrl(key: CharacterKey): URL {
    const url = profileUrl(key);
    url.pathname = `${url.pathname}/achievements`;
    return url;
  }

  function playableClassIndexUrl(region: CharacterKey["region"]): URL {
    const url = new URL(
      "/data/wow/playable-class/index",
      options.baseUrl ?? `https://${region}.api.blizzard.com`
    );
    url.searchParams.set("namespace", `static-${region}`);
    url.searchParams.set("locale", "en_GB");
    return url;
  }

  /**
   * Rosters read at the same time share one read of the class names, made and
   * charged by the first to ask (#839). They share its upstream failure too.
   * Any other failure, such as its cancellation or a refused charge, is that
   * caller's alone, and the next one waiting asks for itself.
   */
  async function playableClassNames(
    region: CharacterKey["region"],
    signal?: AbortSignal,
    onProfileRequest?: BlizzardProfileRequestObserver,
    waitForSlot?: BlizzardSlotWait
  ): Promise<ReadonlyMap<number, string>> {
    for (;;) {
      const cached = cachedClassNames.get(region);
      if (cached && cached.expiresAt > Date.now()) return cached.names;

      const shared = classNameReads.get(region);
      if (!shared) break;
      try {
        await shared;
      } catch (error) {
        signal?.throwIfAborted();
        if (isUpstreamFailure(error)) throw error;
      }
      signal?.throwIfAborted();
    }

    const read = readPlayableClassNames(
      region,
      signal,
      onProfileRequest,
      waitForSlot
    ).finally(() => classNameReads.delete(region));
    classNameReads.set(region, read);
    return read;
  }

  async function readPlayableClassNames(
    region: CharacterKey["region"],
    signal?: AbortSignal,
    onProfileRequest?: BlizzardProfileRequestObserver,
    waitForSlot?: BlizzardSlotWait
  ): Promise<ReadonlyMap<number, string>> {
    // Names are static only within a region. Each first read is requested with
    // the sweep observer, so it remains accounted for like every other
    // upstream call. The daily expiry bounds staleness across a live patch.
    const names = await request(
      "playable_classes",
      playableClassIndexUrl(region),
      (value) => {
        const body = valueRecord(value);
        if (!body || !Array.isArray(body.classes)) return null;
        const names = new Map<number, string>();
        for (const entry of body.classes) {
          const playableClass = valueRecord(entry);
          const id = playableClass && finiteNumber(playableClass.id);
          const name = playableClass && nonEmptyString(playableClass.name);
          if (id !== null && name) names.set(id, name);
        }
        return names.size > 0 ? names : null;
      },
      signal,
      onProfileRequest,
      waitForSlot
    );
    cachedClassNames.set(region, {
      names,
      expiresAt: Date.now() + PLAYABLE_CLASS_CACHE_TTL_MS
    });
    return names;
  }

  function rosterUrl(
    region: CharacterKey["region"],
    realm: string,
    guildName: string
  ): URL {
    const url = new URL(
      `/data/wow/guild/${encodeURIComponent(blizzardSlug(realm))}/${encodeURIComponent(blizzardSlug(guildName))}/roster`,
      options.baseUrl ?? `https://${region}.api.blizzard.com`
    );
    url.searchParams.set("namespace", `profile-${region}`);
    url.searchParams.set("locale", "en_GB");
    return url;
  }

  async function getGuildRoster(
    root: CharacterKey,
    signal?: AbortSignal,
    onProfileRequest?: BlizzardProfileRequestObserver,
    waitForSlot?: BlizzardSlotWait
  ): Promise<readonly BlizzardRosterCharacter[]> {
    const key = validCharacterKey(root);
    const profile = await request(
      "character_profile",
      profileUrl(key),
      (value) => valueRecord(value),
      signal,
      onProfileRequest,
      waitForSlot
    );
    if (!("guild" in profile) || profile.guild === null) return [];

    const guild = valueRecord(profile.guild);
    const name = guild && nonEmptyString(guild.name);
    const realm = guild && valueRecord(guild.realm);
    const realmSlug = realm && nonEmptyString(realm.slug);
    if (!name || !realmSlug) {
      reportFailure(options.onFailure, {
        callKind: "character_profile",
        failureKind: "unexpected_shape"
      });
      throw createBlizzardError({ kind: "schema_drift" });
    }

    return getGuildRosterByIdentity(
      { name, region: key.region, realm: realmSlug },
      signal,
      onProfileRequest,
      waitForSlot
    );
  }

  async function getGuildRosterByIdentity(
    guild: CharacterGuild,
    signal?: AbortSignal,
    onProfileRequest?: BlizzardProfileRequestObserver,
    waitForSlot?: BlizzardSlotWait
  ): Promise<readonly BlizzardRosterCharacter[]> {
    const validGuildIdentity = validGuild(guild);
    const classNames = await playableClassNames(
      validGuildIdentity.region,
      signal,
      onProfileRequest,
      waitForSlot
    );

    return request(
      "guild_roster",
      rosterUrl(
        validGuildIdentity.region,
        validGuildIdentity.realm,
        validGuildIdentity.name
      ),
      (value) => {
        const roster = valueRecord(value);
        if (!roster || !Array.isArray(roster.members)) return null;
        // A member the key space cannot represent is skipped, not fatal: one
        // such member would otherwise abandon the entire sweep. Only a missing
        // members array is structural change.
        return roster.members
          .map((member) =>
            normalizedRosterCharacter(
              member,
              validGuildIdentity.region,
              classNames,
              validGuildIdentity
            )
          )
          .filter(
            (member): member is BlizzardRosterCharacter => member !== null
          );
      },
      signal,
      onProfileRequest,
      waitForSlot
    );
  }

  async function getAchievementFingerprint(
    key: CharacterKey,
    signal?: AbortSignal,
    onProfileRequest?: BlizzardProfileRequestObserver,
    waitForSlot?: BlizzardSlotWait,
    onRead?: FingerprintReadObserver
  ): Promise<AchievementFingerprint> {
    const validKey = validCharacterKey(key);
    const parser = options.fingerprintParser;
    if (!parser) {
      return request(
        "achievements",
        achievementsUrl(validKey),
        fingerprintFromResponse,
        signal,
        onProfileRequest,
        waitForSlot,
        readJson,
        onRead
      );
    }
    // The body is read as bytes and parsed by the parser, so the body read is
    // what the request's slot is held for, as before.
    return request(
      "achievements",
      achievementsUrl(validKey),
      (value) => value as AchievementFingerprint | null,
      signal,
      onProfileRequest,
      waitForSlot,
      async (response) => {
        const body = await response.arrayBuffer();
        // Before the call: a parse that falls back to this thread is over by
        // the time it returns.
        onRead?.parsing();
        const parsing = parser.parse(body);
        const pending = parser.pendingParses?.();
        if (pending !== undefined) onRead?.queued(pending);
        const parsed = await parsing;
        // Thrown as `response.json()` would, so both read paths fail alike.
        if (parsed === "malformed") throw new SyntaxError();
        return parsed;
      },
      onRead
    );
  }

  async function getCompletedAchievements(
    key: CharacterKey,
    signal?: AbortSignal,
    onProfileRequest?: BlizzardProfileRequestObserver,
    waitForSlot?: BlizzardSlotWait
  ): Promise<readonly CompletedAchievement[]> {
    const validKey = validCharacterKey(key);
    return request(
      "achievements",
      achievementsUrl(validKey),
      completedAchievementsFromResponse,
      signal,
      onProfileRequest,
      waitForSlot
    );
  }

  return {
    getGuildRoster,
    getGuildRosterByIdentity,
    getAchievementFingerprint,
    getCompletedAchievements
  };
}
