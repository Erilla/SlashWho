import type { ApplicantDossier, DossierKillRoster } from "@slashwho/contracts";
import {
  summariseDossierRaids,
  type ApplicantDossier as AssembledDossier,
  type ApplicantDossierFirstKill,
  type ApplicantDossierRaid,
  type ApplicantDossierWipe
} from "@slashwho/domain";
import { useMemo, type ComponentProps } from "react";

import { DossierRaidList } from "../components/dossier-raid-list";
import type {
  BossEvidenceState,
  BossEvidenceStore
} from "../lib/boss-evidence-store";

type SummaryRaid = ApplicantDossier["raids"][number];
type SummaryBoss = SummaryRaid["bosses"][number];
type SummaryKill = Extract<
  SummaryBoss,
  { state: "kill" }
>["firstKills"][number];
type BossMetadata = Pick<
  SummaryBoss,
  "bossId" | "bossName" | "bossOrder" | "imageUrl"
>;

export type AssembledKill = Omit<SummaryKill, "hasRoster"> &
  Partial<Pick<ApplicantDossierFirstKill, "reportUrls" | "reports">> &
  Readonly<{ roster?: DossierKillRoster }>;
export type AssembledWipe = Pick<
  ApplicantDossierWipe,
  "attemptedAt" | "reportUrl" | "characters"
> &
  Partial<ApplicantDossierWipe>;

/**
 * A raid as the service assembles it, with each boss's evidence still on it,
 * leaving out whatever a test has no need to say.
 */
export type AssembledRaid = Omit<SummaryRaid, "bosses"> &
  Readonly<{
    bosses: readonly (BossMetadata &
      (
        | Readonly<{
            state: "kill";
            firstKill: AssembledKill;
            firstKills?: readonly AssembledKill[];
            bestParses: Extract<SummaryBoss, { state: "kill" }>["bestParses"];
            wipes?: readonly AssembledWipe[];
          }>
        | Readonly<{
            state: "wipe";
            wipe: AssembledWipe;
            wipes?: readonly AssembledWipe[];
          }>
        | Readonly<{ state: "no_logs" | "incomplete" }>
      ))[];
  }>;

function assembledKill(kill: AssembledKill): ApplicantDossierFirstKill {
  const reportUrls =
    kill.reportUrls ?? (kill.reportUrl ? [kill.reportUrl] : []);
  return {
    ...kill,
    reportUrls,
    reports:
      kill.reports ??
      reportUrls.map((reportUrl) => {
        const guild = reportUrl === kill.reportUrl ? kill.guild : null;
        return {
          reportUrl,
          source: guild ? "guild_log" : "personal_log",
          uploader: null,
          guild
        };
      })
  } as ApplicantDossierFirstKill;
}

function assembledWipe(wipe: AssembledWipe): ApplicantDossierWipe {
  return { source: "personal_log", uploader: null, guild: null, ...wipe };
}

/** Shows assembled raids as the page would, every panel's evidence read. */
export function readRaids(raids: readonly AssembledRaid[]): {
  raids: ApplicantDossier["raids"];
  evidence: BossEvidenceStore;
} {
  const states = new Map<string, BossEvidenceState>();
  const assembled = raids.map((raid) => ({
    ...raid,
    bosses: raid.bosses.map((boss) => {
      const id = `${raid.raidId}/${boss.bossId}`;
      if (boss.state === "kill") {
        const firstKills = (boss.firstKills ?? [boss.firstKill]).map(
          assembledKill
        );
        const wipes = (boss.wipes ?? []).map(assembledWipe);
        states.set(id, {
          state: "ready",
          evidence: {
            kills: firstKills.map(
              ({ killedAt, reportUrl, reports, roster }) => ({
                killedAt,
                reportUrl,
                reports: [...reports],
                ...(roster ? { roster: roster as DossierKillRoster } : {})
              })
            ),
            wipes: wipes as never
          }
        });
        return {
          ...boss,
          firstKill: assembledKill(boss.firstKill),
          firstKills,
          wipes
        };
      }
      if (boss.state === "wipe") {
        const wipes = (boss.wipes ?? [boss.wipe]).map(assembledWipe);
        states.set(id, {
          state: "ready",
          evidence: { kills: [], wipes: wipes as never }
        });
        return { ...boss, wipe: assembledWipe(boss.wipe), wipes };
      }
      return boss;
    })
  })) as unknown as ApplicantDossierRaid[];
  return {
    raids: summariseDossierRaids({
      raids: assembled
    } satisfies Pick<
      AssembledDossier,
      "raids"
    >) as unknown as ApplicantDossier["raids"],
    evidence: {
      subscribe: () => () => undefined,
      get: ({ raidId, bossId }) =>
        states.get(`${raidId}/${bossId}`) ?? { state: "loading" },
      open: () => () => undefined,
      retry: () => undefined,
      shown: () => undefined
    }
  };
}

export function AssembledRaidList({
  raids,
  ...props
}: Omit<ComponentProps<typeof DossierRaidList>, "raids" | "evidence"> &
  Readonly<{ raids: readonly AssembledRaid[] }>) {
  const read = useMemo(() => readRaids(raids), [raids]);
  return <DossierRaidList {...props} {...read} />;
}
