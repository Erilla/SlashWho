import type { CharacterKey } from "./character-key";

/** What folding reads of a wiped pull. The rest is carried along as it is. */
type WipePull = Readonly<{
  attemptedAt: string;
  reportUrl: string;
  characters: readonly CharacterKey[];
}>;
/** What folding reads of a boss, in the domain's dossier or the contract's. */
type BossWithWipes = Readonly<{
  state: string;
  firstKill?: Readonly<{ killedAt: string }> | undefined;
  firstKills?: readonly Readonly<{ killedAt: string }>[] | undefined;
  wipes?: readonly WipePull[] | undefined;
}>;
type DossierWithWipes = Readonly<{
  raids: readonly Readonly<{ bosses: readonly BossWithWipes[] }>[];
}>;

/** A report's URL without its fight fragment, so its pulls share one key. */
export function reportKey(url: string): string {
  return url.split("#", 1)[0] ?? url;
}

/** Newest first, the order the page reads wipes in. */
export function sortWipes<Wipe extends WipePull>(
  wipes: readonly Wipe[]
): Wipe[] {
  return [...wipes].sort(
    (a, b) =>
      b.attemptedAt.localeCompare(a.attemptedAt) ||
      b.reportUrl.localeCompare(a.reportUrl)
  );
}

/**
 * Folds a boss's wiped pulls into one per night, report and kill. A
 * progression boss carries every pull it was wiped on, often a thousand or
 * more, while the page shows one row per night, so a dossier ran to megabytes
 * of pulls nobody could see.
 *
 * The fold keeps exactly what the page reads: each kept pull is the night's
 * latest in its report, which is the one whose time and report link the page
 * shows, and it carries every character present in any pull it replaces. Pulls
 * are only folded when the page would file them under the same kill, which is
 * the first later kill from another report, so pulls either side of a kill
 * stay apart.
 *
 * The dossier keeps its own type: only `wipes` changes, and each kept pull is
 * a copy of one it had.
 */
export function compactDossierWipes<Dossier extends DossierWithWipes>(
  dossier: Dossier
): Dossier {
  return {
    ...dossier,
    raids: dossier.raids.map((raid) => ({
      ...raid,
      bosses: raid.bosses.map(compactBossWipes)
    }))
  };
}

function compactBossWipes(boss: BossWithWipes): BossWithWipes {
  if (!boss.wipes) return boss;
  if (boss.state === "kill") {
    const killTimes = (
      boss.firstKills ?? (boss.firstKill ? [boss.firstKill] : [])
    ).map((kill) => kill.killedAt);
    // The number of kills after a pull identifies the gap between kills it
    // falls in, and so which kills the page can file it under.
    return {
      ...boss,
      wipes: compactWipes(
        boss.wipes,
        (wipe) =>
          killTimes.filter((killedAt) => killedAt > wipe.attemptedAt).length
      )
    };
  }
  return boss.state === "wipe"
    ? { ...boss, wipes: compactWipes(boss.wipes, () => 0) }
    : boss;
}

function compactWipes(
  wipes: readonly WipePull[],
  killSlot: (wipe: WipePull) => number
): WipePull[] {
  const kept = new Map<
    string,
    {
      wipe: WipePull;
      characters: CharacterKey[];
      characterKeys: Set<string>;
    }
  >();
  for (const wipe of sortWipes(wipes)) {
    const key = `${wipe.attemptedAt.slice(0, 10)}|${reportKey(wipe.reportUrl)}|${killSlot(wipe)}`;
    let entry = kept.get(key);
    if (!entry) {
      const characters: CharacterKey[] = [];
      entry = {
        wipe: { ...wipe, characters },
        characters,
        characterKeys: new Set()
      };
      kept.set(key, entry);
    }
    for (const character of wipe.characters) {
      const characterKey = `${character.region}/${character.realm}/${character.name}`;
      if (entry.characterKeys.has(characterKey)) continue;
      entry.characterKeys.add(characterKey);
      entry.characters.push(character);
    }
  }
  return [...kept.values()].map(({ wipe }) => wipe);
}
