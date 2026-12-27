"use client";

import {
  dossierBossEvidenceSchema,
  dossierRefreshResponseSchema,
  dossierResearchStatusSchema,
  dossierStartResponseSchema,
  dossierTierSearchResponseSchema,
  evidenceRunProgressResponseSchema,
  safeApiErrorSchema,
  type ApplicantDossier,
  type CharacterKey,
  type EvidenceRunProgressResponse
} from "@slashwho/contracts";
import { canonicalCharacterId } from "@slashwho/domain/deduplicate";
import { formatCharacterDisplayName } from "@slashwho/domain/display-name";
import {
  Fragment,
  startTransition,
  Suspense,
  useCallback,
  useDeferredValue,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState
} from "react";

import {
  dossierApiPath,
  dossierJobApiPath,
  dossierStartApiPath,
  evidenceRunsApiPath,
  fetchDossierApi,
  parseDossierResponse,
  type DossierApiResult,
  type DossierRequestInit,
  type DossierSchema
} from "../../../../../lib/dossier-api";
import {
  createBossEvidenceStore,
  type BossEvidenceAnswer,
  type BossEvidenceRead
} from "../../../../../lib/boss-evidence-store";
import { syncSavedKeysCookie } from "../../../../../lib/api-credentials";
import { createConnectionsWatch } from "../../../../../lib/connections-watch";
import { createDiscoveryJobPollSchedule } from "../../../../../lib/discovery-job-poll-schedule";
import { dossierCheck } from "../../../../../lib/dossier-check";
import { createEvidenceRunWatch } from "../../../../../lib/evidence-run-watch";
import { patchEvidenceProgress } from "../../../../../lib/evidence-progress-patch";
import { raiderIoCharacterUrl } from "../../../../../lib/dossier-path";
import {
  dossierReadHeaders,
  type DossierReadTrigger
} from "../../../../../lib/dossier-read-trigger";
import { fetchFirstDossierRead } from "../../../../../lib/early-dossier-read";
import { frozenBossEvidenceSchema } from "../../../../../lib/frozen-boss-evidence";
import { evidenceFilter } from "../../../../../lib/character-visibility";
import { dossierTitle } from "../../../../../lib/dossier-title";
import {
  type PollReadResult,
  retryAfterMilliseconds,
  useAuthoritativePoll
} from "../../../../../lib/use-authoritative-poll";
import {
  collectingCharacters,
  tierSearchHold,
  type TierSearchLimit
} from "../../../../../lib/tier-search-hold";
import { useCharacterVisibility } from "../../../../../lib/use-character-visibility";
import type { AddedConnectedCharacter } from "../../../../../components/add-connected-character-dialog";
import { DossierCharacterList } from "../../../../../components/dossier-character-list";
import type { ConnectedCharacterChange } from "../../../../../components/dossier-character-menu";
import { DossierRejectedList } from "../../../../../components/dossier-rejected-list";
import {
  DossierCharacterName,
  DossierCharacterProvider
} from "../../../../../components/dossier-character-name";
import { DossierCuttingEdgeList } from "../../../../../components/dossier-cutting-edge-list";
import {
  DossierEvidenceAnnouncer,
  type DossierEvidenceAnnouncerHandle
} from "../../../../../components/dossier-evidence-announcer";
import { DossierGuildHistory } from "../../../../../components/dossier-guild-history";
import { DossierHeaderIdentity } from "../../../../../components/dossier-header-identity";
import { DossierLimitations } from "../../../../../components/dossier-limitations";
import { DossierLoadReporter } from "../../../../../components/dossier-load-reporter";
import { DossierRaidList } from "../../../../../components/dossier-raid-list";
import { DossierRateLimitCountdown } from "../../../../../components/dossier-rate-limit-countdown";
import { DossierRefreshControl } from "../../../../../components/dossier-refresh-control";
import { DossierResearchState } from "../../../../../components/dossier-research-state";
import {
  DossierSectionNavigation,
  usePageUntouched
} from "../../../../../components/dossier-section-navigation";
import { CharacterProfileLinks } from "../../../../../components/profile-links";

type DossierPageClientProps = Readonly<{
  identity: CharacterKey;
  initialDossier: ApplicantDossier | null;
  jobId: string | null;
  /**
   * Where a frozen dossier's evidence files are, by raid and then boss (#837).
   * Such a dossier lists only the kills its closed cards can lead with, and is
   * never read from the API. Absent for a live dossier.
   */
  frozenEvidencePath?: string;
  /** The demo dossier is read-only, so it offers no way to link characters. */
  canAddCharacters?: boolean;
  /** PROTOTYPE (#1030): leave the long sections out of the first render. */
  topFirst?: boolean;
  /** PROTOTYPE (#1030): the whole dossier, when `initialDossier` is its top. */
  rest?: Promise<string> | undefined;
  /**
   * PROTOTYPE (#1030): put the long sections in a boundary of their own, so
   * the top is shown, and answers, before they have arrived.
   */
  splitSections?: boolean;
  /** PROTOTYPE (#1030): tell the server whether this browser has saved keys. */
  noteSavedKeys?: boolean;
}>;

const activeJobStates = new Set(["queued", "running", "retrying"]);
const researchingStatus = "Researching applicant dossier…";
const unexpectedDossierMessage = "The dossier returned an unexpected response.";
const unexpectedResearchMessage =
  "The applicant research returned an unexpected response.";
const unreachableDossierMessage =
  "The dossier could not be loaded. Please check your connection.";

/**
 * Whether any character's evidence can change by reading the dossier again: a
 * run is queued or collecting, or evidence has reached the retry time its run
 * asked for, past which the next read collects again. Partial evidence with no
 * retry time is final until it goes stale, so it is no more live than complete
 * evidence, and polling it re-read the whole dossier every 10 s for as long as
 * the tab stayed open (#663).
 */
function hasLiveEvidence(value: ApplicantDossier | null, now: number): boolean {
  return (
    value?.characters.some(
      (character) =>
        !character.excluded &&
        (character.evidenceState === "waiting" ||
          character.evidenceState === "scanning" ||
          // A snapshot from before `evidenceState` carries a `researchState`
          // no run keeps current, so only a row with the state is followed.
          (character.evidenceState !== undefined &&
            character.researchState === "gathering") ||
          (character.evidenceResumesAt !== undefined &&
            Date.parse(character.evidenceResumesAt) <= now))
    ) ?? false
  );
}

/** The soonest retry time still ahead of `now`, if any character has one. */
function nextEvidenceResume(
  value: ApplicantDossier | null,
  now: number
): number | null {
  let soonest: number | null = null;
  for (const character of value?.characters ?? []) {
    if (character.excluded || character.evidenceResumesAt === undefined)
      continue;
    const at = Date.parse(character.evidenceResumesAt);
    if (at > now && (soonest === null || at < soonest)) soonest = at;
  }
  return soonest;
}

/**
 * Whether a retry time has come due since `readAt`, when the dossier was last
 * read. Only a full read queues the resumed run, and a resuming character has
 * no active run for the watch to follow (#690), so the poll reads in full.
 */
function resumeDueSince(
  value: ApplicantDossier | null,
  readAt: number,
  now: number
): boolean {
  return (
    value?.characters.some((character) => {
      if (character.excluded || character.evidenceResumesAt === undefined)
        return false;
      const at = Date.parse(character.evidenceResumesAt);
      return at > readAt && at <= now;
    }) ?? false
  );
}

/** The longest delay `setTimeout` honours; anything beyond fires at once. */
const maxTimerDelayMs = 2_147_483_647;

/**
 * Whether any tier's search is in flight (#449). A search may run for a
 * character beyond the list's cap, whose own evidence state is never shown,
 * so polling follows the searches as well as the listed characters.
 */
function hasLiveTierSearch(value: ApplicantDossier | null): boolean {
  return (
    value?.raids.some(
      (raid) =>
        raid.tierSearch?.state === "queued" ||
        raid.tierSearch?.state === "running"
    ) ?? false
  );
}

/** When a refusal says to ask again, or null when it gives no usable time. */
function retryAtFrom(response: Response): number | null {
  const delayMs = retryAfterMilliseconds(response);
  if (delayMs === undefined) return null;
  const at = Date.now() + delayMs;
  return Number.isNaN(new Date(at).getTime()) ? null : at;
}

/** Whether the dossier is only the submitted character, with nothing linked. */
function isRootOnly(value: ApplicantDossier | null): boolean {
  return (
    value?.characters.some((character) => character.source === "submitted") ??
    false
  );
}

/**
 * A refusal that says to ask again later: a throttle or a server error. A
 * missing trusted client boundary also answers 503, but it is a deployment
 * fault that waiting never clears. A 5xx with no parseable body, such as a
 * proxy's 502, is still transient.
 */
function isTransientRefusal(response: Response, body: unknown): boolean {
  if (response.status !== 429 && response.status < 500) return false;
  const parsed = safeApiErrorSchema.safeParse(body);
  return !(
    parsed.success && parsed.data.error.code === "trusted_client_ip_unavailable"
  );
}

/** A brief outage stays quiet: at least five failures over 15 seconds. */
const jobFailuresBeforeNotice = 5;
const jobFailureDurationBeforeNoticeMs = 15_000;

function isAbortError(caught: unknown): boolean {
  return caught instanceof Error && caught.name === "AbortError";
}

function apiError(response: Response, body: unknown): string {
  const parsed = safeApiErrorSchema.safeParse(body);
  if (parsed.success && parsed.data.error.code === "character_not_found") {
    return parsed.data.error.message;
  }
  if (response.status === 404) return "This applicant dossier was not found.";
  if (response.status === 429)
    return "Too many dossier requests. Please try again shortly.";
  return parsed.success
    ? parsed.data.error.message
    : "The dossier could not be loaded.";
}

/**
 * One boss's evidence, from the API or a frozen dossier's files. It takes no
 * credentials: the route reads no provider, so the visitor's keys have no
 * reason to travel with it.
 */
async function readBossEvidence(
  path: string,
  schema: DossierSchema<BossEvidenceRead>,
  init: RequestInit
): Promise<BossEvidenceAnswer> {
  const result = await parseDossierResponse(fetch(path, init), schema, {
    endpoint: "dossier_boss_evidence"
  });
  if (result.kind === "ok") return { kind: "ready", evidence: result.data };
  if (result.kind === "unexpected") return { kind: "failed" };
  if (result.response.status === 409) return { kind: "stale" };
  return result.response.status === 429
    ? { kind: "rate_limited", retryAt: retryAtFrom(result.response) }
    : { kind: "failed" };
}

export function DossierPageClient(props: DossierPageClientProps) {
  const { identity } = props;
  return (
    <DossierPageState
      key={`${identity.region}/${identity.realm}/${identity.name}`}
      {...props}
    />
  );
}

function DossierPageState({
  identity,
  initialDossier,
  jobId,
  frozenEvidencePath,
  canAddCharacters = true,
  topFirst = false,
  rest,
  splitSections = false,
  noteSavedKeys = false
}: DossierPageClientProps) {
  const [dossier, setDossier] = useState(initialDossier);
  const LongSections = splitSections ? Suspense : Fragment;
  const [topOnly, setTopOnly] = useState(topFirst);
  // A transition, so that the controls already on show answer meanwhile.
  useEffect(() => {
    if (!rest) {
      startTransition(() => setTopOnly(false));
      return;
    }
    void rest.then((body) => {
      const whole = dossierCheck.safeParse(JSON.parse(body));
      if (!whole.success) return;
      startTransition(() => {
        // A newer read, such as after a refresh, is whole already.
        setDossier((shown) => (shown === initialDossier ? whole.data : shown));
        setTopOnly(false);
      });
    });
  }, [initialDossier, rest]);
  useEffect(() => {
    if (noteSavedKeys) syncSavedKeysCookie();
  }, [noteSavedKeys]);
  const pageUntouched = usePageUntouched();
  const characters = dossier?.characters;
  const visibility = useCharacterVisibility(identity, characters ?? []);
  // The evidence follows the eye rather than holding it up (#833): the toggle
  // renders and paints with the previous filter still on the evidence, then
  // the evidence re-renders at low priority. The hidden set itself stays
  // urgent, so a second toggle always starts from the first one's result.
  const evidenceHidden = useDeferredValue(visibility.hidden);
  const filter = useMemo(
    () => evidenceFilter(characters ?? [], evidenceHidden),
    [characters, evidenceHidden]
  );
  const [activeJobId, setActiveJobId] = useState(jobId);
  const [initialError, setInitialError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const announcer = useRef<DossierEvidenceAnnouncerHandle>(null);
  const [pollUnavailable, setPollUnavailable] = useState(false);
  const [pollStopped, setPollStopped] = useState(false);
  // Advanced only when some partial evidence reaches its retry time, which is
  // the one moment evidence that is otherwise final can change (#663).
  const [evidenceClock, setEvidenceClock] = useState(() => Date.now());
  const terminalPollError = useRef(unexpectedDossierMessage);
  const [researchFailed, setResearchFailed] = useState(false);
  const silentGroupStart = useRef(false);
  const identityRef = useRef<HTMLDivElement>(null);
  const [status, setStatus] = useState(
    initialDossier
      ? null
      : jobId
        ? researchingStatus
        : "Loading applicant dossier…"
  );
  const hasExpandedDossier = useRef(false);
  const requestSequence = useRef(0);
  const appliedSequence = useRef(0);
  // The runs the shown dossier is waiting on (#690). The poll asks after these
  // and re-reads the dossier only for published evidence.
  const [runWatch] = useState(createEvidenceRunWatch);
  // When to re-read for characters a sweep is still adding (#796).
  const [connectionsWatch] = useState(createConnectionsWatch);
  // The dossier the poll's own read produced, which it has already counted.
  const polledDossier = useRef<ApplicantDossier | null>(null);
  // Courtesy row updates are not full reads and cannot reset watch/retry times.
  const patchedDossier = useRef<ApplicantDossier | null>(null);
  // The dossier on show and when it was read, for its retry times.
  const lastRead = useRef({ dossier: initialDossier, at: Date.now() });
  const fullReadDurations = useRef(new WeakMap<ApplicantDossier, number>());
  const readFullDossier = useCallback(
    async (
      path: string,
      init: DossierRequestInit = {},
      endpoint: "dossier" | "dossier_initial" = "dossier"
    ) => {
      const startedAt = performance.now();
      const result = await fetchDossierApi(path, dossierCheck, init, {
        endpoint
      });
      if (result.kind === "ok")
        fullReadDurations.current.set(
          result.data,
          performance.now() - startedAt
        );
      return result;
    },
    []
  );
  useEffect(() => {
    if (dossier === patchedDossier.current && dossier !== null) return;
    patchedDossier.current = null;
    if (dossier !== lastRead.current.dossier)
      lastRead.current = { dossier, at: Date.now() };
    // Any other read that shows a dossier is a full read too: the first one,
    // research, a refresh, a tier search.
    if (dossier !== polledDossier.current) {
      runWatch.shown(
        dossier?.evidenceRunIds ?? [],
        dossier ? fullReadDurations.current.get(dossier) : undefined
      );
      connectionsWatch.shown(dossier?.connectionsPending === true);
    }
  }, [connectionsWatch, dossier, runWatch]);

  const dossierApi = useMemo(() => dossierApiPath(identity), [identity]);

  /**
   * Shows a dossier read in place of whatever was showing, and clears the
   * errors an earlier read left. A read that took a sequence number claims it,
   * so an older response still in flight cannot replace this one. `keepError`
   * leaves a research error standing, for a read that only fills in the view
   * while that research is still being followed.
   */
  const showDossier = useCallback(
    (
      value: ApplicantDossier,
      {
        sequence,
        expanded = true,
        keepError = false
      }: Readonly<{
        sequence?: number;
        expanded?: boolean;
        keepError?: boolean;
      }> = {}
    ) => {
      patchedDossier.current = null;
      if (sequence !== undefined) appliedSequence.current = sequence;
      hasExpandedDossier.current = expanded;
      setDossier(value);
      setInitialError(null);
      if (!keepError) setError(null);
    },
    []
  );

  // A manually connected character changes the dossier immediately, so read it
  // back rather than reloading the page and discarding the polls in flight.
  // Answers whether a dossier at least as new as this read's is on show.
  const refreshDossier = useCallback(
    async (trigger: DossierReadTrigger = "refresh"): Promise<boolean> => {
      const sequence = ++requestSequence.current;
      const result = await readFullDossier(dossierApi, {
        cache: "no-store",
        headers: dossierReadHeaders(trigger)
      });
      if (sequence < appliedSequence.current) return true;
      if (result.kind !== "ok") return false;
      showDossier(result.data, { sequence });
      setPollUnavailable(false);
      setPollStopped(false);
      return true;
    },
    [dossierApi, showDossier, readFullDossier]
  );

  // One store for the page's life: the key on this component is the character.
  const [evidenceStore] = useState(() =>
    createBossEvidenceStore(
      ({ raidId, bossId }, version, signal) =>
        frozenEvidencePath
          ? readBossEvidence(
              [frozenEvidencePath, raidId, bossId].join("/"),
              frozenBossEvidenceSchema,
              { signal }
            )
          : readBossEvidence(
              `${dossierApiPath(identity, "raids", raidId, "bosses", bossId)}?version=${encodeURIComponent(version)}`,
              dossierBossEvidenceSchema,
              { cache: "no-store", signal }
            ),
      () =>
        frozenEvidencePath
          ? Promise.resolve(false)
          : refreshDossier("stale-detail"),
      { leadingKillsOnly: frozenEvidencePath !== undefined }
    )
  );
  // Before paint, so a panel never shows one read's evidence beside another's
  // kills. A row patched with a run's progress is not a read, and drops none.
  useLayoutEffect(() => {
    if (dossier && dossier !== patchedDossier.current)
      evidenceStore.shown(dossier);
  }, [dossier, evidenceStore]);

  useEffect(() => {
    const controller = new AbortController();

    async function readInitialDossier() {
      const result = await readFullDossier(
        `${dossierApi}?scope=initial`,
        {
          cache: "no-store",
          headers: dossierReadHeaders("first"),
          signal: controller.signal
        },
        "dossier_initial"
      );
      if (controller.signal.aborted || hasExpandedDossier.current) return;
      if (result.kind === "refused") {
        setInitialError(apiError(result.response, result.body));
      } else if (result.kind === "unexpected") {
        setInitialError(unexpectedDossierMessage);
      } else {
        patchedDossier.current = null;
        setDossier(result.data);
      }
    }

    // A character new to discovery may already be claimed in another root's
    // snapshot, and a stale root still has its previous one; either is more
    // than the root-only view, so read it while the job runs. Discovery not
    // being ready yet is the expected answer otherwise, and leaves the
    // initial view in place.
    async function readKnownDossier() {
      const sequence = ++requestSequence.current;
      const result = await fetchFirstDossierRead(dossierApi, dossierCheck, {
        cache: "no-store",
        headers: dossierReadHeaders("first"),
        signal: controller.signal
      });
      if (
        result.kind !== "ok" ||
        controller.signal.aborted ||
        sequence < appliedSequence.current
      )
        return;
      showDossier(result.data, { sequence, keepError: true });
    }

    if (!initialDossier && activeJobId) {
      void readInitialDossier().catch((caught) => {
        if (isAbortError(caught)) return;
        if (controller.signal.aborted || hasExpandedDossier.current) return;
        setInitialError(unreachableDossierMessage);
      });
      // A direct visit reached its job through a full read already.
      if (!hasExpandedDossier.current)
        void readKnownDossier().catch(() => undefined);
    }

    return () => controller.abort();
  }, [activeJobId, dossierApi, initialDossier, showDossier, readFullDossier]);

  useEffect(() => {
    if (activeJobId || initialDossier) return;

    const controller = new AbortController();

    async function readCompletedDossier() {
      const sequence = ++requestSequence.current;
      const result = await readFullDossier(dossierApi, {
        cache: "no-store",
        headers: dossierReadHeaders("research"),
        signal: controller.signal
      });
      if (controller.signal.aborted || sequence < appliedSequence.current)
        return;
      if (result.kind === "refused") {
        setError(apiError(result.response, result.body));
      } else if (result.kind === "unexpected") {
        setError(unexpectedDossierMessage);
      } else {
        showDossier(result.data, { sequence });
      }
      setStatus(null);
    }

    async function startResearch(
      researchRoot = identity,
      fromGroupPage = false
    ) {
      silentGroupStart.current = fromGroupPage;
      try {
        const result = await fetchDossierApi(
          dossierStartApiPath,
          dossierStartResponseSchema,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              characterUrl: raiderIoCharacterUrl(researchRoot),
              ...(fromGroupPage ? { startedFrom: "page" } : {})
            }),
            cache: "no-store",
            signal: controller.signal
          },
          { endpoint: "dossier_start" }
        );
        if (controller.signal.aborted) return;
        if (result.kind !== "ok") {
          if (fromGroupPage) {
            setStatus(null);
            return;
          }
          setResearchFailed(true);
          setError(
            result.kind === "refused"
              ? apiError(result.response, result.body)
              : unexpectedResearchMessage
          );
          setStatus(null);
          return;
        }
        if (result.data.kind === "job") {
          setActiveJobId(result.data.jobId);
          setStatus(researchingStatus);
          return;
        }
        await readCompletedDossier();
      } catch (caught) {
        if (isAbortError(caught) || controller.signal.aborted) return;
        if (fromGroupPage) {
          setStatus(null);
          return;
        }
        setResearchFailed(true);
        setError("The applicant research could not be started.");
        setStatus(null);
      }
    }

    async function readCurrentOrStartResearch() {
      try {
        const result = await fetchFirstDossierRead(dossierApi, dossierCheck, {
          cache: "no-store",
          headers: dossierReadHeaders("first"),
          signal: controller.signal
        });
        if (controller.signal.aborted) return;
        if (result.kind === "unexpected") {
          setError(unexpectedDossierMessage);
          setStatus(null);
          return;
        }
        if (result.kind === "refused") {
          const parsedError = safeApiErrorSchema.safeParse(result.body);
          if (
            result.response.status !== 409 ||
            !parsedError.success ||
            parsedError.data.error.code !== "discovery_not_ready"
          ) {
            setError(apiError(result.response, result.body));
            setStatus(null);
            return;
          }
          await startResearch();
          return;
        }
        const current = result.data;
        const rootOnly = isRootOnly(current);
        showDossier(current, { expanded: !rootOnly });
        if (
          canonicalCharacterId(current.root) !== canonicalCharacterId(identity)
        ) {
          await startResearch(current.root);
          return;
        }
        // A provisional list is another root's account shown under this
        // character, so its own discovery still has to run.
        if (rootOnly || current.research.state === "provisional") {
          await startResearch();
          return;
        }
        if (current.groupStale) {
          await startResearch(identity, true);
          return;
        }
        setStatus(null);
      } catch (caught) {
        if (isAbortError(caught) || controller.signal.aborted) return;
        setError(unreachableDossierMessage);
        setStatus(null);
      }
    }

    void readCurrentOrStartResearch();

    return () => controller.abort();
  }, [
    activeJobId,
    dossierApi,
    identity,
    initialDossier,
    showDossier,
    readFullDossier
  ]);

  useEffect(() => {
    if (!activeJobId) return;

    const jobApi = dossierJobApiPath(activeJobId);
    const controller = new AbortController();
    const schedule = createDiscoveryJobPollSchedule();
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let stopped = false;
    let terminal = false;
    let inFlight = false;
    let pendingResume = false;
    let notBefore = 0;
    let failures = 0;
    let failureStartedAt: number | undefined;
    let failureShown = false;

    function clearScheduledPoll() {
      if (timeout !== undefined) clearTimeout(timeout);
      timeout = undefined;
    }

    function scheduleRead(delayMs: number) {
      clearScheduledPoll();
      if (stopped || terminal || document.visibilityState === "hidden") return;
      timeout = setTimeout(
        () => {
          timeout = undefined;
          void pollJob();
        },
        Math.min(
          maxTimerDelayMs,
          Math.max(delayMs, notBefore - performance.now(), 0)
        )
      );
    }

    function schedulePoll(retryAfterMs?: number) {
      // A refusal can arrive while hidden or while a visible resume is pending.
      // Record its floor before deciding whether a timer may be scheduled.
      if (
        retryAfterMs !== undefined &&
        Number.isFinite(retryAfterMs) &&
        retryAfterMs >= 0
      )
        notBefore = Math.max(notBefore, performance.now() + retryAfterMs);
      scheduleRead(schedule.next());
    }

    // The job is followed until it answers, so a throttle, a server error or
    // a dropped connection on the way is retried on the watch schedule rather
    // than ending the page's research with the root-only view still on show.
    function retryAfterFailure(message: string, retryAfterMs?: number) {
      failures += 1;
      failureStartedAt ??= performance.now();
      if (
        failures >= jobFailuresBeforeNotice &&
        performance.now() - failureStartedAt >=
          jobFailureDurationBeforeNoticeMs &&
        !failureShown
      ) {
        failureShown = true;
        setError(message);
      }
      schedulePoll(retryAfterMs);
    }

    function answered() {
      failures = 0;
      failureStartedAt = undefined;
      if (!failureShown) return;
      failureShown = false;
      setError(null);
    }

    async function readExpandedDossier() {
      if (stopped || document.visibilityState === "hidden") return;
      const sequence = ++requestSequence.current;
      const result = await readFullDossier(dossierApi, {
        cache: "no-store",
        headers: dossierReadHeaders("research"),
        signal: controller.signal
      });
      if (controller.signal.aborted) return;
      if (sequence < appliedSequence.current) {
        terminal = true;
        return;
      }
      if (result.kind === "refused") {
        if (result.response.status === 409) {
          answered();
          setStatus(researchingStatus);
          schedulePoll();
          return;
        }
        // Only the read after completion shows the linked characters, so a
        // transient failure asks the job again rather than being the last word.
        if (isTransientRefusal(result.response, result.body)) {
          retryAfterFailure(
            apiError(result.response, result.body),
            retryAfterMilliseconds(result.response)
          );
          return;
        }
        appliedSequence.current = sequence;
        setError(apiError(result.response, result.body));
      } else if (result.kind === "unexpected") {
        appliedSequence.current = sequence;
        setError(unexpectedDossierMessage);
      } else {
        answered();
        showDossier(result.data, { sequence });
      }
      terminal = true;
      clearScheduledPoll();
      setStatus(null);
    }

    async function pollJob() {
      if (stopped || terminal || document.visibilityState === "hidden") return;
      if (inFlight) {
        pendingResume = true;
        return;
      }
      if (performance.now() < notBefore) {
        scheduleRead(0);
        return;
      }
      inFlight = true;
      try {
        const result = await fetchDossierApi(
          jobApi,
          dossierResearchStatusSchema,
          { cache: "no-store", signal: controller.signal },
          { endpoint: "dossier_research_status" }
        );
        if (stopped || controller.signal.aborted) return;
        if (
          result.kind === "refused" &&
          isTransientRefusal(result.response, result.body)
        ) {
          retryAfterFailure(
            apiError(result.response, result.body),
            retryAfterMilliseconds(result.response)
          );
          return;
        }
        if (result.kind !== "ok") {
          terminal = true;
          clearScheduledPoll();
          if (silentGroupStart.current) {
            setStatus(null);
            return;
          }
          setError(
            result.kind === "refused"
              ? apiError(result.response, result.body)
              : unexpectedResearchMessage
          );
          setStatus(null);
          return;
        }
        const job = result.data;
        answered();
        if (job.status === "complete") {
          await readExpandedDossier();
          return;
        }
        if (job.status === "failed") {
          terminal = true;
          clearScheduledPoll();
          if (silentGroupStart.current) {
            setStatus(null);
            return;
          }
          setResearchFailed(true);
          setError(
            job.error?.message ??
              "The applicant research could not be completed."
          );
          setStatus(null);
          return;
        }
        if (activeJobStates.has(job.status)) schedulePoll();
      } catch (caught) {
        if (isAbortError(caught) || stopped) return;
        retryAfterFailure("The applicant research status could not be loaded.");
      } finally {
        inFlight = false;
        if (pendingResume) {
          pendingResume = false;
          scheduleRead(0);
        }
      }
    }

    function onVisibilityChange() {
      clearScheduledPoll();
      if (stopped || terminal || document.visibilityState === "hidden") return;
      if (inFlight) pendingResume = true;
      else scheduleRead(0);
    }

    document.addEventListener("visibilitychange", onVisibilityChange);
    void pollJob();

    return () => {
      stopped = true;
      document.removeEventListener("visibilitychange", onVisibilityChange);
      controller.abort();
      clearScheduledPoll();
    };
  }, [activeJobId, dossierApi, showDossier, readFullDossier]);

  const readDossierPoll = useCallback(
    async (
      signal: AbortSignal
    ): Promise<
      PollReadResult<{ dossier: ApplicantDossier; sequence: number }>
    > => {
      const watched = runWatch.watching();
      const resumeDue = resumeDueSince(
        lastRead.current.dossier,
        lastRead.current.at,
        Date.now()
      );
      if (watched.length > 0 && !resumeDue && !connectionsWatch.due()) {
        const sequenceAtStart = appliedSequence.current;
        const fullDossierAtStart = lastRead.current.dossier;
        let progress: DossierApiResult<EvidenceRunProgressResponse>;
        try {
          // No credentials: the route reads no provider, so the visitor's
          // keys have no reason to travel with every ask.
          progress = await parseDossierResponse(
            fetch(
              evidenceRunsApiPath(
                watched,
                hasLiveTierSearch(lastRead.current.dossier)
              ),
              {
                cache: "no-store",
                signal
              }
            ),
            evidenceRunProgressResponseSchema,
            { endpoint: "dossier_evidence_runs" }
          );
        } catch (caught) {
          if (!signal.aborted) setPollUnavailable(true);
          throw caught;
        }
        if (signal.aborted) return { kind: "retry" };
        if (
          sequenceAtStart !== appliedSequence.current ||
          fullDossierAtStart !== lastRead.current.dossier ||
          watched !== runWatch.watching()
        )
          return { kind: "retry", retryAfterMs: 0 };
        if (progress.kind === "ok") {
          const runs = progress.data.runs;
          const returned = new Set(runs.map((run) => run.id));
          setDossier((current) => {
            if (
              !current ||
              (current !== fullDossierAtStart &&
                current !== patchedDossier.current) ||
              signal.aborted ||
              sequenceAtStart !== appliedSequence.current ||
              fullDossierAtStart !== lastRead.current.dossier ||
              watched !== runWatch.watching()
            )
              return current;
            const patched = patchEvidenceProgress(
              current,
              runs,
              watched.some((id) => !returned.has(id))
            );
            if (patched !== current) patchedDossier.current = patched;
            return patched;
          });
          const decision = runWatch.observe(progress.data.runs);
          if (decision.kind === "unchanged") {
            setPollUnavailable(false);
            return {
              kind: "unchanged",
              delayMs: connectionsWatch.within(decision.delayMs)
            };
          }
        } else if (
          progress.kind === "refused" &&
          progress.response.status === 429
        ) {
          setPollUnavailable(true);
          return {
            kind: "retry",
            retryAfterMs: retryAfterMilliseconds(progress.response)
          };
        }
        // Anything else is answered by a full read, which reports its own
        // failures the way it always has.
      }
      const sequence = ++requestSequence.current;
      const fullReadStartedAt = performance.now();
      let result: DossierApiResult<ApplicantDossier>;
      try {
        result = await readFullDossier(dossierApi, {
          cache: "no-store",
          headers: dossierReadHeaders("poll"),
          signal
        });
      } catch (caught) {
        if (!signal.aborted && sequence >= appliedSequence.current)
          setPollUnavailable(true);
        throw caught;
      }
      if (signal.aborted || sequence < appliedSequence.current)
        return { kind: "retry" };
      if (result.kind === "ok") {
        // Watched now, not after the render: the next ask can start first.
        const runIds = result.data.evidenceRunIds ?? [];
        const delayMs = runWatch.fullRead(
          runIds,
          performance.now() - fullReadStartedAt
        );
        const connectionsPending = result.data.connectionsPending === true;
        connectionsWatch.shown(connectionsPending);
        polledDossier.current = result.data;
        lastRead.current = { dossier: result.data, at: Date.now() };
        return {
          kind: "snapshot",
          value: { dossier: result.data, sequence },
          // Runs to watch: ask after them next rather than on the backoff.
          delayMs:
            runIds.length > 0
              ? connectionsWatch.within(delayMs)
              : connectionsPending
                ? connectionsWatch.within(Infinity)
                : undefined
        };
      }
      if (result.kind === "refused") {
        setPollUnavailable(true);
        if (result.response.status === 429) {
          return {
            kind: "retry",
            retryAfterMs: retryAfterMilliseconds(result.response)
          };
        }
        if (result.response.status >= 500) return { kind: "retry" };
        terminalPollError.current = apiError(result.response, result.body);
      } else {
        terminalPollError.current = unexpectedDossierMessage;
      }
      appliedSequence.current = sequence;
      return { kind: "terminal", response: result.response };
    },
    [connectionsWatch, dossierApi, runWatch, readFullDossier]
  );

  const applyFreshDossier = useCallback(
    (snapshot: { dossier: ApplicantDossier; sequence: number }) => {
      if (snapshot.sequence < appliedSequence.current) return;
      showDossier(snapshot.dossier, { sequence: snapshot.sequence });
      setPollUnavailable(false);
    },
    [showDossier]
  );

  const applyDossierError = useCallback(() => {
    setError(terminalPollError.current);
    setPollUnavailable(true);
    setPollStopped(true);
  }, []);

  // Wakes the poll when partial evidence reaches its retry time. The read
  // that follows is the one that queues the next run, so from there the row
  // reports it waiting and the poll follows it as any other collection.
  // Measured against the clock the poll is judged by, not against now: a
  // snapshot can arrive with a retry time already behind the wall clock -- a
  // slow read, or a client clock ahead of the server's -- and that one is due
  // at once rather than never.
  useEffect(() => {
    const resumesAt = nextEvidenceResume(dossier, evidenceClock);
    if (resumesAt === null) return;
    const timeout = setTimeout(
      () => setEvidenceClock(Date.now()),
      Math.min(Math.max(0, resumesAt - Date.now()), maxTimerDelayMs)
    );
    return () => clearTimeout(timeout);
  }, [dossier, evidenceClock]);

  const liveEvidence = hasLiveEvidence(dossier, evidenceClock);
  useAuthoritativePoll({
    active:
      canAddCharacters &&
      !pollStopped &&
      (liveEvidence ||
        hasLiveTierSearch(dossier) ||
        dossier?.connectionsPending === true),
    // Runs to watch are asked after at once, which also records where they
    // were as the dossier was read.
    firstDelayMs: dossier?.evidenceRunIds?.length ? 0 : undefined,
    read: readDossierPoll,
    onSnapshot: applyFreshDossier,
    onTerminalError: applyDossierError
  });

  // The limit is the caller's, not a tier's, so one refusal holds every tier
  // until it resets (#853). With no time given nothing is held: the page
  // could not say when to let go.
  const [tierLimit, setTierLimit] = useState<TierSearchLimit | null>(null);
  useEffect(() => {
    if (!tierLimit || tierLimit.over || tierLimit.retryAt === null) return;
    const { retryAt } = tierLimit;
    const timeout = setTimeout(
      () => setTierLimit({ retryAt, over: Date.now() >= retryAt }),
      Math.min(Math.max(0, retryAt - Date.now()), maxTimerDelayMs)
    );
    return () => clearTimeout(timeout);
  }, [tierLimit]);
  const collecting = useMemo(
    () => collectingCharacters(dossier?.characters ?? []),
    [dossier]
  );

  // Stable while nothing they show has changed, so that a notice, a failed poll
  // or a passing retry time does not render the memoised sections again (#831).
  const tierSearchContext = useMemo(
    () => ({
      collecting,
      // Polling that stopped sees nothing finish, so it must not hold a button
      // only it could release.
      holdFor: (raidId: string) =>
        pollStopped || !dossier ? null : tierSearchHold(dossier, raidId),
      limit: tierLimit
    }),
    [collecting, dossier, pollStopped, tierLimit]
  );
  const searchTier = useCallback(
    async (raidId: string) => {
      // 409 (busy, or nothing to search from) and 503 (no search could be
      // queued) are answers, with each character's outcome; anything else
      // unexpected is not.
      const result = await fetchDossierApi(
        dossierApiPath(identity, "tiers", raidId, "search"),
        dossierTierSearchResponseSchema,
        { method: "POST" },
        { answers: [409, 503], endpoint: "dossier_tier_search" }
      );
      if (result.kind === "refused" && result.response.status === 429) {
        setTierLimit({
          retryAt: retryAtFrom(result.response),
          over: false
        });
        return null;
      }
      if (result.kind !== "ok") {
        throw new Error("tier_search_failed");
      }
      setTierLimit(null);
      // Re-read so the tier shows the search in flight, or what the characters
      // are busy with, and the page's polling follows it.
      if (result.data.state === "queued" || result.data.state === "running")
        await refreshDossier("tier-search");
      // A busy answer already gives its reason, so a failed re-read must not
      // replace it with a failure.
      if (result.data.state === "busy")
        await refreshDossier("tier-search").catch(() => {});
      return result.data;
    },
    [identity, refreshDossier]
  );
  const characterAdded = useCallback(
    (added: AddedConnectedCharacter) => {
      const name = formatCharacterDisplayName(added.key.name);
      setNotice(
        added.queued
          ? `${name} has been added and is being researched.`
          : `${name} has been added to this dossier.`
      );
      void refreshDossier();
    },
    [refreshDossier]
  );
  const charactersChanged = useCallback(
    (change: ConnectedCharacterChange) => {
      const name = formatCharacterDisplayName(change.displayName);
      setNotice(
        change.kind === "removed"
          ? `${name} has been removed from this dossier.`
          : change.kind === "rejected"
            ? `${name} has been separated from this dossier as not the same person.`
            : change.kind === "excluded"
              ? `${name} is excluded from this dossier.`
              : change.kind === "alias_added"
                ? `Historic alias linked to ${name}. Evidence is being re-collected.`
                : change.kind === "alias_removed"
                  ? `Historic alias removed from ${name}. Evidence is being re-collected.`
                  : `${name} is included in this dossier again.`
      );
      void refreshDossier();
    },
    [refreshDossier]
  );

  const visibleError = error ?? initialError;
  const research = dossier?.research;
  const rootOnly = isRootOnly(dossier);
  const rootCharacter = dossier?.characters.find(
    (character) =>
      canonicalCharacterId(character.key) === canonicalCharacterId(identity)
  );
  const rootDisplayName = rootCharacter?.displayName ?? identity.name;
  const visibleResearch =
    research && rootOnly && researchFailed
      ? {
          ...research,
          message:
            "Linked-character research failed; this evidence covers only the submitted character."
        }
      : research;

  // generateMetadata titles the tab from the route alone, because the guild is
  // only known once the dossier lands.
  const rootGuild = rootCharacter?.guild;
  // The layout's "%s · Who" template applies to metadata, not to an assigned
  // title, so this carries the suffix itself.
  const guildTitle = rootGuild
    ? `${dossierTitle(identity, rootGuild)} · Who`
    : null;
  useEffect(() => {
    if (!guildTitle) return;
    // The route's own metadata commits during hydration and can land after this
    // effect, and rendering a <title> here loses to it outright: the head keeps
    // both and the document takes the first. Reassert instead of racing, so the
    // guild survives whenever that commit happens.
    const apply = () => {
      if (document.title !== guildTitle) document.title = guildTitle;
    };
    apply();
    const observer = new MutationObserver(apply);
    observer.observe(document.head, {
      subtree: true,
      childList: true,
      characterData: true
    });
    return () => observer.disconnect();
  }, [guildTitle]);

  return (
    <DossierCharacterProvider
      characters={dossier?.characters ?? []}
      current={identity}
    >
      <main className="page-shell dossier-page">
        <DossierEvidenceAnnouncer dossier={dossier} ref={announcer} />
        {frozenEvidencePath ? null : (
          <DossierLoadReporter
            characterCount={dossier ? dossier.characters.length : null}
            researching={activeJobId !== null}
            rootOnly={rootOnly}
            pollUnavailable={pollUnavailable}
            unreachable={visibleError === unreachableDossierMessage}
          />
        )}
        <header className="dossier-heading">
          <div ref={identityRef}>
            <p className="eyebrow">Applicant dossier</p>
            <h1>
              <span className="dossier-character-name-line">
                <DossierCharacterName character={identity} showGuild />
              </span>
            </h1>
            <p className="identity-meta">
              {identity.region.toUpperCase()} · {identity.realm}
            </p>
            {dossier?.limitations.map((limitation, index) =>
              limitation.retryAt ? (
                <DossierRateLimitCountdown
                  key={`${limitation.source}-${limitation.code}-${index}`}
                  retryAt={limitation.retryAt}
                  source={limitation.source}
                />
              ) : null
            )}
          </div>
          <div className="dossier-heading-actions">
            <CharacterProfileLinks
              character={{ key: identity, displayName: rootDisplayName }}
            />
            {canAddCharacters ? (
              <DossierRefreshControl
                busy={liveEvidence && !pollUnavailable}
                lastCollectedAt={dossier?.lastCollectedAt ?? null}
                onRefresh={async () => {
                  announcer.current?.clear();
                  const result = await fetchDossierApi(
                    dossierApiPath(identity, "refresh"),
                    dossierRefreshResponseSchema,
                    { method: "POST" },
                    { endpoint: "dossier_refresh" }
                  );
                  if (result.kind !== "ok") throw new Error("refresh_failed");
                  await refreshDossier();
                  return result.data;
                }}
              />
            ) : null}
          </div>
        </header>
        <DossierHeaderIdentity headingRef={identityRef} identity={identity} />

        {visibleResearch ? (
          <DossierResearchState research={visibleResearch} />
        ) : null}
        {status && !dossier ? (
          <p className="dossier-status" role="status">
            <svg
              aria-hidden="true"
              className="dossier-loading-spinner"
              viewBox="0 0 24 24"
            >
              <circle cx="12" cy="12" r="8" />
            </svg>
            <span>{status}</span>
          </p>
        ) : null}
        {visibleError ? (
          <p className="view-error" role="alert">
            {visibleError}
          </p>
        ) : null}
        {notice ? (
          <p className="dossier-notice" role="status">
            {notice}
          </p>
        ) : null}

        {dossier ? (
          <div className="dossier-navigation-layout">
            <DossierSectionNavigation
              raids={dossier.raids}
              hasGuildHistory={dossier.guildHistory !== undefined}
              hasLimitations={dossier.limitations.length > 0}
              landOnFragment={initialDossier ? undefined : pageUntouched}
            />
            <div className="dossier-layout">
              <DossierCharacterList
                canAddCharacters={canAddCharacters}
                characters={dossier.characters}
                onCharacterAdded={characterAdded}
                onCharactersChanged={charactersChanged}
                root={dossier.root}
                visibility={visibility}
              />
              {canAddCharacters && dossier.rejected?.length ? (
                <DossierRejectedList
                  rejected={dossier.rejected}
                  root={dossier.root}
                  onUndone={(displayName) => {
                    setNotice(
                      `${formatCharacterDisplayName(displayName)} is no longer marked as not the same person.`
                    );
                    void refreshDossier();
                  }}
                />
              ) : null}
              <DossierCuttingEdgeList
                cuttingEdges={dossier.cuttingEdges}
                limitations={dossier.limitations}
              />
              {topOnly ? (
                <p className="dossier-status" role="status">
                  Loading the rest of the dossier…
                </p>
              ) : null}
              <LongSections>
                {dossier.guildHistory && !topOnly ? (
                  <DossierGuildHistory
                    characters={dossier.characters}
                    filter={filter}
                    guildHistory={dossier.guildHistory}
                    {...(dossier.killedWith
                      ? { killedWith: dossier.killedWith }
                      : {})}
                  />
                ) : null}
                {topOnly ? null : (
                  <DossierRaidList
                    filter={filter}
                    onShowAllCharacters={visibility.showAll}
                    raids={dossier.raids}
                    evidence={evidenceStore}
                    loading={liveEvidence}
                    limitations={dossier.limitations}
                    {...(canAddCharacters
                      ? { tierSearchContext, onSearchTier: searchTier }
                      : {})}
                  />
                )}
              </LongSections>
              <DossierLimitations limitations={dossier.limitations} />
            </div>
          </div>
        ) : null}
      </main>
    </DossierCharacterProvider>
  );
}
