import { evidenceRunPriority } from "@slashwho/database/evidence-priority";
import type {
  Repositories,
  DiscoveryQueue,
  EvidenceRunCredentials,
  EvidenceRunRequestOrigin
} from "@slashwho/database";
import type { CharacterKey } from "@slashwho/domain";

import { measuredRepositories } from "./measured-repositories";
import { fullEvidencePhasePlan } from "./evidence-phase-ledger";
import type { MeasurementScope } from "./measurement";
import { currentCorrelationId } from "./throttle-attribution";
import { refreshMode, type RefreshMode } from "./refresh-mode";
import {
  killTiersAreSettled,
  type SettledCollectionEvidence
} from "./settled-collection";

export type RefreshCharacterResult = Readonly<{
  mode: RefreshMode;
  /** The collection this refresh was measured against, null if never collected. */
  lastCollectedAt: Date | null;
  /** Terminal marks a rebuild forgot; 0 on an ordinary refresh. */
  clearedTiers: number;
  /** False when a light refresh settled with nothing to do. */
  queued?: boolean;
  /** Set when a `beforeReserve` gate refused the run. */
  rateLimited?: { retryAfterSeconds: number };
  /** Set when the character has been removed, so nothing was collected. */
  removed?: true;
}>;

async function lightCollectionIsSettled(options: {
  key: CharacterKey;
  at: Date;
  cooldownMs: number;
  evidence: Pick<Repositories["evidence"], "getCompleted" | "listStatus"> &
    SettledCollectionEvidence;
}): Promise<boolean> {
  const [completed, stored, terminal, status] = await Promise.all([
    options.evidence.getCompleted(options.key),
    options.evidence.storedEvidenceTiers(options.key),
    options.evidence.terminalTiers(options.key),
    options.evidence.listStatus([options.key])
  ]);
  if (
    completed === null ||
    status.some((run) =>
      ["queued", "running", "retrying"].includes(run.status)
    ) ||
    completed.run.limitationCode !== null ||
    completed.run.parseLimitationCode !== null ||
    stored.lastCleanKillScanAt === undefined ||
    new Date(stored.lastCleanKillScanAt).getTime() <
      options.at.getTime() - options.cooldownMs
  )
    return false;

  return killTiersAreSettled({
    key: options.key,
    completed,
    stored: completed.kills,
    terminal,
    settledBefore: new Date(options.at.getTime() - options.cooldownMs),
    evidence: options.evidence
  });
}

/**
 * Re-collects one character on demand, without the evidence-version bump that
 * would sweep every character at once.
 *
 * Passing `at` as the freshness cutoff leaves nothing fresh, so `reserve`
 * admits a run for this character alone. The shared freshness window is
 * untouched, and a collection already in flight is joined rather than
 * duplicated — `reserve` returns it as `active`.
 */
export async function refreshCharacter(options: {
  key: CharacterKey;
  /**
   * Which of the three callers this is: the reader's refresh control, an
   * operator's rebuild, or a historic alias edit. Passed in because nothing
   * here can tell them apart -- an alias edit is an ordinary refresh with no
   * cooldown.
   */
  origin: Extract<
    EvidenceRunRequestOrigin,
    "refresh" | "rebuild" | "historic_alias"
  >;
  /**
   * The dossier this collection serves. A historic alias edit is made inside
   * one; a refresh or rebuild is addressed to the character alone and passes
   * null rather than a guess.
   */
  root: CharacterKey | null;
  at: Date;
  cooldownMs: number;
  repositories: Pick<Repositories, "evidence">;
  queue: Pick<DiscoveryQueue, "enqueueCharacterEvidence">;
  /** The run's Warcraft Logs key; see `EvidenceRunCredentials`. */
  credentials?: EvidenceRunCredentials | undefined;
  /**
   * Refresh is the one path a reader can trigger collection from, so its
   * database work is measured like every other endpoint's rather than leaving
   * the load it causes invisible in the logs.
   */
  scope?: MeasurementScope;
  /**
   * Forget every terminal mark first, so the character's whole history is
   * collected again. Operator-only: deliberately unreachable from the
   * unauthenticated dossier refresh route.
   */
  rebuild?: boolean;
  /** Emits only static operational facts; callers must not include identity. */
  logger?: { info(value: Record<string, unknown>): void };
  /**
   * Called after the light-refresh skip decision and immediately before the
   * reservation. A caller that charges for the collection charges here, so a
   * settled light refresh costs nothing.
   */
  beforeReserve?: () => Promise<
    { allowed: true } | { allowed: false; retryAfterSeconds: number }
  >;
}): Promise<RefreshCharacterResult> {
  const evidence = options.scope
    ? measuredRepositories(
        { evidence: options.repositories.evidence },
        options.scope
      ).evidence
    : options.repositories.evidence;
  const completed = await evidence.getCompleted(options.key);
  const lastCollectedAt = completed?.run.completedAt ?? null;
  const mode: RefreshMode = options.rebuild
    ? "rebuild"
    : refreshMode(lastCollectedAt, options.at, options.cooldownMs);

  // Clearing the marks *is* the rebuild. Nothing stored is deleted: the
  // existing kills, wipes and tier bests stay readable until their
  // replacements arrive, and the ordinary run, retry and budget machinery
  // drains the backlog across as many hourly windows as it takes. Doing the
  // work synchronously would exhaust the allowance and abandon the character
  // part-way, which is precisely the failure of 2026-09-17.
  const clearedTiers = options.rebuild
    ? await evidence.clearTerminalTiers(options.key)
    : 0;

  if (
    mode === "light" &&
    !options.rebuild &&
    (await lightCollectionIsSettled({
      key: options.key,
      at: options.at,
      cooldownMs: options.cooldownMs,
      evidence
    }))
  ) {
    options.logger?.info({
      event: "light_collection_skipped",
      reason: "all_domains_fresh_terminal"
    });
    return { mode, lastCollectedAt, clearedTiers, queued: false };
  }

  const gate = options.beforeReserve ? await options.beforeReserve() : null;
  if (gate && !gate.allowed) {
    return {
      mode,
      lastCollectedAt,
      clearedTiers,
      queued: false,
      rateLimited: { retryAfterSeconds: gate.retryAfterSeconds }
    };
  }

  // The refresh request, so its run joins to its `http_request` line (#866).
  const correlationId = currentCorrelationId();
  const reservation = await evidence.reserve({
    key: options.key,
    origin: options.origin,
    correlationId,
    root: options.root,
    freshnessCutoff: options.at,
    at: options.at,
    phasePlan: fullEvidencePhasePlan(),
    lightRefresh: mode === "light",
    credentials: options.credentials
  });
  if (reservation.kind === "reserved") {
    const queueJobId = await options.queue.enqueueCharacterEvidence(
      reservation.run.id,
      {
        priority: evidenceRunPriority(reservation.run.origin ?? options.origin),
        enqueuedAt: options.at.toISOString(),
        correlationId,
        // The queue knows `full` and `light` only. A rebuild is an ordinary
        // full run over cleared marks -- what it adds is what it no longer
        // skips, not extra work in this run.
        mode: mode === "light" ? "light" : "full"
      }
    );
    await evidence.markEnqueued(reservation.run.id, queueJobId);
  }
  return {
    mode,
    lastCollectedAt,
    clearedTiers,
    queued: reservation.kind === "reserved" || reservation.kind === "active"
  };
}
