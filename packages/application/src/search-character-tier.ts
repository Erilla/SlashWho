import { evidenceRunPriority } from "@slashwho/database/evidence-priority";
import type {
  CallerCharge,
  CharacterEvidenceRun,
  DiscoveryQueue,
  EvidenceRunCredentials,
  Repositories
} from "@slashwho/database";
import type { CharacterKey } from "@slashwho/domain";

import { fullEvidencePhasePlan } from "./evidence-phase-ledger";
import { measuredRepositories } from "./measured-repositories";
import type { MeasurementScope } from "./measurement";
import { currentCorrelationId } from "./throttle-attribution";
import { TIER_SEARCH_SPACING_MS, tierSearchWindow } from "./tier-search";

export type SearchCharacterTierResult =
  | Readonly<{ kind: "queued" }>
  /**
   * A run is already in flight for the character. `searchingThisTier` says
   * whether it is this very search, which is the queued or running state a
   * reader shows; otherwise the search has to wait for it to finish.
   */
  | Readonly<{
      kind: "busy";
      searchingThisTier: boolean;
      status: CharacterEvidenceRun["status"];
    }>
  /** The per-tier, per-character limit: this tier was searched too recently. */
  | Readonly<{
      kind: "recent";
      status: CharacterEvidenceRun["status"];
      searchedAt: Date;
      searchableAgainAt: Date;
    }>
  /** Nothing is stored yet, so an ordinary collection has to come first. */
  | Readonly<{ kind: "no_evidence" }>
  /** The caller has no slot left for `charge`; nothing was reserved. */
  | Readonly<{ kind: "rate_limited"; retryAt: Date }>
  /** A raid the catalogue has no window for, which has no nights to search. */
  | Readonly<{ kind: "unknown_tier" }>;

/**
 * Queues one explicit search of a character's tier from the dossier (#435).
 *
 * This is the only way to start a new tier search. A capped ranked walk may
 * continue automatically after its retry time, without another button press.
 * The mode is stored on the run, and the queue payload says only `full`: the
 * worker reads the run's `tier_search` mode and collects that tier alone
 * (#450). The reservation keeps the full phase plan so the worker's ledger
 * matches it; the phases a search does not run are recorded as skipped.
 */
export async function searchCharacterTier(options: {
  key: CharacterKey;
  /** The dossier the search was pressed on, recorded on the run. */
  root: CharacterKey;
  /** The Journal raid id the dossier keys the tier by. */
  raidId: string;
  at: Date;
  repositories: Pick<Repositories, "evidence">;
  queue: Pick<
    DiscoveryQueue,
    "enqueueCharacterEvidence" | "promoteCharacterEvidence"
  >;
  /** The run's Warcraft Logs key; see `EvidenceRunCredentials`. */
  credentials?: EvidenceRunCredentials | undefined;
  /** The caller's slot a new run costs; omit when it is already paid for. */
  charge?: CallerCharge | undefined;
  /**
   * Called once the run exists, before it is enqueued: a queue failure throws,
   * and the caller still has to know that `charge` was spent.
   */
  onReserved?: (() => void) | undefined;
  scope?: MeasurementScope;
}): Promise<SearchCharacterTierResult> {
  if (tierSearchWindow(options.raidId, options.at) === null) {
    return { kind: "unknown_tier" };
  }
  const evidence = options.scope
    ? measuredRepositories(
        { evidence: options.repositories.evidence },
        options.scope
      ).evidence
    : options.repositories.evidence;
  // The search request, so its run joins to its `http_request` line (#866).
  const correlationId = currentCorrelationId();
  const reservation = await evidence.reserveTierSearch({
    key: options.key,
    correlationId,
    root: options.root,
    raidId: options.raidId,
    at: options.at,
    searchedSince: new Date(options.at.getTime() - TIER_SEARCH_SPACING_MS),
    phasePlan: fullEvidencePhasePlan(),
    credentials: options.credentials,
    charge: options.charge
  });
  switch (reservation.kind) {
    case "reserved": {
      options.onReserved?.();
      const queueJobId = await options.queue.enqueueCharacterEvidence(
        reservation.run.id,
        {
          enqueuedAt: options.at.toISOString(),
          correlationId,
          mode: "full",
          priority: evidenceRunPriority(reservation.run.origin ?? "tier_search")
        }
      );
      await evidence.markEnqueued(reservation.run.id, queueJobId);
      return { kind: "queued" };
    }
    case "active":
      if (reservation.run.queueJobId)
        await options.queue.promoteCharacterEvidence(
          reservation.run.queueJobId,
          evidenceRunPriority("tier_search")
        );
      else if (
        reservation.run.status === "queued" &&
        reservation.run.queueJobId === null
      ) {
        const jobId = await options.queue.enqueueCharacterEvidence(
          reservation.run.id,
          {
            enqueuedAt: options.at.toISOString(),
            correlationId,
            mode: reservation.run.lightRefresh ? "light" : "full",
            priority: Math.max(
              evidenceRunPriority(reservation.run.origin),
              evidenceRunPriority("tier_search")
            )
          }
        );
        await evidence.markEnqueued(reservation.run.id, jobId);
      }
      return {
        kind: "busy",
        searchingThisTier:
          reservation.run.mode === "tier_search" &&
          reservation.run.tierSearchRaidId === options.raidId,
        status: reservation.run.status
      };
    case "recent":
      return {
        kind: "recent",
        status: reservation.run.status,
        searchedAt: reservation.run.createdAt,
        searchableAgainAt: new Date(
          reservation.run.createdAt.getTime() + TIER_SEARCH_SPACING_MS
        )
      };
    case "no_evidence":
      return { kind: "no_evidence" };
    case "rate_limited":
      return { kind: "rate_limited", retryAt: reservation.retryAt };
  }
}
