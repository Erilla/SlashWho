import type {
  ApplicantDossier,
  CharacterKey,
  DossierCharacter
} from "@slashwho/contracts";

type Raid = ApplicantDossier["raids"][number];
type Boss = Raid["bosses"][number];
type KillBoss = Extract<Boss, { state: "kill" }>;
type Kill = KillBoss["firstKills"][number];
type Wipe = KillBoss["latestWipes"][number];
type Parses = KillBoss["bestParses"];

/**
 * A boss whose collected evidence belongs only to characters the viewer has
 * hidden. It is a view state, not an evidence state: the dossier has logs for
 * the boss, so it must never read as `no_logs`.
 */
export type HiddenBoss = Readonly<
  Pick<Boss, "bossId" | "bossName" | "bossOrder" | "imageUrl"> & {
    state: "hidden";
  }
>;

export type VisibleBoss = Boss | HiddenBoss;

/** One id per character, whatever case its key arrived in. */
export function characterId(key: CharacterKey): string {
  return [key.region, key.realm, key.name]
    .map((part) => part.toLocaleLowerCase("en-US"))
    .join("/");
}

function namesOf(character: DossierCharacter): string[] {
  return [
    character.displayName,
    character.key.name,
    ...(character.historicAliases ?? []).map((alias) => alias.name),
    ...(character.warcraftLogsAliases ?? []).map((alias) => alias.name)
  ].map((name) => name.trim().toLocaleLowerCase("en-US"));
}

function keysOf(character: DossierCharacter): CharacterKey[] {
  return [
    character.key,
    ...(character.historicAliases ?? []),
    ...(character.warcraftLogsAliases ?? [])
  ];
}

/** Which of a dossier's characters the viewer has chosen to see. */
export type EvidenceFilter = Readonly<{
  isCharacterVisible: (key: CharacterKey) => boolean;
  /** Parses name their character without a realm, so they match by name. */
  isParseVisible: (name: string) => boolean;
  visibleCount: number;
  totalCount: number;
}>;

/**
 * The filter a set of hidden rows applies, or `null` when it hides nothing
 * listed. Excluded rows carry no evidence, so they are neither counted nor
 * hidden. A character the list does not hold stays visible: the filter hides
 * what the viewer picked, it does not guess at the rest.
 */
export function evidenceFilter(
  characters: readonly DossierCharacter[],
  hiddenIds: ReadonlySet<string>
): EvidenceFilter | null {
  const listed = characters.filter((character) => !character.excluded);
  const hidden = listed.filter((character) =>
    hiddenIds.has(characterId(character.key))
  );
  if (hidden.length === 0) return null;
  const visible = listed.filter((character) => !hidden.includes(character));

  // An alias belongs to its row, so hiding a row hides evidence recorded
  // under any of its names.
  const hiddenKeys = new Set(hidden.flatMap(keysOf).map(characterId));
  const hiddenNames = new Set(hidden.flatMap(namesOf));
  const visibleNames = new Set(visible.flatMap(namesOf));

  return {
    isCharacterVisible: (key) => !hiddenKeys.has(characterId(key)),
    isParseVisible: (name) => {
      const normalized = name.trim().toLocaleLowerCase("en-US");
      return !hiddenNames.has(normalized) || visibleNames.has(normalized);
    },
    visibleCount: visible.length,
    totalCount: listed.length
  };
}

function filterParses(parses: Parses, filter: EvidenceFilter): Parses {
  return parses.filter((parse) => filter.isParseVisible(parse.character));
}

/** Whatever else is carried beside a kill or wipe goes with it. */
export function filterKills<Shown extends Kill>(
  kills: readonly Shown[],
  filter: EvidenceFilter
): Shown[] {
  return kills.flatMap((kill) => {
    const characters = kill.characters.filter(filter.isCharacterVisible);
    return characters.length === 0
      ? []
      : [{ ...kill, characters, parses: filterParses(kill.parses, filter) }];
  });
}

/** Keeps the wipes' order, so the first is the one the dossier leads with. */
export function filterWipes<Shown extends Pick<Wipe, "characters">>(
  wipes: readonly Shown[],
  filter: EvidenceFilter
): Shown[] {
  return wipes.flatMap((wipe) => {
    const characters = wipe.characters.filter(filter.isCharacterVisible);
    return characters.length === 0 ? [] : [{ ...wipe, characters }];
  });
}

function hiddenBoss(boss: Boss): HiddenBoss {
  return {
    bossId: boss.bossId,
    bossName: boss.bossName,
    bossOrder: boss.bossOrder,
    imageUrl: boss.imageUrl,
    state: "hidden"
  };
}

type BossEvidenceSubjects = Readonly<{
  characters: readonly CharacterKey[];
  parseNames: readonly string[];
  /** Whether a filter changes the boss even when it hides nobody on it. */
  alwaysFiltered: boolean;
}>;

// A dossier's bosses are never mutated, so who is on each is worked out once.
const bossSubjects = new WeakMap<Boss, BossEvidenceSubjects>();

function sameWipe(a: Wipe, b: Wipe): boolean {
  return (
    a.attemptedAt === b.attemptedAt &&
    a.reportUrl === b.reportUrl &&
    a.characters.map(characterId).join() ===
      b.characters.map(characterId).join()
  );
}

function subjectsOf(boss: Boss): BossEvidenceSubjects {
  const known = bossSubjects.get(boss);
  if (known) return known;
  const kills = boss.state === "kill" ? boss.firstKills : [];
  // Every character on any of the boss's wiped nights is on one of these.
  const wipes =
    boss.state === "kill" || boss.state === "wipe" ? boss.latestWipes : [];
  const characters = new Map(
    [...kills, ...wipes]
      .flatMap((evidence) => evidence.characters)
      .map((key) => [characterId(key), key])
  );
  const parses = [
    ...kills.flatMap((kill) => kill.parses),
    ...(boss.state === "kill" ? boss.bestParses : [])
  ];
  const subjects = {
    characters: [...characters.values()],
    parseNames: [...new Set(parses.map((parse) => parse.character))],
    // `filterBoss` drops a kill that names nobody, and leads a wipe boss with
    // its first listed wipe, which need not be the one the dossier leads with.
    alwaysFiltered:
      kills.some((kill) => kill.characters.length === 0) ||
      (boss.state === "wipe" &&
        wipes[0] !== undefined &&
        !sameWipe(wipes[0], boss.wipe))
  };
  bossSubjects.set(boss, subjects);
  return subjects;
}

/**
 * Who a filter leaves visible on a boss. Two filters with the same key for a
 * boss leave it looking the same, so it need not render again. Keys are only
 * comparable for the same boss object.
 */
export function visibleEvidenceKey(
  boss: Boss,
  filter: EvidenceFilter | null
): string {
  const { characters, parseNames, alwaysFiltered } = subjectsOf(boss);
  if (!filter && alwaysFiltered) return "unfiltered";
  return [
    ...characters.map((key) => !filter || filter.isCharacterVisible(key)),
    ...parseNames.map((name) => !filter || filter.isParseVisible(name))
  ]
    .map((visible) => (visible ? "1" : "0"))
    .join("");
}

/**
 * A boss as the viewer's filter leaves it. Kills and wipes keep only those a
 * visible character was present for, with hidden characters and their parses
 * taken out. A kill boss left with only wipes reads as a wipe, which is what
 * the visible characters have; one left with nothing is `hidden`. Bosses with
 * no evidence to filter are returned as they are.
 */
export function filterBoss(
  boss: Boss,
  filter: EvidenceFilter | null
): VisibleBoss {
  if (!filter) return boss;
  switch (boss.state) {
    case "kill": {
      const kills = filterKills(boss.firstKills, filter);
      const wipes = filterWipes(boss.latestWipes, filter);
      if (kills.length > 0) {
        return {
          ...boss,
          firstKills: kills,
          bestParses: filterParses(boss.bestParses, filter),
          latestWipes: wipes
        };
      }
      const [wipe] = wipes;
      if (!wipe) return hiddenBoss(boss);
      return {
        bossId: boss.bossId,
        bossName: boss.bossName,
        bossOrder: boss.bossOrder,
        imageUrl: boss.imageUrl,
        state: "wipe",
        wipe,
        latestWipes: wipes
      };
    }
    case "wipe": {
      const wipes = filterWipes(boss.latestWipes, filter);
      const [wipe] = wipes;
      if (!wipe) return hiddenBoss(boss);
      return { ...boss, wipe, latestWipes: wipes };
    }
    case "no_logs":
    case "incomplete":
      return boss;
  }
}
