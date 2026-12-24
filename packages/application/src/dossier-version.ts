import { createHash } from "node:crypto";

import { canonicalCharacterId, type CharacterKey } from "@slashwho/domain";

/** The publication one stored name's evidence was read from, if it has one. */
export type SnapshotKey = Readonly<{
  key: CharacterKey;
  runId: string | null;
}>;

/** Changed whenever the same evidence would be laid out differently. */
const FORMAT = "1";
const PREFIX = { group: "g", root: "r" } as const;

/**
 * Names exactly what a dossier read showed (#827): the characters in the order
 * they were shown, every name each was read under, and the publication each
 * name came from. Publications are immutable, so a boss's evidence read later
 * under the same version belongs to the same dossier. It must be the snapshot
 * run, which a tier search moves, and not the last full run, which it does not.
 *
 * Rosters are left out: they are read with today's suppressions and guild
 * privacy, so an equal version never means an equal roster.
 *
 * The prefix says whether the read covered the submitted character alone, so a
 * later read covers the same characters. The hash reveals none of them.
 */
export function publishedVersion(
  scope: keyof typeof PREFIX,
  subjects: readonly Readonly<{
    key: CharacterKey;
    snapshots: readonly SnapshotKey[];
  }>[]
): string {
  const hash = createHash("sha256")
    .update(
      JSON.stringify([
        FORMAT,
        subjects.map((subject) => [
          canonicalCharacterId(subject.key),
          subject.snapshots.map((snapshot) => [
            canonicalCharacterId(snapshot.key),
            snapshot.runId
          ])
        ])
      ])
    )
    .digest("base64url");
  return `${PREFIX[scope]}.${hash}`;
}

export function isRootOnlyVersion(version: string): boolean {
  return version.startsWith(`${PREFIX.root}.`);
}
