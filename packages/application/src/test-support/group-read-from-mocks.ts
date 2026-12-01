import type {
  DiscoveryRun,
  GroupRead,
  GroupReadRepository,
  Repositories,
  StoredSnapshot
} from "@slashwho/database";
import {
  canonicalCharacterId,
  type CharacterKey,
  type GroupGraph,
  type LinkStrength
} from "@slashwho/domain";

/**
 * Test support only: a `groupReads` for unit tests whose repositories are
 * mocks (#932). Dossier reads have no snapshot-only fallback any more, so a
 * mocked store must answer the group read. This one builds a real
 * `GroupRead` from what the mocks return on each read: the root's own
 * snapshot, its manual connections, each discovered connection's own
 * snapshot, the discovered exclusions, the recorded Warcraft Logs ids and
 * the root's active discovery run.
 *
 * Everything it builds is one group: the root linked to its snapshot's
 * members and its manual targets, and each manual target to its own
 * snapshot's members. That is the membership the old snapshot read had, as
 * a graph. No borrowed snapshot: the group read never shows one.
 */
export function groupReadFromMocks(
  repositories: Pick<
    Repositories,
    "snapshots" | "manualConnections" | "evidence"
  > &
    Partial<Pick<Repositories, "runs">>
): GroupReadRepository {
  return {
    async read(key) {
      const own = await repositories.snapshots.getCurrent(key);
      const connections: Awaited<
        ReturnType<Repositories["manualConnections"]["list"]>
      > = (await repositories.manualConnections.list(key)) ?? [];
      const rootId = canonicalCharacterId(key);
      type Character =
        GroupGraph["characters"] extends ReadonlyMap<string, infer C>
          ? C
          : never;
      const characters = new Map<string, Character>();
      const keys = new Map<string, CharacterKey>();
      const remember = (character: Character) => {
        const id = canonicalCharacterId(character.key);
        if (!characters.has(id)) characters.set(id, character);
        keys.set(id, character.key);
        return id;
      };
      if (!own && connections.length === 0) return null;
      remember({
        key,
        displayName:
          own?.characters.find((c) => canonicalCharacterId(c.key) === rootId)
            ?.displayName ?? key.name,
        className:
          own?.characters.find((c) => canonicalCharacterId(c.key) === rootId)
            ?.className ?? "",
        level:
          own?.characters.find((c) => canonicalCharacterId(c.key) === rootId)
            ?.level ?? 0,
        raiderIoUrl: `https://raider.io/characters/${key.region}/${key.realm}/${key.name}`
      });
      const links: { a: string; b: string; strength: LinkStrength }[] = [];
      const snapshots: StoredSnapshot[] = [];
      const strengthOf = (
        source: StoredSnapshot["characters"][number]["source"]
      ): LinkStrength =>
        source === "fingerprint" ? "fingerprint" : "raiderio";
      const observe = (snapshot: StoredSnapshot) => {
        snapshots.push(snapshot);
        const observer = remember({
          key: snapshot.rootKey,
          displayName: snapshot.rootKey.name,
          className: "",
          level: 0,
          raiderIoUrl: ""
        });
        for (const character of snapshot.characters) {
          const id = canonicalCharacterId(character.key);
          characters.set(id, {
            key: character.key,
            displayName: character.displayName,
            className: character.className,
            level: character.level,
            raiderIoUrl: character.raiderIoUrl
          });
          keys.set(id, character.key);
          if (id !== observer)
            links.push({
              a: observer,
              b: id,
              strength: strengthOf(character.source)
            });
        }
      };
      if (own) observe(own);
      const manual: {
        makerId: string;
        targetId: string;
        excluded: boolean;
        origin: string;
      }[] = [];
      const undiscovered: GroupGraph["undiscoveredManualTargets"][number][] =
        [];
      for (const connection of connections) {
        if (connection.pending) {
          undiscovered.push({
            makerId: rootId,
            targetKey: connection.key,
            excluded: connection.excluded,
            origin: connection.origin
          });
          continue;
        }
        const targetId = canonicalCharacterId(connection.key);
        const connected = await repositories.snapshots.getCurrent(
          connection.key
        );
        if (connected) observe(connected);
        // The manual row's own details win over its snapshot's root row, as
        // the old read admitted it before that snapshot's characters.
        characters.set(targetId, {
          key: connection.key,
          displayName: connection.displayName,
          className: connection.className ?? "",
          level: connection.level,
          raiderIoUrl: connection.raiderIoUrl
        });
        keys.set(targetId, connection.key);
        links.push({ a: rootId, b: targetId, strength: "manual" });
        manual.push({
          makerId: rootId,
          targetId,
          excluded: connection.excluded,
          origin: connection.origin
        });
      }
      const exclusions =
        (await repositories.manualConnections.listDiscoveredExclusions?.(
          key
        )) ?? [];
      const recorded = await Promise.resolve()
        .then(
          () =>
            repositories.evidence.warcraftLogsCharacterIds?.([
              ...keys.values()
            ]) ?? []
        )
        .catch(() => []);
      const warcraftLogsIds = new Map(
        recorded.map((entry) => [
          canonicalCharacterId(entry.key),
          entry.characterId
        ])
      );
      const byId = (id: string) => id;
      const graph: GroupGraph = {
        characters,
        idOf: (candidate) => {
          const id = canonicalCharacterId(candidate);
          return characters.has(id) ? byId(id) : undefined;
        },
        groupOf: new Map([...characters.keys()].map((id) => [id, "group"])),
        links,
        manual,
        undiscoveredManualTargets: undiscovered,
        discoveredExclusions: exclusions
          .map(canonicalCharacterId)
          .filter((id) => characters.has(id))
          .map((targetId) => ({ makerId: rootId, targetId })),
        suppressed: new Set(),
        rejectedPairs: new Set(),
        expiredOwnLinks: new Map(),
        warcraftLogsIds,
        sharedIdentity: (id) =>
          new Set(
            [...warcraftLogsIds]
              .filter(
                ([other, wcl]) =>
                  other === id || wcl === warcraftLogsIds.get(id)
              )
              .map(([other]) => other)
              .concat(id)
          ),
        latestSnapshot: new Map(
          snapshots.map((snapshot) => [
            canonicalCharacterId(snapshot.rootKey),
            {
              state: snapshot.state,
              limitationCode: snapshot.limitationCode,
              refreshedAt: snapshot.refreshedAt
            }
          ])
        ),
        snapshotMembers: new Map(
          snapshots.map((snapshot) => [
            canonicalCharacterId(snapshot.rootKey),
            snapshot.characters.map((c) => canonicalCharacterId(c.key))
          ])
        ),
        snapshotSources: new Map(
          snapshots.map((snapshot) => [
            canonicalCharacterId(snapshot.rootKey),
            new Map(
              snapshot.characters.map((c) => [
                canonicalCharacterId(c.key),
                c.source
              ])
            )
          ])
        )
      };
      // A mock's active run may carry only an id; the group read's runs are
      // whole rows, filtered by their root.
      const active = (await repositories.runs?.findActive?.(key)) as
        Partial<DiscoveryRun> | null | undefined;
      const runs: DiscoveryRun[] = active
        ? [
            {
              ...active,
              rootKey: key,
              status: active.status ?? "running"
            } as DiscoveryRun
          ]
        : [];
      // Postgres publishes an own snapshot only from a complete run, and
      // freshness is read from that run's completion (#939).
      if (own)
        runs.push({
          id: `complete:${own.id}`,
          rootKey: key,
          status: "complete",
          completedAt: own.refreshedAt
        } as DiscoveryRun);
      return {
        groupId: "group",
        rejected: [],
        storedMemberIds: [...characters.keys()],
        graph,
        ownSnapshot: own,
        snapshots,
        runs,
        sweepStates: [],
        negativeUntil: null,
        activeEvidenceKeys: []
      } satisfies GroupRead;
    }
  };
}
