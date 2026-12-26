import {
  applicantDossierSchema,
  dossierBossEvidenceSchema,
  type ApplicantDossier
} from "@slashwho/contracts";
import { createHash } from "node:crypto";

import { characterId } from "../../lib/character-visibility";
import { killsInOrder } from "../../lib/dossier-kills";
import type { FrozenBossEvidence } from "../../lib/frozen-boss-evidence";
import capturedEvidence from "./ryii-boss-evidence.json";
import capturedDossier from "./ryii-dossier.json";

/**
 * The frozen capture behind `/demo`, split into what the page needs at once
 * and what an evidence panel reads when it opens (#837). Both are built with
 * the app, so neither reads the API, the database or a provider.
 */

type Boss = ApplicantDossier["raids"][number]["bosses"][number];
type Kill = Extract<Boss, { state: "kill" }>["firstKills"][number];

/**
 * The kills a closed card can lead with: each character's earliest on the
 * boss. Whoever the viewer hides, the earliest kill left is one of these.
 */
export function leadingKills(kills: readonly Kill[]): Kill[] {
  const seen = new Set<string>();
  const leading = new Set<Kill>();
  for (const kill of killsInOrder(kills)) {
    const ids = kill.characters.map(characterId);
    if (leading.size === 0 || ids.some((id) => !seen.has(id)))
      leading.add(kill);
    for (const id of ids) seen.add(id);
  }
  return kills.filter((kill) => leading.has(kill));
}

const dossier = applicantDossierSchema.parse(capturedDossier);

export const initialDossier: ApplicantDossier = {
  ...dossier,
  raids: dossier.raids.map((raid) => ({
    ...raid,
    bosses: raid.bosses.map((boss) =>
      boss.state === "kill"
        ? { ...boss, firstKills: leadingKills(boss.firstKills) }
        : boss
    )
  }))
};

const evidenceByBoss = new Map<string, FrozenBossEvidence>();
/** Every boss with an evidence panel. */
export const evidenceBosses: { raidId: string; bossId: string }[] = [];

const capturedByBoss: Readonly<
  Record<string, Readonly<Record<string, unknown>>>
> = capturedEvidence;
for (const { raidId, bosses } of dossier.raids)
  for (const boss of bosses) {
    if (boss.state !== "kill" && boss.state !== "wipe") continue;
    evidenceBosses.push({ raidId, bossId: boss.bossId });
    evidenceByBoss.set(`${raidId}/${boss.bossId}`, {
      ...dossierBossEvidenceSchema.parse(capturedByBoss[raidId]?.[boss.bossId]),
      firstKills: boss.state === "kill" ? boss.firstKills : []
    });
  }

export function bossEvidence(
  raidId: string,
  bossId: string
): FrozenBossEvidence | null {
  return evidenceByBoss.get(`${raidId}/${bossId}`) ?? null;
}

/**
 * Names the evidence by its content, so that browsers may keep it for good: a
 * new capture, or a new shape for this one, is served from another address.
 */
export const captureId = createHash("sha256")
  .update(JSON.stringify([...evidenceByBoss]))
  .digest("hex")
  .slice(0, 16);

export const evidencePath = `/demo/evidence/${captureId}`;
