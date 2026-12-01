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
import {
  createGroupReadRepository,
  type GroupReadRepository
} from "./group-reads";

/** Postgres always has the group read, which every dossier read needs (#932). */
export function createPostgresRepositories(
  pool: Pool
): Repositories & { groupReads: GroupReadRepository } {
  return {
    groupReads: createGroupReadRepository(pool),
    fingerprintDeliveries: createFingerprintDeliveryRepository(pool),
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
