import type { Pool } from "pg";
import type { Repositories } from "./repositories";
import { createAccountRepositories } from "./accounts";
import { createOperatorRepositories } from "./operators";
import { createDiscoveryRunRepositories } from "./discovery-runs";
import { createSnapshotRepositories } from "./snapshots";
import { createFingerprintSweepRepositories } from "./fingerprint-sweeps";
import { createEvidenceRepositories } from "./evidence/repository";
import { createSmallStoreRepositories } from "./small-stores";
import { createCharacterConnectionRepositories } from "./character-connections";
import { createFingerprintDeliveryRepository } from "./fingerprint-delivery";
import { createGroupReadRepository } from "./group-reads";
import { createEvidenceWaitRepository } from "./evidence-waits";
import { createDiscoveryCycleCostRepository } from "./discovery-cycle-costs";
import { createWebRequestTimingRepository } from "./web-request-timings";

/** Postgres always has the group read, which every dossier read needs (#932). */
export function createPostgresRepositories(pool: Pool): Repositories {
  return {
    groupReads: createGroupReadRepository(pool),
    evidenceWaits: createEvidenceWaitRepository(pool),
    discoveryCycleCosts: createDiscoveryCycleCostRepository(pool),
    fingerprintDeliveries: createFingerprintDeliveryRepository(pool),
    webRequestTimings: createWebRequestTimingRepository(pool),
    ...createAccountRepositories(pool),
    ...createOperatorRepositories(pool),
    ...createDiscoveryRunRepositories(pool),
    ...createSnapshotRepositories(pool),
    ...createFingerprintSweepRepositories(pool),
    ...createEvidenceRepositories(pool),
    ...createSmallStoreRepositories(pool),
    ...createCharacterConnectionRepositories(pool)
  };
}
