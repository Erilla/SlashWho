import type {
  ApplicantDossier,
  ApplicantDossierBoss,
  ApplicantDossierFirstKill,
  ApplicantDossierKillRoster,
  ApplicantDossierRaid,
  ApplicantDossierReport,
  ApplicantDossierWipe
} from "./applicant-dossier";
import { canonicalCharacterId } from "./deduplicate";
import { compactDossierWipes } from "./dossier-wipes";

/** A wiped night as a closed boss card shows it. */
export type DossierLatestWipe = Pick<
  ApplicantDossierWipe,
  "attemptedAt" | "reportUrl" | "characters"
>;
export type DossierKillSummary = Omit<
  ApplicantDossierFirstKill,
  "reportUrls" | "reports" | "roster"
> &
  Readonly<{ hasRoster?: true }>;

type KillBoss = Extract<ApplicantDossierBoss, { state: "kill" }>;
type WipeBoss = Extract<ApplicantDossierBoss, { state: "wipe" }>;

export type DossierBossSummary =
  | (Omit<KillBoss, "firstKill" | "firstKills" | "wipes"> &
      Readonly<{
        firstKills: readonly DossierKillSummary[];
        latestWipes: readonly DossierLatestWipe[];
      }>)
  | (Omit<WipeBoss, "wipe" | "wipes"> &
      Readonly<{
        wipe: DossierLatestWipe;
        latestWipes: readonly DossierLatestWipe[];
      }>)
  | Extract<ApplicantDossierBoss, { state: "no_logs" | "incomplete" }>;

export type DossierRaidSummary = Omit<ApplicantDossierRaid, "bosses"> &
  Readonly<{ bosses: readonly DossierBossSummary[] }>;

/** What a boss's evidence panel needs beyond its summary (#827). */
export type DossierBossDetail = Readonly<{
  kills: readonly Readonly<{
    killedAt: string;
    reportUrl: string | null;
    reports: readonly ApplicantDossierReport[];
    roster?: Exclude<ApplicantDossierKillRoster, { state: "not_loaded" }>;
  }>[];
  wipes: readonly ApplicantDossierWipe[];
}>;

function latestWipe(wipe: ApplicantDossierWipe): DossierLatestWipe {
  return {
    attemptedAt: wipe.attemptedAt,
    reportUrl: wipe.reportUrl,
    characters: wipe.characters
  };
}

/**
 * For each character, the newest of these wipes they were in, given newest
 * first. A viewer's filter leads with the newest wipe any visible character was
 * in, and that is always some visible character's own newest, so nothing the
 * filter could pick is left out.
 */
function latestWipes(
  wipes: readonly ApplicantDossierWipe[]
): DossierLatestWipe[] {
  const seen = new Set<string>();
  return wipes.flatMap((wipe) => {
    const ids = wipe.characters.map(canonicalCharacterId);
    const leads = ids.some((id) => !seen.has(id));
    for (const id of ids) seen.add(id);
    return leads ? [latestWipe(wipe)] : [];
  });
}

function killSummary(kill: ApplicantDossierFirstKill): DossierKillSummary {
  const { reportUrls, reports, roster, ...summary } = kill;
  void reportUrls;
  void reports;
  return roster ? { ...summary, hasRoster: true } : summary;
}

function bossSummary(boss: ApplicantDossierBoss): DossierBossSummary {
  switch (boss.state) {
    case "kill": {
      const { firstKill, firstKills, wipes, ...summary } = boss;
      void firstKill;
      return {
        ...summary,
        firstKills: firstKills.map(killSummary),
        latestWipes: latestWipes(wipes ?? [])
      };
    }
    case "wipe": {
      const { wipe, wipes, ...summary } = boss;
      return {
        ...summary,
        wipe: latestWipe(wipe),
        latestWipes: latestWipes(wipes ?? [wipe])
      };
    }
    case "no_logs":
    case "incomplete":
      return boss;
  }
}

/**
 * The raids as a dossier read sends them: what the page shows with every
 * evidence panel closed, and what its character filter needs. Each boss's
 * first kill is sent once, as the last of `firstKills` (#826), and the reports,
 * rosters and wiped nights are left to `dossierBossDetail` (#827).
 */
export function summariseDossierRaids(
  dossier: Pick<ApplicantDossier, "raids">
): DossierRaidSummary[] {
  return compactDossierWipes(dossier).raids.map((raid) => ({
    ...raid,
    bosses: raid.bosses.map(bossSummary)
  }));
}

/**
 * One boss's evidence panel, from a dossier built with that boss's evidence.
 * Null when the dossier has no evidence for it to show.
 */
export function dossierBossDetail(
  dossier: Pick<ApplicantDossier, "raids">,
  raidId: string,
  bossId: string
): DossierBossDetail | null {
  const boss = compactDossierWipes(dossier)
    .raids.find((raid) => raid.raidId === raidId)
    ?.bosses.find((item) => item.bossId === bossId);
  if (boss?.state === "wipe")
    return { kills: [], wipes: boss.wipes ?? [boss.wipe] };
  if (boss?.state !== "kill") return null;
  return {
    kills: boss.firstKills.map(({ killedAt, reportUrl, reports, roster }) => {
      // The dossier read's evidence knows only that a roster exists. Showing
      // that as any other state would be a claim nobody checked.
      if (roster?.state === "not_loaded")
        throw new Error("dossier_boss_detail_roster_not_loaded");
      return {
        killedAt,
        reportUrl,
        reports,
        ...(roster ? { roster } : {})
      };
    }),
    wipes: boss.wipes ?? []
  };
}
