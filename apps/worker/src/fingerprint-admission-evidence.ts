import type { CharacterKey } from "@slashwho/domain";
import { fullEvidencePhasePlan } from "@slashwho/application";
import {
  evidenceRunPriority,
  type DiscoveryQueue,
  type EvidenceRepository
} from "@slashwho/database";

/** Reuses a fresh complete publication, otherwise queues full fingerprint evidence. */
export async function enqueueFingerprintAdmissionEvidence(input: {
  key: CharacterKey;
  root: CharacterKey;
  /** The discovery job's request correlation id, if a request queued it (#866). */
  correlationId?: string | null | undefined;
  at: Date;
  freshnessMs: number;
  evidence: Pick<EvidenceRepository, "reserve" | "markEnqueued">;
  queue: Pick<
    DiscoveryQueue,
    "enqueueCharacterEvidence" | "promoteCharacterEvidence"
  >;
}): Promise<void> {
  const { key, root, at, freshnessMs, evidence, queue } = input;
  const correlationId = input.correlationId ?? null;
  const jobCorrelation = correlationId === null ? {} : { correlationId };
  const reserve = (freshnessCutoff: Date) =>
    evidence.reserve({
      key,
      origin: "fingerprint_admission",
      root,
      correlationId,
      freshnessCutoff,
      at,
      phasePlan: fullEvidencePhasePlan()
    });

  let reservation = await reserve(new Date(at.getTime() - freshnessMs));
  // Reuse follows the run's publication status. Raider.IO ranking caps are
  // phase-level limits on bounded enrichment; by policy they can coexist with
  // a complete full publication and remain reusable (#846).
  if (
    reservation.kind === "fresh" &&
    (reservation.completed.run.mode !== "full" ||
      reservation.completed.run.status !== "complete" ||
      reservation.completed.run.lightRefresh === true)
  ) {
    reservation = await reserve(at);
  }

  if (reservation.kind !== "reserved") {
    const active =
      reservation.kind === "fresh" ? reservation.active : reservation.run;
    if (active?.queueJobId) {
      await queue.promoteCharacterEvidence(
        active.queueJobId,
        evidenceRunPriority("fingerprint_admission")
      );
    } else if (active?.status === "queued" && active.queueJobId === null) {
      const jobId = await queue.enqueueCharacterEvidence(active.id, {
        priority: Math.max(
          evidenceRunPriority(active.origin ?? "fingerprint_admission"),
          evidenceRunPriority("fingerprint_admission")
        ),
        enqueuedAt: at.toISOString(),
        ...jobCorrelation,
        mode: active.lightRefresh ? "light" : "full"
      });
      await evidence.markEnqueued(active.id, jobId);
    }
    return;
  }

  const queueJobId = await queue.enqueueCharacterEvidence(reservation.run.id, {
    enqueuedAt: at.toISOString(),
    ...jobCorrelation,
    mode: "full",
    priority: evidenceRunPriority(
      reservation.run.origin ?? "fingerprint_admission"
    )
  });
  await evidence.markEnqueued(reservation.run.id, queueJobId);
}
