import { evidenceRunPriority } from "@slashwho/database/evidence-priority";
import type { DiscoveryQueue, Repositories } from "@slashwho/database";
import type { CharacterKey, RaiderIoGateway } from "@slashwho/domain";
import { fullEvidencePhasePlan } from "./evidence-phase-ledger";

/** Why a collection could not be started, behind `unavailable` (#872). */
export type ApplicantCollectionUnavailableReason =
  "reservation_refused" | "raiderio_failed" | "queue_failed";

/** The fixed cutoff makes replay of one source intent idempotent after a crash. */
export async function startApplicantCollection(input: {
  key: CharacterKey;
  observedAt: Date;
  discoveryFreshnessHours: number;
  evidenceFreshnessHours: number;
  repositories: Pick<
    Repositories,
    "searchReservations" | "suppressions" | "evidence"
  >;
  queue: Pick<
    DiscoveryQueue,
    "enqueue" | "enqueueCharacterEvidence" | "promoteCharacterEvidence"
  >;
  raiderio: Pick<RaiderIoGateway, "getCharacter">;
  /**
   * Told why the result is `unavailable`, with the error when one caused it.
   * For counting only: what it does, throwing included, changes nothing.
   */
  onUnavailable?: (
    reason: ApplicantCollectionUnavailableReason,
    error?: unknown
  ) => void;
}): Promise<"started" | "reused" | "suppressed" | "unavailable"> {
  const { key, repositories, queue } = input;
  const unavailable = (
    reason: ApplicantCollectionUnavailableReason,
    error?: unknown
  ): "unavailable" => {
    try {
      input.onUnavailable?.(reason, error);
    } catch {
      // The observer's own failure is not the collection's.
    }
    return "unavailable";
  };
  if (await repositories.suppressions.isActive(key, new Date()))
    return "suppressed";
  const discovery = await repositories.searchReservations.reserve({
    key,
    callerClass: "bot",
    callerBucketHash: "applicant-sheet",
    startedFrom: "applicant_sheet",
    limit: 1_000_000,
    at: new Date(),
    expiresAt: new Date(Date.now() + 60 * 60_000),
    freshnessCutoff: new Date(
      input.observedAt.getTime() - input.discoveryFreshnessHours * 60 * 60_000
    )
  });
  if (discovery.kind === "suppressed") return "suppressed";
  if (
    discovery.kind === "rate_limited" ||
    discovery.kind === "negative" ||
    discovery.kind === "not_due"
  )
    return unavailable("reservation_refused");
  if (discovery.kind === "reserved") {
    try {
      await input.raiderio.getCharacter(key);
    } catch (error) {
      await repositories.searchReservations.cancel(discovery.run.id);
      return unavailable("raiderio_failed", error);
    }
    try {
      const queueJobId = await queue.enqueue({
        runId: discovery.run.id,
        key,
        enqueuedAt: new Date().toISOString()
      });
      await repositories.searchReservations.markEnqueued(
        discovery.run.id,
        queueJobId
      );
    } catch (error) {
      // Pending search recovery can dispatch this reservation after a queue failure.
      return unavailable("queue_failed", error);
    }
  }
  if (
    discovery.kind === "active" &&
    discovery.run.status === "queued" &&
    discovery.run.queueJobId === null
  ) {
    const queueJobId = await queue.enqueue({
      runId: discovery.run.id,
      key: discovery.run.rootKey,
      enqueuedAt: new Date().toISOString()
    });
    await repositories.searchReservations.markEnqueued(
      discovery.run.id,
      queueJobId
    );
  }
  // Recheck at the last budget-bearing boundary. An intent suppressed here is
  // settled by the caller and never awakened by suppression expiry.
  if (await repositories.suppressions.isActive(key, new Date()))
    return "suppressed";
  const evidence = await repositories.evidence.reserve({
    key,
    origin: "applicant_sheet",
    // The applicant is the root of the discovery queued just above.
    root: key,
    at: new Date(),
    freshnessCutoff: new Date(
      input.observedAt.getTime() - input.evidenceFreshnessHours * 60 * 60_000
    ),
    phasePlan: fullEvidencePhasePlan()
  });
  if (evidence.kind === "reserved") {
    const queueJobId = await queue.enqueueCharacterEvidence(evidence.run.id, {
      enqueuedAt: new Date().toISOString(),
      mode: "full",
      priority: Math.max(
        evidenceRunPriority(evidence.run.origin ?? "applicant_sheet"),
        evidenceRunPriority("applicant_sheet")
      )
    });
    await repositories.evidence.markEnqueued(evidence.run.id, queueJobId);
  }
  const joined =
    evidence.kind === "fresh"
      ? evidence.active
      : evidence.kind === "active"
        ? evidence.run
        : null;
  if (joined?.queueJobId)
    await queue.promoteCharacterEvidence(
      joined.queueJobId,
      evidenceRunPriority("applicant_sheet")
    );
  if (joined && joined.status === "queued" && joined.queueJobId === null) {
    const queueJobId = await queue.enqueueCharacterEvidence(joined.id, {
      enqueuedAt: new Date().toISOString(),
      mode: joined.lightRefresh ? "light" : "full",
      priority: Math.max(
        evidenceRunPriority(joined.origin ?? "applicant_sheet"),
        evidenceRunPriority("applicant_sheet")
      )
    });
    await repositories.evidence.markEnqueued(joined.id, queueJobId);
  }
  return discovery.kind === "reserved" || evidence.kind === "reserved"
    ? "started"
    : "reused";
}
