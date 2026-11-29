import type { Pool, PoolClient } from "pg";
import {
  groupPageMakers,
  groupPageMembers,
  canonicalCharacterId,
  type CharacterKey
} from "@slashwho/domain";
import {
  COUNTING_LINKS_FROM,
  DIRECT_LINKS_FROM,
  REJECTED_BETWEEN_IDS,
  REJECTED_BETWEEN_IDS_FOR_REVIEWER
} from "./counting-links";
import {
  lockRebuildShared,
  lockGroups,
  recomputeComponent
} from "./character-connections";
import { loadGroupRead } from "./group-reads";
import { withTransaction } from "./sql";
import type {
  CharacterGroupMerge,
  GroupEditCallback,
  ManualConnectionRepository
} from "./repositories";

/** What an edit's recomputes did, reported once the edit commits. */
type Recomputed = { merges: CharacterGroupMerge[]; rejoins: number };

async function withEdit<T>(
  pool: Pool,
  work: (client: PoolClient, recomputed: Recomputed) => Promise<T>,
  onMerged?: GroupEditCallback
): Promise<T> {
  const recomputed: Recomputed = { merges: [], rejoins: 0 };
  const result = await withTransaction(pool, async (client) => {
    await client.query("SET LOCAL lock_timeout = '5s'");
    await lockRebuildShared(client);
    await lockGroups(client);
    return work(client, recomputed);
  });
  if ((recomputed.merges.length || recomputed.rejoins) && onMerged) {
    try {
      await onMerged(recomputed.merges, recomputed.rejoins);
    } catch {
      // Logging is best effort: the edit has already committed.
    }
  }
  return result;
}

async function recompute(
  client: PoolClient,
  recomputed: Recomputed,
  seed: string
): Promise<void> {
  const result = await recomputeComponent(client, seed);
  recomputed.merges.push(...result.merges);
  recomputed.rejoins += result.rejoins;
}

async function rejected(
  client: Pick<PoolClient, "query">,
  root: CharacterKey,
  target: CharacterKey,
  rule: "reviewer" | "strict"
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
  return rejectedBetweenIds(client, row.root, row.target, rule);
}

/**
 * The group-against-group rejection check over character ids. Exported for
 * the bot's add and #813's link step, so all three ask the same question.
 */
export async function rejectedBetweenIds(
  client: Pick<PoolClient | Pool, "query">,
  rootId: string,
  targetId: string,
  rule: "reviewer" | "strict" = "strict"
): Promise<boolean> {
  // REJECTED_BETWEEN_IDS materialises the full counting graph before its
  // traversal selects two components. Keep the rejection rule exact; a scoped
  // traversal is a separate optimisation for larger stored graphs.
  const result = await client.query(
    rule === "reviewer"
      ? REJECTED_BETWEEN_IDS_FOR_REVIEWER
      : REJECTED_BETWEEN_IDS,
    [rootId, targetId]
  );
  return result.rowCount === 1;
}

/**
 * A cut whose rejection rows left the cut character reachable from the page.
 * It cannot happen within the groups lock; if it does, the edit rolls back
 * and the caller answers with a safe, id-free refusal (#903).
 */
export class RejectionDidNotSplitError extends Error {
  readonly code = "rejection_did_not_split" as const;

  constructor() {
    super("the rejection did not separate the character from the page");
    this.name = "RejectionDidNotSplitError";
  }
}

/**
 * Every character reachable from `origin` over live counting links, to
 * closure, on the edit's own client and under its lock. It walks through
 * suppressed characters, because a suppressed member still links what it
 * links, and never enters `avoid`.
 */
async function reachFrom(
  client: PoolClient,
  origin: string,
  avoid: ReadonlySet<string>
): Promise<Set<string>> {
  const seen = new Set<string>([origin]);
  let frontier = [origin];
  while (frontier.length > 0) {
    const edges = await client.query<{ a: string; b: string }>(
      COUNTING_LINKS_FROM,
      [frontier]
    );
    const next: string[] = [];
    for (const edge of edges.rows)
      for (const id of [edge.a, edge.b])
        if (!seen.has(id) && !avoid.has(id)) {
          seen.add(id);
          next.push(id);
        }
    frontier = next;
  }
  return seen;
}

export function createGroupEdits(
  pool: Pool
): Pick<
  ManualConnectionRepository,
  | "canAddGroupConnection"
  | "addGroupConnection"
  | "removeGroupConnection"
  | "setGroupExcluded"
  | "rejectFromGroup"
  | "undoRejection"
> {
  return {
    rejectFromGroup: (root, subject, onMerged) =>
      withEdit(
        pool,
        async (client, recomputed) => {
          const read = await loadGroupRead(client, root, new Date());
          const originId = read?.graph.idOf(root);
          const subjectId = read?.graph.idOf(subject);
          if (!read || !originId || !subjectId) return "missing";
          const graph = read.graph;
          const page = groupPageMembers(originId, graph);
          const own = graph.sharedIdentity(originId);
          // The row the reviewer acted on, merged from Warcraft Logs aliases
          // (#423): every alias of it on the page is cut together, or the
          // row would stay on the page under its other name.
          const cut = new Set(
            [...graph.sharedIdentity(subjectId), subjectId].filter(
              (id) => page.has(id) && !own.has(id) && !graph.suppressed.has(id)
            )
          );
          if (!cut.has(subjectId)) return "missing";
          // R: what the page still reaches without the cut characters.
          const reach = await reachFrom(client, originId, cut);
          // D: every direct link of a cut character, at any age.
          const direct = await client.query<{ a: string; b: string }>(
            DIRECT_LINKS_FROM,
            [[...cut]]
          );
          const pairs = direct.rows.flatMap(({ a, b }) => {
            if (cut.has(a) && reach.has(b)) return [{ cut: a, other: b }];
            if (cut.has(b) && reach.has(a)) return [{ cut: b, other: a }];
            return [];
          });
          // On the page with no direct link to what it reaches: through the
          // fold-in alone, as after a lost observation write. The cut still
          // writes (X, O), the pair the fold-in's skip and the undo need, as
          // the spec's premise says every cut does.
          if (pairs.length === 0)
            pairs.push({ cut: subjectId, other: originId });
          await client.query(
            `INSERT INTO character_connections
                 (character_low_id, character_high_id, kind, rejection_id,
                  rejected_from_character_id, rejected_character_id, observed_at)
               SELECT LEAST(pair.cut, pair.other), GREATEST(pair.cut, pair.other),
                      'rejected', action.id, $1, pair.cut, now()
               FROM unnest($2::uuid[], $3::uuid[]) AS pair(cut, other)
               CROSS JOIN (SELECT gen_random_uuid() AS id) action
               ON CONFLICT DO NOTHING`,
            [
              originId,
              pairs.map((pair) => pair.cut),
              pairs.map((pair) => pair.other)
            ]
          );
          // The split, asserted rather than assumed: no cut character may be
          // reachable from the page once the rows are written.
          const after = await reachFrom(client, originId, new Set());
          if ([...cut].some((id) => after.has(id)))
            throw new RejectionDidNotSplitError();
          await recompute(client, recomputed, originId);
          for (const id of cut) await recompute(client, recomputed, id);
          return "rejected";
        },
        onMerged
      ),
    undoRejection: (root, subject, onMerged) =>
      withEdit(
        pool,
        async (client, recomputed) => {
          const read = await loadGroupRead(client, root, new Date());
          const originId = read?.graph.idOf(root);
          if (!read || !originId) return "missing";
          // Only a listed rejection can be undone: a suppressed subject is
          // not listed, so it answers exactly as an unknown one does.
          const listed = read.rejected.find((entry) =>
            entry.keys.some(
              (candidate) =>
                canonicalCharacterId(candidate) ===
                canonicalCharacterId(subject)
            )
          );
          if (!listed) return "missing";
          const deleted = await client.query(
            `DELETE FROM character_connections
             WHERE kind = 'rejected' AND rejected_from_character_id = $1
               AND rejection_id IN (
                 SELECT rejection_id FROM character_connections
                 WHERE kind = 'rejected' AND rejected_from_character_id = $1
                   AND rejected_character_id = ANY($2::uuid[])
               )`,
            [originId, listed.characterIds]
          );
          if (!deleted.rowCount) return "missing";
          await recompute(client, recomputed, originId);
          for (const id of listed.characterIds)
            await recompute(client, recomputed, id);
          return "undone";
        },
        onMerged
      ),
    canAddGroupConnection: async (root, target, options) =>
      !(await rejected(
        pool,
        root,
        target,
        options?.origin === "bot" ? "strict" : "reviewer"
      )),
    addGroupConnection: (root, target, onMerged, options) =>
      withEdit(
        pool,
        async (client, recomputed) => {
          if (
            await rejected(
              client,
              root,
              target,
              options?.origin === "bot" ? "strict" : "reviewer"
            )
          )
            return "rejected";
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
          await recompute(client, recomputed, id);
          return inserted.rows[0]?.inserted === true ? "added" : "duplicate";
        },
        onMerged
      ),
    removeGroupConnection: (root, target, onMerged) =>
      withEdit(
        pool,
        async (client, recomputed) => {
          const read = await loadGroupRead(client, root, new Date());
          const id = read?.graph.idOf(root);
          if (!read || !id) return "missing";
          // A far end kept on the page only by an expired link is not a
          // maker: its own rows are not this page's to delete (#903).
          const makers = [
            ...new Set([
              id,
              ...read.storedMemberIds,
              ...groupPageMakers(id, read.graph)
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
          await recompute(client, recomputed, id);
          return "removed";
        },
        onMerged
      ),
    setGroupExcluded: (root, targets, excluded) =>
      withEdit(pool, async (client) => {
        const read = await loadGroupRead(client, root, new Date());
        const id = read?.graph.idOf(root);
        if (!read || !id) return "missing";
        // Every page member is an exclusion target, an expired far end
        // included; only the makers leave such a far end out (#903).
        const visible = groupPageMembers(id, read.graph);
        const pageMakers = groupPageMakers(id, read.graph);
        const makers = excluded
          ? [...pageMakers]
          : [...new Set([id, ...read.storedMemberIds, ...pageMakers])];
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
