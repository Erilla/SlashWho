import type {
  ApplicantDossier,
  DossierBossEvidence
} from "@slashwho/contracts";

type Boss = ApplicantDossier["raids"][number]["bosses"][number];
type Kill = Extract<Boss, { state: "kill" }>["firstKills"][number];

type AllKills = Readonly<{
  /** Every kill `kills` is listed against, where the dossier left some out. */
  firstKills?: readonly Kill[];
}>;

export type BossEvidenceRead = DossierBossEvidence & AllKills;

type BossEvidence = Pick<DossierBossEvidence, "kills" | "wipes"> & AllKills;

/** What a read of one boss's evidence answered. */
export type BossEvidenceAnswer =
  | Readonly<{ kind: "ready"; evidence: BossEvidenceRead }>
  /** The dossier on show is no longer the one the server would show. */
  | Readonly<{ kind: "stale" }>
  | Readonly<{ kind: "rate_limited"; retryAt: number | null }>
  | Readonly<{ kind: "failed" }>;

export type BossRef = Readonly<{ raidId: string; bossId: string }>;

export type BossEvidenceLoader = (
  boss: BossRef,
  version: string,
  signal: AbortSignal
) => Promise<BossEvidenceAnswer> | BossEvidenceAnswer;

/**
 * Where one boss's evidence has got to. `evidence` beside anything but `ready`
 * is what an earlier read of the same version showed, without its rosters.
 */
export type BossEvidenceState =
  | Readonly<{ state: "loading"; evidence?: BossEvidence }>
  /** Another read found the dossier out of date, and it is being read again. */
  | Readonly<{ state: "updating"; evidence?: undefined }>
  | Readonly<{ state: "ready"; evidence: BossEvidence }>
  | Readonly<{
      state: "failed";
      evidence?: BossEvidence;
      /** Set when a refusal said when to ask again. */
      retryAt: number | null;
      rateLimited: boolean;
    }>;

const LOADING: BossEvidenceState = { state: "loading" };
const UPDATING: BossEvidenceState = { state: "updating" };

function withoutRosters({
  kills,
  wipes,
  firstKills
}: BossEvidence): BossEvidence {
  return {
    ...(firstKills ? { firstKills } : {}),
    wipes,
    kills: kills.map(({ killedAt, reportUrl, reports }) => ({
      killedAt,
      reportUrl,
      reports
    }))
  };
}

/**
 * Whether evidence is of the kills the closed card lists, in its order. The
 * version already says so; this is what keeps a disagreement from putting one
 * kill's roster under another.
 */
function belongsTo(
  dossier: ApplicantDossier,
  { raidId, bossId }: BossRef,
  { kills, firstKills }: BossEvidence
): boolean {
  const boss = dossier.raids
    .find((raid) => raid.raidId === raidId)
    ?.bosses.find((item) => item.bossId === bossId);
  const shown = firstKills ?? (boss?.state === "kill" ? boss.firstKills : []);
  return (
    shown.length === kills.length &&
    shown.every(
      (kill, index) =>
        kill.killedAt === kills[index]!.killedAt &&
        kill.reportUrl === kills[index]!.reportUrl
    )
  );
}

/**
 * The evidence panels' contents, read when a panel opens and kept for as long
 * as the dossier they belong to is on show (#827). It lives outside React so
 * that one boss's answer renders that boss's panel and nothing else.
 */
export type BossEvidenceStore = Readonly<{
  subscribe: (listener: () => void) => () => void;
  get: (boss: BossRef) => BossEvidenceState;
  /** Marks a panel open, reading its evidence if need be, until released. */
  open: (boss: BossRef) => () => void;
  retry: (boss: BossRef) => void;
  /** A full read has put this dossier on show, in place of any before it. */
  shown: (dossier: ApplicantDossier) => void;
  /**
   * Set where the dossier lists only the kills its closed cards can lead with,
   * so a panel must not pass them off as all of them before its read (#837).
   */
  leadingKillsOnly?: boolean;
}>;

const idOf = ({ raidId, bossId }: BossRef) => `${raidId}\0${bossId}`;

export function createBossEvidenceStore(
  load: BossEvidenceLoader,
  /** Reads the dossier again; false when that put nothing newer on show. */
  reread: () => Promise<boolean>,
  { leadingKillsOnly = false }: Readonly<{ leadingKillsOnly?: boolean }> = {}
): BossEvidenceStore {
  const listeners = new Set<() => void>();
  const entries = new Map<string, BossEvidenceState>();
  const inFlight = new Map<string, AbortController>();
  const opened = new Map<string, { boss: BossRef; panels: number }>();
  let dossier: ApplicantDossier | null = null;
  let rereading = false;

  function set(id: string, entry: BossEvidenceState) {
    entries.set(id, entry);
    for (const listener of listeners) listener();
  }

  function fail(
    id: string,
    evidence: BossEvidence | undefined,
    refusal?: Readonly<{ retryAt: number | null }>
  ) {
    set(id, {
      state: "failed",
      ...(evidence ? { evidence } : {}),
      retryAt: refusal?.retryAt ?? null,
      rateLimited: refusal !== undefined
    });
  }

  /** One read serves every panel that finds the dossier out of date. */
  async function readDossierAgain() {
    if (rereading) return;
    rereading = true;
    const updated = await reread().catch(() => false);
    if (updated) return;
    rereading = false;
    for (const [id, entry] of [...entries])
      if (entry.state === "updating") fail(id, undefined);
  }

  /**
   * `afterReread` is a read the page made again because the last answer was
   * out of date. Told the same once more, it stops rather than going round.
   */
  async function read(
    boss: BossRef,
    evidence?: BossEvidence,
    afterReread = false
  ) {
    if (!dossier) return;
    const id = idOf(boss);
    const current = dossier;
    const controller = new AbortController();
    inFlight.get(id)?.abort();
    inFlight.set(id, controller);
    set(id, evidence ? { state: "loading", evidence } : LOADING);
    let answer: BossEvidenceAnswer;
    try {
      answer = await load(boss, current.publishedVersion, controller.signal);
    } catch {
      answer = { kind: "failed" };
    }
    if (controller.signal.aborted) return;
    inFlight.delete(id);
    if (
      answer.kind === "ready" &&
      (answer.evidence.publishedVersion !== current.publishedVersion ||
        !belongsTo(current, boss, answer.evidence))
    )
      answer = { kind: "stale" };
    switch (answer.kind) {
      case "ready":
        set(id, { state: "ready", evidence: answer.evidence });
        return;
      case "stale":
        if (afterReread) {
          fail(id, undefined);
          return;
        }
        set(id, UPDATING);
        await readDossierAgain();
        return;
      case "rate_limited":
        fail(id, evidence, answer);
        return;
      case "failed":
        fail(id, evidence);
    }
  }

  return {
    leadingKillsOnly,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    get: (boss) => entries.get(idOf(boss)) ?? LOADING,
    open(boss) {
      const id = idOf(boss);
      const panels = opened.get(id)?.panels ?? 0;
      opened.set(id, { boss, panels: panels + 1 });
      if (!entries.has(id)) void read(boss);
      return () => {
        const left = (opened.get(id)?.panels ?? 1) - 1;
        if (left > 0) opened.set(id, { boss, panels: left });
        else opened.delete(id);
      };
    },
    retry(boss) {
      void read(boss, entries.get(idOf(boss))?.evidence);
    },
    shown(next) {
      const sameVersion = dossier?.publishedVersion === next.publishedVersion;
      const afterReread = rereading;
      rereading = false;
      dossier = next;
      for (const controller of inFlight.values()) controller.abort();
      inFlight.clear();
      const before = new Map(entries);
      entries.clear();
      // Rosters follow today's suppressions and guild privacy, which the
      // version does not name, so none outlives the read it came with. Under
      // the same version the reports and wipes cannot have changed, and stay
      // on screen in an open panel while its evidence is read again.
      for (const [id, { boss }] of opened) {
        const evidence = sameVersion ? before.get(id)?.evidence : undefined;
        void read(
          boss,
          evidence ? withoutRosters(evidence) : undefined,
          afterReread
        );
      }
      for (const listener of listeners) listener();
    }
  };
}
