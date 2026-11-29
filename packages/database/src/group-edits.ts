import type { Pool, PoolClient } from "pg";
import {
  groupPageMembers,
  canonicalCharacterId,
  type CharacterKey
} from "@slashwho/domain";
import { REJECTED_BETWEEN_IDS } from "./counting-links";
import {
  lockRebuildShared,
  lockGroups,
  recomputeComponent
} from "./character-connections";
import { loadGroupRead } from "./group-reads";
import { withTransaction } from "./sql";
import type {
  CharacterGroupMerge,
  ManualConnectionRepository
} from "./repositories";

async function withEdit<T>(
  pool: Pool,
  work: (client: PoolClient, merges: CharacterGroupMerge[]) => Promise<T>,
  onMerged?: (merges: readonly CharacterGroupMerge[]) => void | Promise<void>
): Promise<T> {
  const merges: CharacterGroupMerge[] = [];
  const result = await withTransaction(pool, async (client) => {
    await client.query("SET LOCAL lock_timeout = '5s'");
    await lockRebuildShared(client);
    await lockGroups(client);
    return work(client, merges);
  });
  if (merges.length && onMerged) {
    try {
      await onMerged(merges);
    } catch {
      // Logging is best effort: the edit has already committed.
    }
  }
  return result;
}

async function rejected(
  client: Pick<PoolClient, "query">,
  root: CharacterKey,
  target: CharacterKey
): Promise<boolean> {
  const ids = await client.query<{
    root: string | null;
    target: string | null;
  }>(
    `SELECT
       (SELECT id FROM characters WHERE region = $1 AND realm_slug = $2 AND normalized_name = $3) AS root,
       (SELECT id FROM characters WHERE region = $4 AND realm_slug = $5 AND normalized_name = $6) AS target`,
    [
      root.region,
      root.realm,
      root.name,
      target.region,
      target.realm,
      target.name
    ]
  );
  const row = ids.rows[0];
  // An undiscovered end is in no component, so it can hold no rejection.
  if (!row?.root || !row.target) return false;
  return rejectedBetweenIds(client, row.root, row.target);
}

/**
 * The group-against-group rejection check over character ids. Exported for
 * the bot's add and #813's link step, so all three ask the same question.
 */
export async function rejectedBetweenIds(
  client: Pick<PoolClient | Pool, "query">,
  rootId: string,
  targetId: string
): Promise<boolean> {
  // REJECTED_BETWEEN_IDS materialises the full counting graph before its
  // traversal selects two components. Keep the rejection rule exact; a scoped
  // traversal is a separate optimisation for larger stored graphs.
  const result = await client.query(REJECTED_BETWEEN_IDS, [rootId, targetId]);
  return result.rowCount === 1;
}

export function createGroupEdits(
  pool: Pool
): Pick<
  ManualConnectionRepository,
  | "canAddGroupConnection"
  | "addGroupConnection"
  | "removeGroupConnection"
  | "setGroupExcluded"
> {
  return {
    canAddGroupConnection: async (root, target) =>
      !(await rejected(pool, root, target)),
    addGroupConnection: (root, target, onMerged, options) =>
      withEdit(
        pool,
        async (client, merges) => {
          if (await rejected(client, root, target)) return "rejected";
          // A bot never overwrites a row; a reviewer converts a worker's row
          // to a reviewer link, keeping any exclusion.
          const conflict =
            options?.origin === "bot"
              ? "ON CONFLICT DO NOTHING"
              : `ON CONFLICT (root_character_id, connected_region, connected_realm_slug, connected_normalized_name)
             DO UPDATE SET origin = 'dossier', applicant_application_id = NULL
             WHERE manual_dossier_connections.origin <> 'dossier'`;
          const inserted = await client.query<{
            root_character_id: string;
            inserted: boolean;
          }>(
            `INSERT INTO manual_dossier_connections
               (root_character_id, connected_region, connected_realm_slug,
                connected_normalized_name, origin, applicant_application_id)
             SELECT id, $4, $5, $6, $7, NULL
             FROM characters
             WHERE region = $1 AND realm_slug = $2 AND normalized_name = $3
             ${conflict}
             RETURNING root_character_id, (xmax = 0) AS inserted`,
            [
              root.region,
              root.realm,
              root.name,
              target.region,
              target.realm,
              target.name,
              options?.origin ?? "dossier"
            ]
          );
          const id =
            inserted.rows[0]?.root_character_id ??
            (
              await client.query<{ id: string }>(
                "SELECT id FROM characters WHERE region = $1 AND realm_slug = $2 AND normalized_name = $3",
                [root.region, root.realm, root.name]
              )
            ).rows[0]?.id;
          if (!id) return "duplicate";
          merges.push(...(await recomputeComponent(client, id)).merges);
          return inserted.rows[0]?.inserted === true ? "added" : "duplicate";
        },
        onMerged
      ),
    removeGroupConnection: (root, target, onMerged) =>
      withEdit(
        pool,
        async (client, merges) => {
          const read = await loadGroupRead(client, root, new Date());
          const id = read?.graph.idOf(root);
          if (!read || !id) return "missing";
          const makers = [
            ...new Set([
              id,
              ...read.storedMemberIds,
              ...groupPageMembers(id, read.graph)
            ])
          ];
          const targetId = read.graph.idOf(target);
          const targets = targetId
            ? [...read.graph.sharedIdentity(targetId)].flatMap((aliasId) => {
                const c = read.graph.characters.get(aliasId);
                return c ? [c.key] : [];
              })
            : [target];
          let removed = 0;
          for (const alias of targets) {
            const result = await client.query(
              `DELETE FROM manual_dossier_connections WHERE root_character_id = ANY($1::uuid[])
        AND connected_region = $2 AND connected_realm_slug = $3 AND connected_normalized_name = $4`,
              [makers, alias.region, alias.realm, alias.name]
            );
            removed += result.rowCount ?? 0;
          }
          if (!removed) return "missing";
          merges.push(...(await recomputeComponent(client, id)).merges);
          return "removed";
        },
        onMerged
      ),
    setGroupExcluded: (root, targets, excluded) =>
      withEdit(pool, async (client) => {
        const read = await loadGroupRead(client, root, new Date());
        const id = read?.graph.idOf(root);
        if (!read || !id) return "missing";
        const visible = groupPageMembers(id, read.graph);
        const makers = excluded
          ? [...visible]
          : [...new Set([id, ...read.storedMemberIds, ...visible])];
        let updated = false;
        for (const target of targets) {
          const targetId = read.graph.idOf(target);
          if (
            excluded &&
            (canonicalCharacterId(target) === canonicalCharacterId(root) ||
              (targetId && read.graph.sharedIdentity(id).has(targetId)))
          )
            continue;
          if (excluded && (!targetId || !visible.has(targetId))) {
            // Pending manual targets also remain reviewable.
            if (
              !read.graph.undiscoveredManualTargets.some(
                (row) =>
                  visible.has(row.makerId) &&
                  canonicalCharacterId(row.targetKey) ===
                    canonicalCharacterId(target)
              )
            )
              continue;
          }
          const values = [
            makers,
            target.region,
            target.realm,
            target.name,
            excluded
          ];
          const manual = await client.query(
            `UPDATE manual_dossier_connections SET excluded_at = CASE WHEN $5 THEN now() ELSE NULL END
          WHERE root_character_id = ANY($1::uuid[]) AND connected_region = $2 AND connected_realm_slug = $3 AND connected_normalized_name = $4`,
            values
          );
          if (!excluded) {
            const cleared = await client.query(
              `DELETE FROM dossier_character_exclusions WHERE root_character_id = ANY($1::uuid[]) AND region = $2 AND realm_slug = $3 AND normalized_name = $4`,
              values.slice(0, 4)
            );
            updated ||= Boolean(manual.rowCount || cleared.rowCount);
          } else if (!manual.rowCount) {
            await client.query(
              `INSERT INTO dossier_character_exclusions (root_character_id, region, realm_slug, normalized_name)
            SELECT $5::uuid, $2, $3, $4 WHERE NOT EXISTS (SELECT 1 FROM dossier_character_exclusions
              WHERE root_character_id = ANY($1::uuid[]) AND region = $2 AND realm_slug = $3 AND normalized_name = $4) ON CONFLICT DO NOTHING`,
              [makers, target.region, target.realm, target.name, id]
            );
            updated = true;
          } else updated = true;
        }
        return updated ? "updated" : "missing";
      })
  };
}
