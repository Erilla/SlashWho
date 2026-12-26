import type { CharacterGuild, CharacterKey } from "@slashwho/domain";

export type AchievementFingerprint = ReadonlyMap<number, number>;

export type CompletedAchievement = Readonly<{
  achievementId: string;
  completedAt: string;
}>;

export type BlizzardRosterCharacter = Readonly<{
  key: CharacterKey;
  displayName: string;
  className: string;
  level: number;
  /**
   * The guild whose roster named this member; the same for every member.
   * Nullable to match how a guild is carried everywhere else: absent is an
   * ordinary state, never a reason to fail a sweep.
   */
  guild: CharacterGuild | null;
}>;

/** Called immediately before a request to the Blizzard profile API. */
export type BlizzardProfileRequestObserver = () => Promise<void> | void;

/**
 * Wraps a request's wait for a slot in the client's request limiter, so a
 * caller timing the request can tell queueing apart from Blizzard's latency.
 * It must return what `wait` resolves to. Not called when the client has no
 * limits.
 */
export type BlizzardSlotWait = <R>(wait: () => Promise<R>) => Promise<R>;

/**
 * Told as each request of a fingerprint read reaches its next stage (#718), so
 * a caller can time Blizzard's answer, the body and the parse apart by its own
 * clock. A request is `sent` once it holds its limiter slot and `settled` just
 * before giving it up, so the stages between them fill the slot exactly.
 *
 * A request that fails settles from the stage it reached, and one never sent
 * settles alone. A read sent again after a refused token (#1023) goes through
 * the stages twice. One given up on, cancelled or out of time, can still
 * report `parsing` and `queued` after it settled, when its body turns up late.
 */
export type FingerprintReadObserver = Readonly<{
  sent(): void;
  /** The headers of a successful answer are in; the body is still to come. */
  received(): void;
  /**
   * The body is in and about to be parsed. Reported only by a client with a
   * `fingerprintParser`; without one the body stage includes the parse.
   */
  parsing(): void;
  /** What the parser's threads then owed, this parse included if one took it. */
  queued(pendingParses: number): void;
  settled(): void;
}>;

export interface BlizzardGateway {
  getGuildRoster(
    root: CharacterKey,
    signal?: AbortSignal,
    onProfileRequest?: BlizzardProfileRequestObserver,
    waitForSlot?: BlizzardSlotWait
  ): Promise<readonly BlizzardRosterCharacter[]>;
  /** Reads a roster from a previously observed public guild identity. */
  getGuildRosterByIdentity(
    guild: CharacterGuild,
    signal?: AbortSignal,
    onProfileRequest?: BlizzardProfileRequestObserver,
    waitForSlot?: BlizzardSlotWait
  ): Promise<readonly BlizzardRosterCharacter[]>;
  getAchievementFingerprint(
    key: CharacterKey,
    signal?: AbortSignal,
    onProfileRequest?: BlizzardProfileRequestObserver,
    waitForSlot?: BlizzardSlotWait,
    onRead?: FingerprintReadObserver
  ): Promise<AchievementFingerprint>;
  getCompletedAchievements(
    key: CharacterKey,
    signal?: AbortSignal,
    onProfileRequest?: BlizzardProfileRequestObserver,
    waitForSlot?: BlizzardSlotWait
  ): Promise<readonly CompletedAchievement[]>;
}
