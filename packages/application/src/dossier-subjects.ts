import type {
  Repositories,
  StoredSnapshot,
  StoredSnapshotCharacter
} from "@slashwho/database";
import type { GroupRead, GroupReadRepository } from "@slashwho/database";
import { resolveGroupSubjects } from "./group-subjects";
import {
  canonicalCharacterId,
  groupPageMembers,
  type CharacterGuild,
  type CharacterKey
} from "@slashwho/domain";

export type DossierSubject = Readonly<{
  key: CharacterKey;
  displayName: string;
  className: string | null;
  guild: CharacterGuild | null;
  raiderIoUrl: string;
  source: StoredSnapshotCharacter["source"] | "submitted" | "manually_added";
  hasManualConnection?: boolean;
  /** Set on a manually connected character whose own discovery has not run. */
  pending?: boolean;
  /** Set on a manual connection the applicant sheet watcher made; label only. */
  origin?: "application";
  /**
   * Other dossier keys that resolved to this character's Warcraft Logs ID, so
   * are the same character under another name (#423). Each keeps its own
   * collection; the evidence is shown under this subject.
   */
  warcraftLogsAliases?: readonly CharacterKey[];
}>;

/** Highest level first, then by region, realm and name. */
export function compareByLevelThenKey(
  left: Readonly<{ level: number; key: CharacterKey }>,
  right: Readonly<{ level: number; key: CharacterKey }>
): number {
  return (
    right.level - left.level ||
    left.key.region.localeCompare(right.key.region, "en") ||
    left.key.realm.localeCompare(right.key.realm, "en") ||
    left.key.name.localeCompare(right.key.name, "en")
  );
}

/** Level only orders the list; it is not part of a dossier subject. */
export type RankedSubject = DossierSubject & Readonly<{ level: number }>;

export type SubjectRepositories = Pick<
  Repositories,
  "snapshots" | "manualConnections" | "evidence"
> & {
  /** Required: there is no snapshot-only fallback any more (#932). */
  groupReads: GroupReadRepository;
};

/**
 * A dossier's characters from the group read: each included identity in
 * ranked order, split at the display cap into `selected` and `skipped`, and
 * the excluded ones. Reading, searching a tier and the bot's stored reads all
 * go through `resolveSubjects`, so they never disagree about who is in the
 * dossier.
 */
export type LiveResolvedSubjects = {
  snapshot: StoredSnapshot | null;
  selected: RankedSubject[];
  skipped: RankedSubject[];
  excludedOrdered: RankedSubject[];
  group: GroupRead;
  research: { state: "complete" | "partial"; message: string };
};

export async function resolveSubjects(
  key: CharacterKey,
  repositories: SubjectRepositories,
  config: { DOSSIER_CHARACTER_CEILING: number },
  logger?: { info(value: Record<string, unknown>): void }
): Promise<LiveResolvedSubjects | null> {
  const group = await repositories.groupReads.read(key, new Date());
  if (!group) return null;
  const originId = group.graph.idOf(key);
  if (!originId) return null;
  const pageMemberIds = groupPageMembers(originId, group.graph);
  const pageSnapshots = group.snapshots.filter((snapshot) =>
    pageMemberIds.has(group.graph.idOf(snapshot.rootKey) ?? "")
  );
  if (pageSnapshots.length === 0) return null;
  const subjects = resolveGroupSubjects(key, group.graph, config, logger);
  if (!subjects) return null;
  const guildOf = (subject: RankedSubject): RankedSubject => ({
    ...subject,
    guild:
      [
        ...(group.ownSnapshot ? [group.ownSnapshot] : []),
        ...[...pageSnapshots].sort(
          (a, b) => b.refreshedAt.getTime() - a.refreshedAt.getTime()
        )
      ]
        .flatMap((s) => s.characters)
        .find(
          (c) =>
            canonicalCharacterId(c.key) === canonicalCharacterId(subject.key)
        )?.guild ?? null
  });
  const members = new Set(
    [...subjects.selected, ...subjects.skipped, ...subjects.excluded].flatMap(
      (s) => [
        canonicalCharacterId(s.key),
        ...(s.warcraftLogsAliases?.map(canonicalCharacterId) ?? [])
      ]
    )
  );
  const privateRoots = pageSnapshots
    .filter(
      (s) =>
        s.limitationCode === "privacy_hidden" &&
        members.has(canonicalCharacterId(s.rootKey))
    )
    .map(
      (s) =>
        group.graph.characters.get(group.graph.idOf(s.rootKey)!)?.displayName ??
        s.rootKey.name
    );
  return {
    snapshot: group.ownSnapshot,
    group,
    selected: subjects.selected.map(guildOf),
    skipped: subjects.skipped.map(guildOf),
    excludedOrdered: subjects.excluded.map(guildOf),
    research: {
      state: subjects.research.state,
      message:
        privateRoots.length > 0
          ? `Raider.IO shows no public account claim for ${privateRoots.join(", ")}, so additional linked characters may exist.`
          : subjects.research.state === "complete"
            ? "Linked-character research is complete."
            : "Additional linked characters may exist; this dossier is not exhaustive."
    }
  };
}
