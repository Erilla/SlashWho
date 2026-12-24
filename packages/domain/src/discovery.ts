import { isUpstreamFailure } from "@slashwho/upstream-http";

import { outcomeCause, type FailureCause } from "./failure-cause";

import {
  toRaiderIoUrl,
  type CharacterGuild,
  type CharacterKey
} from "./character-key";
import {
  canonicalCharacterId,
  deduplicateCharacters,
  type DiscoveredCharacter,
  type DiscoverySource
} from "./deduplicate";
import { suppressedIds, type FindSuppressed } from "./suppression";

export interface RaiderIoCharacter {
  readonly key: CharacterKey;
  readonly displayName: string;
  readonly className: string;
  readonly level: number;
  /** The character's guild as at this observation, or null when guildless. */
  readonly guild: CharacterGuild | null;
  readonly ownerId: string | null;
  readonly profileGuess: string | null;
  readonly declaredMain: CharacterKey | null;
  /** Explicit upstream tournament evidence; excluded before snapshot publication. */
  readonly isTournamentProfile?: boolean;
  /**
   * True when the upstream payload named at least one related character this
   * system cannot represent (for example a character in an unsupported region),
   * so anything derived from it is knowingly incomplete.
   */
  readonly omittedMembers?: boolean;
}

export interface RaiderIoProfile {
  readonly characters: readonly RaiderIoCharacter[];
  /** See {@link RaiderIoCharacter.omittedMembers}. */
  readonly omittedMembers?: boolean;
}

export interface RaiderIoGateway {
  getCharacter(
    key: CharacterKey,
    signal?: AbortSignal
  ): Promise<RaiderIoCharacter>;
  getClaimedCharacters(
    ownerId: string,
    signal?: AbortSignal
  ): Promise<RaiderIoProfile>;
  resolveProfileGuess(
    value: string,
    signal?: AbortSignal
  ): Promise<RaiderIoProfile | null>;
}

/**
 * Guild reads that ended without a guild because Raider.IO failed, after the
 * one retry a timeout or 5xx earns. Neither a guildless answer nor a read the
 * request cap never allowed counts: this measures upstream loss only.
 */
type GuildReadsDropped = { guildReadsDropped: number };

export type DiscoveryOutcome =
  | ({
      kind: "snapshot";
      state: "complete";
      characters: readonly DiscoveredCharacter[];
    } & GuildReadsDropped)
  | ({
      kind: "snapshot";
      state: "partial";
      limitationCode: "privacy_hidden" | "request_cap" | "unsupported_member";
      /** Privacy-hidden ownership was observed even when another limitation won. */
      privacyHiddenObserved?: true;
      /**
       * Transient exclusions for subsequent discovery stages. The only place
       * they may be stored is the fingerprint sweep cursor, so continuation
       * cycles can apply them; only `getResumeState` reads them back. Never
       * log or return them.
       */
      excludedTournamentCharacterIds?: readonly string[];
      characters: readonly DiscoveredCharacter[];
    } & GuildReadsDropped)
  | {
      kind: "failure";
      code:
        | "character_not_found"
        | "upstream_unavailable"
        | "upstream_schema_changed";
      retryable: boolean;
      retryAfterMs?: number;
      /**
       * Why a read failed, where a thrown value caused it (#882): absent on
       * a failure the discovery decided itself, and on `character_not_found`,
       * which is an answer rather than a fault.
       */
      failure?: FailureCause["failure"];
      status?: FailureCause["status"];
      cause?: unknown;
    };

export type DiscoverCharacterOptions = {
  requestCap: number;
  findSuppressed: FindSuppressed;
  /**
   * Characters already observed in current stored snapshots as declaring this
   * root their main. They are authoritative relationship evidence just like a
   * forward declared-main edge, and are admitted without another upstream read.
   */
  knownReverseDeclaredCharacters?: readonly DiscoveredCharacter[];
  /**
   * The root response already read at queue admission. It still spends one
   * request from the sweep budget, but lets the worker consume that exact
   * observation instead of immediately asking Raider.IO for it again.
   */
  rootCharacter?: RaiderIoCharacter;
  signal?: AbortSignal;
};

type PendingCharacter = {
  key: CharacterKey;
  source: "input" | "declared_main";
};

const budgetExhausted = Symbol("budget_exhausted");

function isCharacterKey(value: unknown): value is CharacterKey {
  if (typeof value !== "object" || value === null) return false;

  return (
    "region" in value &&
    typeof value.region === "string" &&
    "realm" in value &&
    typeof value.realm === "string" &&
    "name" in value &&
    typeof value.name === "string"
  );
}

function isRaiderIoCharacter(value: unknown): value is RaiderIoCharacter {
  if (typeof value !== "object" || value === null) return false;

  return (
    "key" in value &&
    isCharacterKey(value.key) &&
    "displayName" in value &&
    typeof value.displayName === "string" &&
    "className" in value &&
    typeof value.className === "string" &&
    "level" in value &&
    typeof value.level === "number" &&
    (!("isTournamentProfile" in value) ||
      value.isTournamentProfile === undefined ||
      typeof value.isTournamentProfile === "boolean") &&
    "ownerId" in value &&
    (typeof value.ownerId === "string" || value.ownerId === null) &&
    "profileGuess" in value &&
    (typeof value.profileGuess === "string" || value.profileGuess === null) &&
    "declaredMain" in value &&
    (isCharacterKey(value.declaredMain) || value.declaredMain === null)
  );
}

function isCharacterList(
  value: unknown
): value is readonly RaiderIoCharacter[] {
  return Array.isArray(value) && value.every(isRaiderIoCharacter);
}

function isRaiderIoProfile(value: unknown): value is RaiderIoProfile {
  return (
    typeof value === "object" &&
    value !== null &&
    "characters" in value &&
    isCharacterList(value.characters)
  );
}

function schemaChanged(): { kind: "schema_drift" } {
  return { kind: "schema_drift" };
}

function compareCharacterKeys(
  left: DiscoveredCharacter,
  right: DiscoveredCharacter
): number {
  return (
    left.key.region.localeCompare(right.key.region) ||
    left.key.realm.localeCompare(right.key.realm) ||
    left.key.name.localeCompare(right.key.name)
  );
}

function discoveredCharacter(
  character: RaiderIoCharacter,
  source: DiscoverySource
): DiscoveredCharacter {
  return {
    key: character.key,
    displayName: character.displayName,
    className: character.className,
    level: character.level,
    guild: character.guild,
    raiderIoUrl: toRaiderIoUrl(character.key),
    source
  };
}

/**
 * Whether a failed guild read is worth one more attempt. A read the client
 * abandons is still completed by Raider.IO and cached at Cloudflare, so the
 * retry is usually answered from that cache (#656). That holds for a timeout, a
 * network error and a 5xx. A 429, or any answer carrying Retry-After, is the
 * upstream asking us to wait; a 403, 404 or schema drift will not change.
 */
function isRetryableGuildReadFailure(error: unknown): boolean {
  if (!isUpstreamFailure(error) || error.kind !== "transient") return false;
  if (error.retryAfterMs !== undefined) return false;
  return (
    error.status === undefined || (error.status >= 500 && error.status < 600)
  );
}

function failureOutcome(error: unknown): DiscoveryOutcome {
  const failure = isUpstreamFailure(error) ? error : undefined;
  const kind = failure?.kind;

  if (kind === "not_found") {
    return { kind: "failure", code: "character_not_found", retryable: false };
  }
  if (kind === "schema_drift") {
    return {
      kind: "failure",
      code: "upstream_schema_changed",
      retryable: false,
      ...outcomeCause(error)
    };
  }
  const retryAfterMs =
    failure?.kind === "transient" &&
    failure.retryAfterMs !== undefined &&
    Number.isFinite(failure.retryAfterMs) &&
    failure.retryAfterMs >= 0
      ? failure.retryAfterMs
      : undefined;
  return {
    kind: "failure",
    code: "upstream_unavailable",
    retryable: true,
    ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
    ...outcomeCause(error)
  };
}

// Matches the evidence run's Raider.IO ranking concurrency. Four uncached reads
// in flight were no slower per call than serial reads, with no 429s
// (docs/research/2026-09-27-issue-656-raiderio-guild-reads.md).
const GUILD_READ_CONCURRENCY = 4;

export async function discoverCharacter(
  root: CharacterKey,
  gateway: RaiderIoGateway,
  options: DiscoverCharacterOptions
): Promise<DiscoveryOutcome> {
  let budget = Number.isFinite(options.requestCap)
    ? Math.max(0, Math.floor(options.requestCap))
    : 0;
  let capped = false;
  let privacyHidden = false;
  let omittedMembers = false;
  const visitedCharacters = new Set<string>();
  const tournamentCharacters = new Set<string>();
  const visitedOwners = new Set<string>();
  const pendingCharacters: PendingCharacter[] = [
    { key: root, source: "input" }
  ];
  const inspectedCharacters: RaiderIoCharacter[] = [];
  const guildKnownCharacterIds = new Set<string>();
  const observations: DiscoveredCharacter[] = [];

  function throwIfAborted(): void {
    options.signal?.throwIfAborted();
  }

  async function request<T>(
    operation: () => Promise<T>
  ): Promise<T | typeof budgetExhausted> {
    if (budget === 0) {
      capped = true;
      return budgetExhausted;
    }
    budget -= 1;
    return operation();
  }

  // A guild is display data, not a relationship. Running out of budget while
  // reading one leaves that name without a guild, but it must not set `capped`:
  // the discovered set is complete either way, and marking the snapshot partial
  // would overstate a limitation the reader can see no trace of.
  async function optionalRequest<T>(
    operation: () => Promise<T>
  ): Promise<T | typeof budgetExhausted> {
    if (budget === 0) return budgetExhausted;
    budget -= 1;
    return operation();
  }

  async function isSuppressed(key: CharacterKey): Promise<boolean> {
    return (await suppressedIds(options.findSuppressed, [key])).size > 0;
  }

  async function recordRelated(
    profile: RaiderIoProfile,
    source: "claimed" | "profile_guess"
  ): Promise<void> {
    if (profile.omittedMembers) omittedMembers = true;
    throwIfAborted();
    const related: RaiderIoCharacter[] = [];
    for (const character of profile.characters) {
      if (character.omittedMembers) omittedMembers = true;
      if (character.isTournamentProfile === true) {
        tournamentCharacters.add(canonicalCharacterId(character.key));
        omittedMembers = true;
        continue;
      }
      related.push(character);
    }
    const suppressed = await suppressedIds(
      options.findSuppressed,
      related.map((character) => character.key)
    );
    throwIfAborted();
    for (const character of related) {
      if (!suppressed.has(canonicalCharacterId(character.key))) {
        observations.push(discoveredCharacter(character, source));
      }
    }
  }

  try {
    // Suppression can land between reservation and execution. Discovering a
    // suppressed root would otherwise publish a snapshot with no root row, which
    // no read can ever anchor and no retry can ever repair.
    if (await isSuppressed(root)) {
      return { kind: "failure", code: "character_not_found", retryable: false };
    }

    while (pendingCharacters.length > 0) {
      throwIfAborted();
      const pending = pendingCharacters.shift()!;
      const id = canonicalCharacterId(pending.key);
      if (visitedCharacters.has(id) || (await isSuppressed(pending.key))) {
        continue;
      }
      visitedCharacters.add(id);

      const character = await request(() =>
        pending.source === "input" && options.rootCharacter
          ? Promise.resolve(options.rootCharacter)
          : gateway.getCharacter(pending.key, options.signal)
      );
      throwIfAborted();
      if (character === budgetExhausted) break;
      if (!isRaiderIoCharacter(character)) throw schemaChanged();
      if (character.omittedMembers) omittedMembers = true;
      if (character.isTournamentProfile === true) {
        if (pending.source === "input") {
          return {
            kind: "failure",
            code: "character_not_found",
            retryable: false
          };
        }
        tournamentCharacters.add(canonicalCharacterId(character.key));
        omittedMembers = true;
        continue;
      }

      observations.push(discoveredCharacter(character, pending.source));
      inspectedCharacters.push(character);
      // This payload is the character's own, so its guild, null included, is
      // already the answer the guild pass would read for.
      guildKnownCharacterIds.add(canonicalCharacterId(character.key));
      if (character.declaredMain) {
        pendingCharacters.push({
          key: character.declaredMain,
          source: "declared_main"
        });
      }
    }

    for (const character of inspectedCharacters) {
      if (character.ownerId) {
        if (visitedOwners.has(character.ownerId)) continue;
        visitedOwners.add(character.ownerId);
        const claimed = await request(() =>
          gateway.getClaimedCharacters(character.ownerId!, options.signal)
        );
        throwIfAborted();
        if (claimed === budgetExhausted) break;
        if (!isRaiderIoProfile(claimed)) throw schemaChanged();
        await recordRelated(claimed, "claimed");
        continue;
      }

      privacyHidden = true;
      const guesses = new Set(
        [character.profileGuess, character.key.name].filter(
          (guess): guess is string => guess !== null
        )
      );
      for (const guess of guesses) {
        const profile = await request(() =>
          gateway.resolveProfileGuess(guess, options.signal)
        );
        throwIfAborted();
        if (profile === budgetExhausted) break;
        if (profile === null) continue;
        if (!isRaiderIoProfile(profile)) throw schemaChanged();
        await recordRelated(profile, "profile_guess");
      }
      if (capped) break;
    }

    const reverseDeclared = options.knownReverseDeclaredCharacters ?? [];
    throwIfAborted();
    const suppressed = await suppressedIds(
      options.findSuppressed,
      reverseDeclared.map((character) => character.key)
    );
    for (const character of reverseDeclared) {
      if (!suppressed.has(canonicalCharacterId(character.key))) {
        observations.push({ ...character, source: "declared_main" });
        guildKnownCharacterIds.add(canonicalCharacterId(character.key));
      }
    }
  } catch (error) {
    if (options.signal?.aborted) throw options.signal.reason;
    return failureOutcome(error);
  }

  const primary = observations.filter(
    (character) =>
      character.source === "input" || character.source === "declared_main"
  );
  const related = observations
    .filter(
      (character) =>
        character.source === "claimed" || character.source === "profile_guess"
    )
    .sort(compareCharacterKeys);
  // A later, less informative observation must not reintroduce a known
  // tournament character (including one already observed through another path).
  const characters = deduplicateCharacters([...primary, ...related]).filter(
    (character) =>
      !tournamentCharacters.has(canonicalCharacterId(character.key))
  );

  // The profile-list payload carries no guild, so a character discovered only
  // through an owner's claims has none. Reading it needs that character's own
  // payload, spent from whatever budget the relationship sweep left behind and
  // only after deduplication, so no request is wasted on a character the
  // snapshot will not carry.
  //
  // An upstream failure here costs one guild, never the snapshot. A timeout or
  // 5xx is retried once, charged to the same budget, and whatever is still lost
  // is counted so the run records it.
  //
  // The reads run a few at a time, so the sweep waits on its slowest read
  // rather than the sum of them. Budget is reserved synchronously inside
  // `optionalRequest`, so concurrent reads, and their retries, cannot overspend
  // the cap. Near the cap a retry can lose the last request to another
  // worker's first read; that guild was still lost to an upstream failure, so
  // it counts as dropped, and only which guild loses depends on timing.
  let guildReadsDropped = 0;
  async function readGuild(
    observed: DiscoveredCharacter
  ): Promise<DiscoveredCharacter> {
    for (let attempt = 1; ; attempt += 1) {
      try {
        const detailed = await optionalRequest(() =>
          gateway.getCharacter(observed.key, options.signal)
        );
        throwIfAborted();
        // Only a retry can meet an exhausted budget unread here: the first
        // attempt found none and was never made, which is not upstream loss.
        if (detailed === budgetExhausted) {
          if (attempt > 1) guildReadsDropped += 1;
          return observed;
        }
        if (isRaiderIoCharacter(detailed)) {
          return { ...observed, guild: detailed.guild };
        }
        guildReadsDropped += 1;
        return observed;
      } catch (error) {
        if (options.signal?.aborted) throw options.signal.reason;
        if (attempt === 1 && isRetryableGuildReadFailure(error)) continue;
        guildReadsDropped += 1;
        return observed;
      }
    }
  }

  const withGuilds: DiscoveredCharacter[] = [...characters];
  const guildReads = characters.flatMap((observed, index) =>
    observed.guild !== null ||
    guildKnownCharacterIds.has(canonicalCharacterId(observed.key))
      ? []
      : [index]
  );
  let nextGuildRead = 0;
  async function readGuilds(): Promise<void> {
    while (nextGuildRead < guildReads.length) {
      throwIfAborted();
      const index = guildReads[nextGuildRead++]!;
      withGuilds[index] = await readGuild(characters[index]!);
    }
  }
  await Promise.all(
    Array.from(
      { length: Math.min(GUILD_READ_CONCURRENCY, guildReads.length) },
      readGuilds
    )
  );

  // A snapshot is anchored to its root character. Without a root observation the
  // repository write cannot complete, so refuse rather than publishing a snapshot
  // that is guaranteed to roll back and burn every retry.
  const rootId = canonicalCharacterId(root);
  if (!characters.some((item) => canonicalCharacterId(item.key) === rootId)) {
    return capped
      ? { kind: "failure", code: "upstream_unavailable", retryable: true }
      : { kind: "failure", code: "character_not_found", retryable: false };
  }

  if (capped) {
    return {
      kind: "snapshot",
      state: "partial",
      limitationCode: "request_cap",
      ...(privacyHidden ? { privacyHiddenObserved: true as const } : {}),
      ...(tournamentCharacters.size > 0
        ? { excludedTournamentCharacterIds: [...tournamentCharacters] }
        : {}),
      characters: withGuilds,
      guildReadsDropped
    };
  }
  if (privacyHidden) {
    return {
      kind: "snapshot",
      state: "partial",
      limitationCode: "privacy_hidden",
      ...(tournamentCharacters.size > 0
        ? { excludedTournamentCharacterIds: [...tournamentCharacters] }
        : {}),
      characters: withGuilds,
      guildReadsDropped
    };
  }
  if (omittedMembers) {
    return {
      kind: "snapshot",
      state: "partial",
      limitationCode: "unsupported_member",
      ...(tournamentCharacters.size > 0
        ? { excludedTournamentCharacterIds: [...tournamentCharacters] }
        : {}),
      characters: withGuilds,
      guildReadsDropped
    };
  }
  return {
    kind: "snapshot",
    state: "complete",
    characters: withGuilds,
    guildReadsDropped
  };
}
