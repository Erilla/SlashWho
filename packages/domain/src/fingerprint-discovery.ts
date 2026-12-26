import { isUpstreamFailure } from "@slashwho/upstream-http";

import {
  failureCause,
  outcomeCause,
  type SweepFailureKind,
  type UpstreamStatusClass
} from "./failure-cause";

import {
  isValidGuild,
  toRaiderIoUrl,
  type CharacterGuild,
  type CharacterKey
} from "./character-key";
import { canonicalCharacterId, type DiscoveredCharacter } from "./deduplicate";
import { suppressedIds, type FindSuppressed } from "./suppression";

const mandatoryMinimumCommon = 200;
const mandatoryMinimumIdenticalPercent = 20;
const budgetExhausted = Symbol("budget_exhausted");

/**
 * Candidates whose suppression is checked in one read, just before the first of
 * them is swept (#841). Larger batches save reads but let a removal wait longer
 * before the sweep stops fetching that character: at 20 it is about a second.
 */
const SUPPRESSION_BATCH = 20;

export type FingerprintCandidate = Readonly<{
  key: CharacterKey;
  displayName: string;
  className: string;
  level: number;
  /**
   * The guild whose roster named this candidate. Optional because isCandidate
   * does not require it: a gateway that names no guild costs one guild, not the
   * sweep.
   */
  guild?: CharacterGuild | null;
}>;

export interface FingerprintGateway {
  getGuildRoster(
    root: CharacterKey,
    signal?: AbortSignal
  ): Promise<readonly FingerprintCandidate[]>;
  /**
   * Reads a guild selected by public historical raid evidence. It is separate
   * from `getGuildRoster` because no character-profile lookup should be needed
   * to rediscover a historical guild's current roster.
   */
  getGuildRosterByIdentity(
    guild: CharacterGuild,
    signal?: AbortSignal
  ): Promise<readonly FingerprintCandidate[]>;
  /**
   * `readsAhead` is the most candidate reads the sweep may still make, this one
   * included, so a gateway that reserves budget in blocks reserves no more than
   * the sweep can use. Absent for a read outside the candidate loop.
   */
  getAchievementFingerprint(
    key: CharacterKey,
    signal?: AbortSignal,
    readsAhead?: number
  ): Promise<ReadonlyMap<number, number>>;
  /**
   * Whether the budget is sure to cover the root's reads and this many
   * historical rosters, retries included, whatever order they spend it in.
   * When it is not, the sweep makes them one at a time, so that a later read
   * can never take a request an earlier one needs. Absent means it is.
   */
  coversSetup?(historicalGuilds: number): boolean;
}

export type FingerprintSweepOutcome =
  | {
      kind: "matched";
      characters: readonly DiscoveredCharacter[];
      requestsUsed: number;
      /** The root's own roster or profile answered not found, so nothing was
       * read to match against. Such a match proves no absence. */
      unreadRoot?: true;
      /** Historical guilds skipped because their roster answered not found, or
       * because they could not be asked for. */
      skippedHistoricalGuilds?: number;
    }
  | {
      kind: "capped";
      characters: readonly DiscoveredCharacter[];
      requestsUsed: number;
      /**
       * Absent when the budget ended before any candidate was swept: the
       * roster and root-fingerprint fetches both cap out ahead of the loop.
       * A capped outcome with no cursor must leave a stored cursor unchanged.
       */
      resumeAfter?: string;
      /**
       * Historical guilds skipped, as for `matched`. A chain's seal must not
       * retract links a capped cycle's skip never read.
       */
      skippedHistoricalGuilds?: number;
      /**
       * Why the candidate read after `resumeAfter` failed, when that is what
       * ended the sweep rather than its budget (#798). Always beside a
       * `resumeAfter`: a sweep that kept nothing is a `failure`.
       */
      readFailure?: Readonly<{
        failure: SweepFailureKind;
        status: UpstreamStatusClass;
      }>;
    }
  | {
      kind: "failure";
      code: "upstream_unavailable" | "upstream_schema_changed";
      retryable: boolean;
      retryAfterMs?: number;
      /** Why the sweep failed, as a closed kind (#882). */
      failure: SweepFailureKind;
      /** The upstream HTTP status class, when the upstream answered at all. */
      status: UpstreamStatusClass;
      /**
       * The thrown value, kept only for a `non_upstream` failure so the caller
       * can name it with its own bounded error fields. Never logged as is.
       */
      cause?: unknown;
    };

export type DiscoverFingerprintMatchesOptions = {
  requestCap: number;
  minimumCommon: number;
  minimumIdenticalPercent: number;
  findSuppressed: FindSuppressed;
  signal?: AbortSignal;
  /**
   * Canonical id of the last candidate a previous cycle swept. Resumption is
   * strictly greater than this, so a candidate is never swept twice.
   */
  resumeAfter?: string;
  /**
   * Region-qualified public report guilds from the snapshot that began this
   * sweep. The caller freezes this list before a continuation can amend the
   * snapshot, which keeps this a one-hop traversal.
   */
  historicalGuilds?: readonly CharacterGuild[];
  /**
   * How many candidate reads the sweep keeps outstanding at once. Defaults to
   * one, a serial sweep. This only lets the sweep offer reads concurrently: the
   * process-wide concurrency and rate limits belong on the gateway's client,
   * which every caller of the same credentials shares.
   */
  readConcurrency?: number;
  /**
   * Called once every read made before the candidates has settled, however
   * they ended. For measuring only.
   */
  onSetupSettled?: () => void;
  /**
   * How many candidates this sweep has to read, once its rosters are read, and
   * how many of them are past the cursor it ends with. Called when they are
   * listed, with every one still remaining, and again if the sweep succeeds.
   * Never called by a sweep that ended before listing any. For measuring only.
   */
  onCandidates?: (count: { eligible: number; remaining: number }) => void;
  /** How long to wait before a failed read's one retry. Jittered by default. */
  retryDelayMs?: () => number;
};

type CandidateResult =
  | { kind: "skipped" }
  | { kind: "swept"; id: string; match?: DiscoveredCharacter }
  | { kind: "unread"; id: string };

/** One read the sweep needs before it can compare any candidate. */
type SetupRead = {
  read: () => Promise<unknown>;
  /** Keeps the answer, or throws if it is not one. Called in list order. */
  accept: (value: unknown) => void;
  historical?: boolean;
};

type SetupResult =
  | { kind: "read"; value: unknown }
  | { kind: "exhausted" }
  | { kind: "failed"; error: unknown };

function readConcurrency(value: number | undefined): number {
  return value !== undefined && Number.isInteger(value) && value >= 1
    ? value
    : 1;
}

function isNotFound(error: unknown): boolean {
  return isUpstreamFailure(error) && error.kind === "not_found";
}

/** Whether a gateway refused a request because the sweep's budget is spent. */
export function isFingerprintCapReached(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "kind" in error &&
    error.kind === "fingerprint_cap_reached"
  );
}

/** Whether the upstream asked us to back off, by status or by `Retry-After`. */
function isThrottled(error: unknown): boolean {
  return (
    isUpstreamFailure(error) &&
    error.kind === "transient" &&
    (error.status === 429 || error.retryAfterMs !== undefined)
  );
}

function isWorthRetrying(error: unknown): boolean {
  return (
    isUpstreamFailure(error) &&
    error.kind === "transient" &&
    !isThrottled(error)
  );
}

function defaultRetryDelayMs(): number {
  return 250 + Math.random() * 500;
}

/** Waits, or rejects with the signal's reason as soon as it aborts. */
async function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal!.reason as Error);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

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

function isCandidate(value: unknown): value is FingerprintCandidate {
  if (typeof value !== "object" || value === null) return false;

  return (
    "key" in value &&
    isCharacterKey(value.key) &&
    "displayName" in value &&
    typeof value.displayName === "string" &&
    "className" in value &&
    typeof value.className === "string" &&
    "level" in value &&
    typeof value.level === "number"
  );
}

function isCandidateList(
  value: unknown
): value is readonly FingerprintCandidate[] {
  return Array.isArray(value) && value.every(isCandidate);
}

function isFingerprint(value: unknown): value is ReadonlyMap<number, number> {
  return (
    value instanceof Map &&
    [...value].every(
      ([achievementId, timestamp]) =>
        typeof achievementId === "number" &&
        Number.isFinite(achievementId) &&
        typeof timestamp === "number" &&
        Number.isFinite(timestamp)
    )
  );
}

function compareCandidates(
  left: FingerprintCandidate,
  right: FingerprintCandidate
): number {
  return canonicalCharacterId(left.key).localeCompare(
    canonicalCharacterId(right.key)
  );
}

function canonicalGuildId(guild: CharacterGuild): string {
  return `${guild.region}/${guild.realm}/${guild.name}`;
}

function compareGuilds(left: CharacterGuild, right: CharacterGuild): number {
  return canonicalGuildId(left).localeCompare(canonicalGuildId(right));
}

function uniqueGuilds(
  guilds: readonly CharacterGuild[]
): readonly CharacterGuild[] {
  const byId = new Map<string, CharacterGuild>();
  for (const guild of [...guilds].sort(compareGuilds)) {
    const id = canonicalGuildId(guild);
    if (!byId.has(id)) byId.set(id, guild);
  }
  return [...byId.values()];
}

function fingerprintMatches(
  root: ReadonlyMap<number, number>,
  candidate: ReadonlyMap<number, number>,
  options: DiscoverFingerprintMatchesOptions
): boolean {
  let common = 0;
  let identical = 0;

  for (const [achievementId, timestamp] of root) {
    const candidateTimestamp = candidate.get(achievementId);
    if (candidateTimestamp === undefined) continue;

    common += 1;
    if (candidateTimestamp === timestamp) identical += 1;
  }

  const identicalPercent = common === 0 ? 0 : (identical / common) * 100;
  return (
    common >= Math.max(mandatoryMinimumCommon, options.minimumCommon) &&
    identicalPercent >=
      Math.max(
        mandatoryMinimumIdenticalPercent,
        options.minimumIdenticalPercent
      )
  );
}

function discoveredCharacter(
  candidate: FingerprintCandidate
): DiscoveredCharacter {
  return {
    key: candidate.key,
    displayName: candidate.displayName,
    className: candidate.className,
    level: candidate.level,
    // The sweep reads exactly one roster, the root's own, so every candidate is
    // in that guild by construction. The guild is already read to build the
    // roster URL, so carrying it costs no request. It is coalesced rather than
    // required by isCandidate: a gateway that names no guild should cost this
    // one guild, not abandon the sweep as structural change.
    guild: candidate.guild ?? null,
    raiderIoUrl: toRaiderIoUrl(candidate.key),
    source: "fingerprint"
  };
}

function failureOutcome(error: unknown): FingerprintSweepOutcome {
  const cause = failureCause(error);

  if (cause.failure === "schema_drift") {
    return {
      kind: "failure",
      code: "upstream_schema_changed",
      retryable: false,
      ...cause
    };
  }

  const retryAfterMs =
    isUpstreamFailure(error) &&
    error.kind === "transient" &&
    error.retryAfterMs !== undefined &&
    Number.isFinite(error.retryAfterMs) &&
    error.retryAfterMs >= 0
      ? error.retryAfterMs
      : undefined;

  return {
    kind: "failure",
    code: "upstream_unavailable",
    retryable: true,
    ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
    ...outcomeCause(error)
  };
}

export async function discoverFingerprintMatches(
  root: CharacterKey,
  gateway: FingerprintGateway,
  options: DiscoverFingerprintMatchesOptions
): Promise<FingerprintSweepOutcome> {
  let remainingRequests = Number.isFinite(options.requestCap)
    ? Math.max(0, Math.floor(options.requestCap))
    : 0;
  let requestsUsed = 0;
  let capped = false;
  let matches: DiscoveredCharacter[] = [];
  let lastSweptId: string | undefined;
  let skippedHistoricalGuilds = 0;
  let readFailure: ReturnType<typeof failureCause> | undefined;

  function throwIfAborted(): void {
    options.signal?.throwIfAborted();
  }

  async function request<T>(
    operation: () => Promise<T>
  ): Promise<T | typeof budgetExhausted> {
    throwIfAborted();
    if (remainingRequests === 0) {
      capped = true;
      return budgetExhausted;
    }

    remainingRequests -= 1;
    requestsUsed += 1;
    const result = await operation();
    throwIfAborted();
    return result;
  }

  /**
   * A request whose transient failure is retried once (#798). The retry is a
   * request like any other, so it is counted here and reserved by the gateway.
   * One the budget has no room for leaves the original failure standing: a
   * sweep that kept nothing must fail rather than cap without a cursor.
   */
  async function read<T>(
    operation: () => Promise<T>,
    mayRetry: () => boolean = () => true
  ): Promise<T | typeof budgetExhausted> {
    try {
      return await request(operation);
    } catch (error) {
      if (!isWorthRetrying(error) || !mayRetry()) throw error;
      await abortableDelay(
        (options.retryDelayMs ?? defaultRetryDelayMs)(),
        options.signal
      );
      if (!mayRetry()) throw error;

      let retried: T | typeof budgetExhausted;
      try {
        retried = await request(operation);
      } catch (retryError) {
        if (!isFingerprintCapReached(retryError)) throw retryError;
        // Refused before anything was spent.
        requestsUsed -= 1;
        throw error;
      }
      if (retried === budgetExhausted) throw error;
      return retried;
    }
  }

  /**
   * Makes the setup reads together (#839), up to the sweep's read concurrency,
   * and returns once every one it started has settled. It decides nothing:
   * the caller takes the results in list order, so the outcome is a serial
   * sweep's whichever read answered first. Once a read has ended the sweep no
   * more are started, and one after it is not retried.
   */
  async function readSetup(
    reads: readonly SetupRead[]
  ): Promise<readonly (SetupResult | undefined)[]> {
    const results: (SetupResult | undefined)[] = [];
    let endedAt = Infinity;
    let throttled = false;
    let next = 0;

    async function readNext(): Promise<void> {
      while (next < reads.length && endedAt === Infinity) {
        const index = next;
        next += 1;
        const { read: operation, historical } = reads[index]!;
        try {
          const value = await read(
            operation,
            () => !throttled && index < endedAt
          );
          if (value !== budgetExhausted) {
            results[index] = { kind: "read", value };
            continue;
          }
          results[index] = { kind: "exhausted" };
        } catch (error) {
          results[index] = { kind: "failed", error };
          if (historical && isNotFound(error)) continue;
          throttled ||= isThrottled(error);
        }
        endedAt = Math.min(endedAt, index);
      }
    }

    // Each read may be retried once, and the budget must have room for that.
    const covered =
      remainingRequests >= reads.length * 2 &&
      (gateway.coversSetup?.(reads.length - 2) ?? true);
    const concurrency = covered ? readConcurrency(options.readConcurrency) : 1;
    await Promise.all(
      Array.from({ length: Math.min(concurrency, reads.length) }, readNext)
    );
    return results;
  }

  try {
    const knownGuilds = uniqueGuilds(options.historicalGuilds ?? []);
    // The gateway refuses a guild it cannot address as our own fault, which
    // would fail every run of this root. It is as unreadable as one that no
    // longer exists, so it is skipped and counted the same way (#1039).
    const historicalGuilds = knownGuilds.filter(isValidGuild);
    skippedHistoricalGuilds = knownGuilds.length - historicalGuilds.length;
    const rosterCandidates: FingerprintCandidate[] = [];
    let rootFingerprint: ReadonlyMap<number, number> = new Map();
    // In the order a serial sweep makes them, which is also the order their
    // answers are taken in below.
    const setupReads: SetupRead[] = [
      {
        read: () => gateway.getGuildRoster(root, options.signal),
        accept(roster) {
          if (!isCandidateList(roster)) throw { kind: "schema_drift" };
          rosterCandidates.push(...roster);
        }
      },
      {
        read: () => gateway.getAchievementFingerprint(root, options.signal),
        accept(fingerprint) {
          if (!isFingerprint(fingerprint)) throw { kind: "schema_drift" };
          rootFingerprint = fingerprint;
        }
      },
      ...historicalGuilds.map((guild) => ({
        historical: true,
        read: () => gateway.getGuildRosterByIdentity(guild, options.signal),
        accept(roster: unknown) {
          if (!isCandidateList(roster)) throw { kind: "schema_drift" };
          rosterCandidates.push(
            ...roster.map((candidate) => ({
              ...candidate,
              guild: candidate.guild ?? guild
            }))
          );
        }
      }))
    ];
    const setup = await readSetup(setupReads);
    options.onSetupSettled?.();
    throwIfAborted();

    for (const [index, { accept, historical }] of setupReads.entries()) {
      // Only reads after one that ended the sweep are left unread.
      const result = setup[index]!;
      if (result.kind === "read") {
        accept(result.value);
        continue;
      }
      if (result.kind === "exhausted") {
        if (historical) break;
        return { kind: "capped", characters: [], requestsUsed };
      }
      if (isNotFound(result.error)) {
        // A guild can be renamed or disbanded after its public report. It is an
        // exhausted source, not a fault that invalidates every other guild.
        if (historical) {
          skippedHistoricalGuilds += 1;
          continue;
        }
        // Blizzard holds no current profile for plenty of characters Raider.IO
        // knows, and answers 404. That makes this root unsweepable rather than
        // the upstream broken, so report an empty sweep and let its Raider.IO
        // snapshot publish instead of stranding the run on a retry that cannot
        // succeed.
        return {
          kind: "matched",
          characters: [],
          requestsUsed,
          unreadRoot: true
        };
      }
      if (isFingerprintCapReached(result.error)) throw result.error;
      // As among candidate reads, a throttle outranks an earlier failure: the
      // next cycle must back off.
      const throttled = setup.find(
        (other) => other?.kind === "failed" && isThrottled(other.error)
      );
      throw throttled?.kind === "failed" ? throttled.error : result.error;
    }

    const rootId = canonicalCharacterId(root);
    const candidatesById = new Map<string, FingerprintCandidate>();
    for (const candidate of rosterCandidates) {
      const candidateId = canonicalCharacterId(candidate.key);
      if (!candidatesById.has(candidateId)) {
        candidatesById.set(candidateId, candidate);
      }
    }
    const sorted = [...candidatesById.values()].sort(compareCandidates);
    const candidates = options.resumeAfter
      ? sorted.filter(
          (item) =>
            canonicalCharacterId(item.key).localeCompare(options.resumeAfter!) >
            0
        )
      : sorted;
    const seen = new Set<string>();
    const eligible: { candidate: FingerprintCandidate; id: string }[] = [];
    for (const candidate of candidates) {
      const candidateId = canonicalCharacterId(candidate.key);
      if (
        candidateId === rootId ||
        seen.has(candidateId) ||
        candidate.key.region !== root.region
      ) {
        continue;
      }
      seen.add(candidateId);
      eligible.push({ candidate, id: candidateId });
    }
    options.onCandidates?.({
      eligible: eligible.length,
      remaining: eligible.length
    });

    const verifiedRootFingerprint = rootFingerprint;
    const concurrency = readConcurrency(options.readConcurrency);
    // One entry per eligible candidate, filled as each settles. Reads complete
    // out of order, so results are only folded into the outcome afterwards, in
    // candidate order, which keeps admission order and the cursor identical to
    // a serial sweep.
    const settled: (CandidateResult | undefined)[] = [];
    const inFlight = new Set<Promise<void>>();
    let stopped = false;
    let failure: { index: number; error: unknown } | undefined;

    let suppressedBatch: ReadonlySet<string> = new Set();
    let checkedBefore = 0;
    let dispatched = 0;

    // Checked a batch at a time before any of it is read. It stays a separate
    // check from the one made of every match once the reads are done.
    async function isSuppressedAt(index: number): Promise<boolean> {
      if (index >= checkedBefore) {
        const batch = eligible.slice(index, index + SUPPRESSION_BATCH);
        suppressedBatch = await suppressedIds(
          options.findSuppressed,
          batch.map((item) => item.candidate.key)
        );
        checkedBefore = index + batch.length;
      }
      return suppressedBatch.has(eligible[index]!.id);
    }

    function readCandidate(index: number): Promise<void> {
      const { candidate, id } = eligible[index]!;
      dispatched = index + 1;
      // `read` runs synchronously up to the gateway call, so reads reach
      // the gateway, and so reserve budget, strictly in candidate order. A
      // budget that ends mid-window therefore ends at one candidate: every
      // earlier read has its request and every later one is refused.
      return read(
        () =>
          gateway.getAchievementFingerprint(
            candidate.key,
            options.signal,
            // A retry comes after later candidates were dispatched, so it adds
            // only itself to the reads not yet made.
            eligible.length - dispatched + 1
          ),
        // Once throttled, or once an earlier candidate has failed for good, a
        // retry could not change what this sweep keeps.
        () =>
          failure === undefined ||
          (!isThrottled(failure.error) && index < failure.index)
      ).then(
        (candidateFingerprint) => {
          if (candidateFingerprint === budgetExhausted) {
            settled[index] = { kind: "unread", id };
            stopped = true;
            return;
          }
          if (!isFingerprint(candidateFingerprint)) {
            throw { kind: "schema_drift" };
          }
          settled[index] = fingerprintMatches(
            verifiedRootFingerprint,
            candidateFingerprint,
            options
          )
            ? { kind: "swept", id, match: discoveredCharacter(candidate) }
            : { kind: "swept", id };
        },
        (error: unknown) => {
          // A roster member with no readable achievement profile is ordinary,
          // not an upstream fault: the measured live sweep saw 23 of 393
          // candidates return one. Skip the candidate and keep the request it
          // already consumed.
          if (isNotFound(error)) {
            settled[index] = { kind: "swept", id };
            return;
          }
          if (isFingerprintCapReached(error)) {
            // The gateway refused the read before spending anything, and with
            // several reads outstanding more than one can be refused.
            requestsUsed -= 1;
            settled[index] = { kind: "unread", id };
            capped = true;
            stopped = true;
            return;
          }
          throw error;
        }
      );
    }

    try {
      for (let index = 0; index < eligible.length; index += 1) {
        while (inFlight.size >= concurrency && !stopped) {
          await Promise.race(inFlight);
        }
        if (stopped) break;
        throwIfAborted();

        const isSuppressed = await isSuppressedAt(index);
        throwIfAborted();
        if (stopped) break;
        if (isSuppressed) {
          settled[index] = { kind: "skipped" };
          continue;
        }

        const read = readCandidate(index)
          .catch((error: unknown) => {
            stopped = true;
            // The earliest candidate's failure wins, so the outcome does not
            // depend on which of several failing reads answered first. A
            // throttled read outranks them all: the next cycle must back off.
            const throttled = isThrottled(error);
            if (
              failure === undefined ||
              (throttled === isThrottled(failure.error)
                ? index < failure.index
                : throttled)
            ) {
              failure = { index, error };
            }
          })
          .finally(() => {
            inFlight.delete(read);
          });
        inFlight.add(read);
      }
    } finally {
      // Nothing returns while a read is still in flight: its budget write
      // would otherwise race the caller releasing the reservation.
      await Promise.allSettled([...inFlight]);
    }

    // The cursor stops at the first candidate whose read never completed, so
    // the next sweep resumes there rather than skipping it.
    let sweptThrough = 0;
    for (const [index, result] of settled.entries()) {
      if (result === undefined || result.kind === "unread") break;
      if (result.kind === "skipped") continue;
      lastSweptId = result.id;
      sweptThrough = index + 1;
      if (result.match) matches.push(result.match);
    }

    if (failure !== undefined) {
      // One failed read ends the sweep where a budget would have, keeping the
      // reads before it (#798). A sweep that kept nothing, was asked to back
      // off, or hit a fault of our own still fails, and so still backs off and
      // counts towards giving up.
      if (
        lastSweptId === undefined ||
        !isUpstreamFailure(failure.error) ||
        isThrottled(failure.error)
      ) {
        throw failure.error;
      }
      throwIfAborted();
      capped = true;
      readFailure = failureCause(failure.error);
    }

    // A removal can land while the sweep is reading, so every match is checked
    // again here, after the last read and on every path that returns one. A
    // check that fails, or an abort, fails the sweep rather than admitting an
    // unchecked match. A match dropped here was still swept: the cursor has
    // already moved past it.
    const suppressedMatches = await suppressedIds(
      options.findSuppressed,
      matches.map((match) => match.key)
    );
    throwIfAborted();
    matches = matches.filter(
      (match) => !suppressedMatches.has(canonicalCharacterId(match.key))
    );
    options.onCandidates?.({
      eligible: eligible.length,
      remaining: capped ? eligible.length - sweptThrough : 0
    });
  } catch (error) {
    if (options.signal?.aborted) throw options.signal.reason;
    if (isFingerprintCapReached(error)) {
      return {
        // Only the roster and root reads throw this, before any candidate.
        kind: "capped",
        characters: [],
        requestsUsed,
        ...(skippedHistoricalGuilds > 0 ? { skippedHistoricalGuilds } : {})
      };
    }
    return failureOutcome(error);
  }

  return capped
    ? {
        kind: "capped",
        characters: matches,
        requestsUsed,
        ...(lastSweptId === undefined ? {} : { resumeAfter: lastSweptId }),
        ...(skippedHistoricalGuilds > 0 ? { skippedHistoricalGuilds } : {}),
        ...(readFailure === undefined ? {} : { readFailure })
      }
    : {
        kind: "matched",
        characters: matches,
        requestsUsed,
        ...(skippedHistoricalGuilds > 0 ? { skippedHistoricalGuilds } : {})
      };
}
