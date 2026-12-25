/**
 * The only writer-facing model for collection progress. It deliberately holds
 * no provider result, cursor, report identifier, or character data: callers
 * can ask for a state change, but cannot manufacture a ledger row.
 */
export type EvidencePhaseId =
  | "warcraft_logs_identity_resolution"
  | "warcraft_logs_history"
  | "warcraft_logs_tier_bests"
  | "warcraft_logs_fight_parses"
  | "warcraft_logs_ranking_identities"
  | "raiderio_rankings"
  | "raiderio_logged_encounters"
  | "blizzard_achievements"
  | "publication";

export type EvidencePhaseState =
  | "pending"
  | "active"
  | "completed"
  | "skipped"
  | "limited"
  | "failed"
  | "cancelled";

export type EvidencePhase = Readonly<{
  id: EvidencePhaseId;
  state: EvidencePhaseState;
  startedAt?: Date;
  completedAt?: Date;
  limitationCode?: string;
}>;

export type EvidencePhaseMove = Readonly<{
  id: EvidencePhaseId;
  state: Exclude<EvidencePhaseState, "pending">;
  limitationCode?: string | undefined;
}>;

type EvidencePhasePlan = readonly EvidencePhaseId[];
type Persist = (phases: readonly EvidencePhase[]) => Promise<void>;
type PersistedEvidencePhase = Readonly<{
  id: string;
  state: EvidencePhaseState;
  startedAt: Date | null;
  completedAt: Date | null;
  limitationCode: string | null;
}>;

const terminalStates = new Set<EvidencePhaseState>([
  "completed",
  "skipped",
  "limited",
  "failed",
  "cancelled"
]);

/**
 * The moves `recordPhaseTransitions` accepts. The two must agree: a move made
 * here that storage refuses would be carried by, and fail, every later write.
 */
function isLegalTransition(
  current: EvidencePhaseState,
  next: EvidencePhaseState
): boolean {
  if (current === next) return true;
  if (current === "pending") return next === "active" || next === "skipped";
  if (current === "active")
    return next !== "skipped" && terminalStates.has(next);
  // A later historic identity can reveal a limit after the current name's
  // work completed. Refine the aggregate result without reopening that work.
  if (current === "completed") return next === "limited";
  // A later queue attempt may retry a stage that was limited previously.
  if (current === "limited") return next === "active";
  return false;
}

function phase(id: EvidencePhaseId): EvidencePhase {
  return { id, state: "pending" };
}

export const evidencePhasePlans = {
  warcraftLogs(input: {
    scan: boolean;
    tierBests: boolean;
    fightParses: boolean;
  }): EvidencePhasePlan {
    return [
      "warcraft_logs_identity_resolution",
      ...(input.scan ? (["warcraft_logs_history"] as const) : []),
      ...(input.tierBests ? (["warcraft_logs_tier_bests"] as const) : []),
      ...(input.fightParses
        ? ([
            "warcraft_logs_fight_parses",
            "warcraft_logs_ranking_identities"
          ] as const)
        : []),
      "publication"
    ];
  },
  providers(input: {
    raiderIo: boolean;
    blizzard: boolean;
  }): EvidencePhasePlan {
    return [
      ...(input.raiderIo
        ? (["raiderio_rankings", "raiderio_logged_encounters"] as const)
        : []),
      ...(input.blizzard ? (["blizzard_achievements"] as const) : []),
      "publication"
    ];
  },
  collection(input: {
    scan: boolean;
    tierBests: boolean;
    fightParses: boolean;
    raiderIo: boolean;
    blizzard: boolean;
  }): EvidencePhasePlan {
    return [
      "warcraft_logs_identity_resolution",
      ...(input.scan ? (["warcraft_logs_history"] as const) : []),
      ...(input.tierBests ? (["warcraft_logs_tier_bests"] as const) : []),
      ...(input.fightParses
        ? ([
            "warcraft_logs_fight_parses",
            "warcraft_logs_ranking_identities"
          ] as const)
        : []),
      ...(input.raiderIo
        ? (["raiderio_rankings", "raiderio_logged_encounters"] as const)
        : []),
      ...(input.blizzard ? (["blizzard_achievements"] as const) : []),
      "publication"
    ];
  }
} as const;

/** Every ordinary evidence reservation uses these real worker stages. */
export function fullEvidencePhasePlan(): EvidencePhasePlan {
  return evidencePhasePlans.collection({
    scan: true,
    tierBests: true,
    fightParses: true,
    raiderIo: true,
    blizzard: true
  });
}

export function createEvidencePhaseLedger(options: {
  plan: EvidencePhasePlan;
  initialPhases?: readonly PersistedEvidencePhase[] | undefined;
  now: () => Date;
  persist: Persist;
  /**
   * What storage holds now. Writes do not wait for the disk (#1029), so a
   * database crash can forget one that was accepted. Without this, storage
   * would refuse every later move of that phase, and all saved beside it.
   */
  reload?: () => Promise<
    readonly Readonly<{ id: string; state: EvidencePhaseState }>[]
  >;
}) {
  const initialById = new Map<EvidencePhaseId, EvidencePhase>();
  for (const initial of options.initialPhases ?? []) {
    if (!options.plan.includes(initial.id as EvidencePhaseId))
      throw new Error("evidence_phase_unknown");
    if (initialById.has(initial.id as EvidencePhaseId))
      throw new Error("evidence_phase_plan_invalid");
    initialById.set(initial.id as EvidencePhaseId, {
      id: initial.id as EvidencePhaseId,
      state: initial.state,
      ...(initial.startedAt ? { startedAt: initial.startedAt } : {}),
      ...(initial.completedAt ? { completedAt: initial.completedAt } : {}),
      ...(initial.limitationCode
        ? { limitationCode: initial.limitationCode }
        : {})
    });
  }
  if (
    options.initialPhases &&
    options.plan.some((id) => !initialById.has(id))
  ) {
    throw new Error("evidence_phase_plan_invalid");
  }
  const phases = new Map(
    options.plan.map((id) => [id, initialById.get(id) ?? phase(id)])
  );
  // What storage last accepted, and every move made since, oldest first. A
  // move leaves the queue only once a write that holds it succeeded.
  const saved = new Map(
    options.plan.map((id) => [id, phases.get(id)!.state] as const)
  );
  const unsaved = new Map<EvidencePhaseId, EvidencePhase[]>();
  // Every move made, saved or not, so one that storage lost can be sent again.
  const history = new Map<EvidencePhaseId, EvidencePhase[]>();
  let seeded = options.initialPhases !== undefined;

  function move(next: EvidencePhase): void {
    phases.set(next.id, next);
    history.set(next.id, [...(history.get(next.id) ?? []), next]);
    const queue = unsaved.get(next.id);
    if (queue) queue.push(next);
    else unsaved.set(next.id, [next]);
  }

  /** The latest unsaved move that storage accepts from what it holds. */
  function nextToSave(id: EvidencePhaseId): EvidencePhase[] {
    const queue = unsaved.get(id) ?? [];
    for (let index = queue.length - 1; index >= 0; index -= 1) {
      const candidate = queue[index]!;
      if (isLegalTransition(saved.get(id)!, candidate.state))
        return [candidate];
    }
    return [];
  }

  /** Queues again whatever storage has lost. False when it has lost nothing. */
  async function requeueLost(): Promise<boolean> {
    const stored = await options.reload?.().catch(() => undefined);
    let lost = false;
    for (const { id: storedId, state } of stored ?? []) {
      const id = options.plan.find((planned) => planned === storedId);
      const moves = id && history.get(id);
      if (!moves || saved.get(id) === state) continue;
      saved.set(id, state);
      unsaved.set(id, [...moves]);
      lost = true;
    }
    return lost;
  }

  /**
   * One write, holding only what storage lacks. A second follows only after a
   * failed one, for a phase whose latest state storage would refuse without
   * the state it missed: `pending` straight to `completed`. Storage is read
   * again at most once, so a write that keeps failing still fails.
   */
  async function saveUnsaved(): Promise<void> {
    let reloaded = false;
    while (unsaved.size > 0) {
      const batch = options.plan.flatMap(nextToSave);
      // Nothing storage would accept: a phase it holds in no state this knows.
      if (batch.length === 0)
        throw new Error("evidence_phase_storage_diverged");
      try {
        await options.persist(batch);
      } catch (error) {
        // Only a refusal says that storage holds something else.
        const refused =
          error instanceof Error &&
          error.message === "character_evidence_phase_not_found";
        if (!refused || reloaded || !(await requeueLost())) throw error;
        reloaded = true;
        continue;
      }
      for (const written of batch) {
        saved.set(written.id, written.state);
        const queue = unsaved.get(written.id)!;
        queue.splice(0, queue.indexOf(written) + 1);
        if (queue.length === 0) unsaved.delete(written.id);
      }
    }
  }

  // One save at a time, so overlapping calls cannot store moves out of order.
  let saving: Promise<void> = Promise.resolve();
  function save(): Promise<void> {
    saving = saving.catch(() => undefined).then(saveUnsaved);
    return saving;
  }

  function previousPhasesAreTerminal(id: EvidencePhaseId): boolean {
    for (const phaseId of options.plan) {
      if (phaseId === id) return true;
      if (!terminalStates.has(phases.get(phaseId)!.state)) return false;
    }
    return false;
  }

  /** Makes one move in memory, or throws having made none. */
  function apply({ id, state, limitationCode }: EvidencePhaseMove): void {
    const current = phases.get(id);
    if (!current) throw new Error("evidence_phase_unknown");
    // A retry re-runs completed collection stages; completion is a durable
    // fact from this run, not a checkpoint or a transition to reverse.
    if (current.state === "completed" && state === "active") return;
    const preceding: EvidencePhase[] = [];
    if (state === "active") {
      for (const phaseId of options.plan) {
        if (phaseId === id) break;
        const earlier = phases.get(phaseId)!;
        if (earlier.state === "pending") {
          preceding.push({
            ...earlier,
            state: "skipped",
            completedAt: options.now()
          });
        } else if (!terminalStates.has(earlier.state)) {
          throw new Error("evidence_phase_transition_invalid");
        }
      }
    }
    if (
      state !== "skipped" &&
      state !== "active" &&
      !previousPhasesAreTerminal(id)
    ) {
      throw new Error("evidence_phase_transition_invalid");
    }
    if (!isLegalTransition(current.state, state)) {
      throw new Error("evidence_phase_transition_invalid");
    }
    if (current.state === state && current.limitationCode === limitationCode) {
      return;
    }
    const at = options.now();
    for (const earlier of preceding) move(earlier);
    move({
      id,
      state,
      ...(current.startedAt || state === "active"
        ? { startedAt: current.startedAt ?? at }
        : {}),
      ...(terminalStates.has(state) ? { completedAt: at } : {}),
      ...(limitationCode ? { limitationCode } : {})
    });
  }

  /**
   * Makes every move that is allowed, saves them together, then reports the
   * first refused one. A failed write keeps the moves for the next call.
   */
  async function transitionAll(
    moves: readonly EvidencePhaseMove[]
  ): Promise<void> {
    const refused: unknown[] = [];
    for (const requested of moves) {
      try {
        apply(requested);
      } catch (error) {
        refused.push(error);
      }
    }
    await save();
    if (refused.length > 0) throw refused[0];
  }

  function pendingSkips(ids: readonly EvidencePhaseId[]): EvidencePhaseMove[] {
    return ids
      .filter(
        (id) => id !== "publication" && phases.get(id)!.state === "pending"
      )
      .map((id) => ({ id, state: "skipped" }));
  }

  async function settleActive(
    state: "cancelled" | "failed",
    limitationCode?: string
  ): Promise<void> {
    const active = options.plan.find(
      (id) => phases.get(id)!.state === "active"
    );
    await transitionAll(active ? [{ id: active, state, limitationCode }] : []);
  }

  return {
    async seed(): Promise<void> {
      if (seeded) return;
      seeded = true;
      await options.persist(options.plan.map((id) => phases.get(id)!));
    },

    transition: (
      id: EvidencePhaseId,
      state: EvidencePhaseMove["state"],
      limitationCode?: string
    ): Promise<void> => transitionAll([{ id, state, limitationCode }]),

    /** Moves that happen at the same moment, saved in one write. */
    transitionAll,

    /** An unexpected process loss has no durable fact beyond the active row. */
    async unknownStop(): Promise<void> {},

    cancelActive: (): Promise<void> => settleActive("cancelled"),

    failActive: (limitationCode?: string): Promise<void> =>
      settleActive("failed", limitationCode),

    skipPending: (): Promise<void> => transitionAll(pendingSkips(options.plan)),

    /** Settles only the planned work before a later provider boundary. */
    skipPendingBefore: (until: EvidencePhaseId): Promise<void> => {
      const end = options.plan.indexOf(until);
      return transitionAll(
        pendingSkips(end < 0 ? options.plan : options.plan.slice(0, end))
      );
    }
  };
}
