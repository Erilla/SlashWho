"use client";

// Only operators load this page, so it keeps the full schema.
// eslint-disable-next-line @typescript-eslint/no-restricted-imports
import {
  collectionMonitorCompletedLimitMax,
  collectionMonitorCompletedPageSize,
  collectionMonitorFailedLimitMax,
  collectionMonitorFailedPageSize,
  collectionMonitorResponseSchema,
  type CollectionMonitorResponse
} from "@slashwho/contracts";
import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";

import {
  type PollReadResult,
  retryAfterMilliseconds,
  useAuthoritativePoll
} from "../../../lib/use-authoritative-poll";

import { CollectionProgress } from "../../../components/collection-progress";
import { formatUtcDateTime } from "../../../lib/date-format";
import { dossierPath } from "../../../lib/dossier-path";

function characterText(character: {
  region: string;
  realm: string;
  name: string;
}): string {
  return `${character.name} — ${character.realm} (${character.region.toUpperCase()})`;
}

function CharacterCell({
  character
}: Readonly<{
  character: CollectionMonitorResponse["inFlight"][number]["character"];
}>) {
  return (
    <th scope="row">
      <Link
        className="collection-monitor-character"
        href={dossierPath(character)}
      >
        {characterText(character)}
      </Link>
    </th>
  );
}

/**
 * The dossier root a run was reserved for: the character whose search it
 * serves. A refresh, a rebuild, the resume sweep and every run from before
 * roots were recorded have none, and say so rather than showing a guess.
 */
function RootCell({
  root
}: Readonly<{
  root: CollectionMonitorResponse["inFlight"][number]["root"];
}>) {
  if (root === null) {
    return (
      <td>
        <span aria-hidden="true">—</span>
        <span className="visually-hidden">No root recorded</span>
      </td>
    );
  }
  return (
    <td>
      <Link className="collection-monitor-character" href={dossierPath(root)}>
        {characterText(root)}
      </Link>
    </td>
  );
}

function characterKey(character: {
  region: string;
  realm: string;
  name: string;
}): string {
  return `${character.region}:${character.realm}:${character.name}`;
}

function dateTime(value: string | null): React.ReactNode {
  if (value === null) return "—";
  return <time dateTime={value}>{formatUtcDateTime(value)}</time>;
}

function duration(seconds: number | null): string {
  if (seconds === null) return "—";
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const remainingMinutes = minutes % 60;
  return remainingMinutes === 0
    ? `${hours}h`
    : `${hours}h ${remainingMinutes}m`;
}

function code(value: string | null): React.ReactNode {
  return value === null ? "—" : <code>{value}</code>;
}

type DiscoverySweep =
  CollectionMonitorResponse["discoveryRuns"][number]["sweep"];

const sweepLabels: Record<DiscoverySweep["state"], string> = {
  none: "No sweep",
  not_started: "Not started",
  sweeping: "Sweeping",
  waiting_budget: "Waiting for the hourly budget",
  waiting_turn: "Waiting for its next cycle",
  retrying: "Retrying",
  interrupted: "Interrupted, waiting to resume",
  sealed: "Sealed",
  sealed_time_unknown: "Sealed",
  abandoned: "Abandoned",
  replaced: "Replaced by a newer run",
  ended_early: "Ended early",
  failed: "Failed"
};

/** Where the run's sweep chain stands, and since or until when (#884). */
function SweepCell({ sweep }: Readonly<{ sweep: DiscoverySweep }>) {
  return (
    <td>
      {sweepLabels[sweep.state]}
      {sweep.state === "sweeping"
        ? `, cycle ${sweep.publishedCycles + 1}`
        : null}
      {sweep.since === null ? null : <> since {dateTime(sweep.since)}</>}
      {sweep.retryAt === null ? null : <> at {dateTime(sweep.retryAt)}</>}
    </td>
  );
}

/** The settled tables, each of which pages in older runs on its own. */
type PagedTable = "completed" | "failed";

/** How many runs of each settled table a snapshot was read to. */
type MonitorDepth = Readonly<Record<PagedTable, number>>;

const pageSizes: MonitorDepth = {
  completed: collectionMonitorCompletedPageSize,
  failed: collectionMonitorFailedPageSize
};

const depthLimits: MonitorDepth = {
  completed: collectionMonitorCompletedLimitMax,
  failed: collectionMonitorFailedLimitMax
};

async function readMonitor(
  signal: AbortSignal,
  depth: MonitorDepth
): Promise<PollReadResult<CollectionMonitorResponse>> {
  const response = await fetch(
    `/api/operations/collection-monitor?completedLimit=${depth.completed}&failedLimit=${depth.failed}`,
    { cache: "no-store", signal }
  );

  if (!response.ok) {
    if (response.status === 429) {
      return { kind: "retry", retryAfterMs: retryAfterMilliseconds(response) };
    }
    if (response.status >= 500) return { kind: "retry" };
    return { kind: "terminal", response };
  }

  const body: unknown = await response.json().catch(() => null);
  const parsed = collectionMonitorResponseSchema.safeParse(body);
  return parsed.success
    ? { kind: "snapshot", value: parsed.data }
    : { kind: "terminal", response };
}

/** A polled snapshot and the depth it was read at. */
type PolledMonitor = Readonly<{
  monitor: CollectionMonitorResponse;
  depth: MonitorDepth;
}>;

type TerminalRun = Readonly<{
  name: string;
  state: "complete" | "partial" | "failed";
  at: number;
}>;

/** When a run settled; one with no recorded time sorts as the oldest. */
function settledAt(value: string | null | undefined): number {
  return value ? Date.parse(value) : Number.NEGATIVE_INFINITY;
}

/** Each listed character's most recently settled run. */
function newestTerminalRuns(
  monitor: CollectionMonitorResponse
): Map<string, TerminalRun> {
  const newest = new Map<string, TerminalRun>();
  const add = (
    character: { region: string; realm: string; name: string },
    state: TerminalRun["state"],
    at: number
  ) => {
    const key = characterKey(character);
    const known = newest.get(key);
    if (known && known.at >= at) return;
    newest.set(key, { name: character.name, state, at });
  };
  for (const run of monitor.completed) {
    add(run.character, run.state, settledAt(run.completedAt));
  }
  for (const run of monitor.failed) {
    add(run.character, "failed", settledAt(run.stoppedAt));
  }
  return newest;
}

/**
 * Whether a run may simply have been past the end of the previous snapshot's
 * list. Both lists are bounded and newest first, so a run no newer than the
 * last one listed was there to be paged in, and has not just settled.
 */
function wasBeyondList(
  previous: CollectionMonitorResponse,
  run: TerminalRun
): boolean {
  return run.state === "failed"
    ? previous.hasMoreFailed &&
        run.at <= settledAt(previous.failed.at(-1)?.stoppedAt)
    : previous.hasMoreCompleted &&
        run.at <= settledAt(previous.completed.at(-1)?.completedAt);
}

/**
 * Announces the characters whose newest run settled since the last snapshot.
 * A run entering or leaving a bounded list is not itself a transition: when a
 * failure drops off, an older completion of that character is all that is left
 * listed, and must not be announced as news.
 */
function publicationAnnouncement(
  previous: CollectionMonitorResponse,
  next: CollectionMonitorResponse
): string | null {
  const before = newestTerminalRuns(previous);
  const announcements: string[] = [];
  for (const [key, current] of newestTerminalRuns(next)) {
    const known = before.get(key);
    if (known && (known.state === current.state || current.at <= known.at)) {
      continue;
    }
    if (wasBeyondList(previous, current)) continue;
    announcements.push(`${current.name} collection is ${current.state}.`);
  }
  return announcements.length === 0 ? null : announcements.join(" ");
}

function terminalErrorMessage(response: Response): string {
  if (response.status === 401 || response.status === 403) {
    return "Your operator session is no longer authorized.";
  }
  if (response.status === 404)
    return "The collection monitor is no longer available.";
  return "The collection monitor returned an unexpected response.";
}

/**
 * Presses "Load more" once it scrolls within reach of the bottom of its capped
 * table, so scrolling alone pages in older runs. The button stays a
 * real control for keyboard users and for browsers without the observer.
 */
function useLoadMoreWhenVisible(
  root: React.RefObject<HTMLElement | null>,
  target: React.RefObject<HTMLElement | null>,
  onVisible: (() => void) | undefined
): void {
  const onVisibleRef = useRef(onVisible);
  onVisibleRef.current = onVisible;
  const enabled = onVisible !== undefined;

  useEffect(() => {
    const element = target.current;
    if (!enabled || !element || typeof IntersectionObserver === "undefined") {
      return;
    }
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry?.isIntersecting) onVisibleRef.current?.();
      },
      { root: root.current, rootMargin: "0px 0px 200px 0px" }
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, [enabled, root, target]);
}

type LoadOlderRunsProps = Readonly<{
  /** True while this table's older runs are being read. */
  loading?: boolean;
  /** True while either table is being read; only one is at a time. */
  busy?: boolean;
  /** False after a failed page, so only a deliberate press retries it. */
  autoLoad?: boolean;
  /** Absent when no older runs can be loaded. */
  onLoad?: (() => void) | undefined;
}>;

const loadOlderLabels: Record<
  PagedTable,
  Readonly<{ load: string; loading: string }>
> = {
  completed: { load: "Load older runs", loading: "Loading older runs…" },
  failed: {
    load: "Load older failed runs",
    loading: "Loading older failed runs…"
  }
};

/** The end of a settled table whose older runs are not all listed. */
function LoadOlderRuns({
  table,
  shown,
  scrollRef,
  loading = false,
  busy = false,
  autoLoad = true,
  onLoad
}: LoadOlderRunsProps &
  Readonly<{
    table: PagedTable;
    shown: number;
    scrollRef: React.RefObject<HTMLElement | null>;
  }>) {
  const buttonRef = useRef<HTMLButtonElement>(null);
  useLoadMoreWhenVisible(
    scrollRef,
    buttonRef,
    autoLoad && !busy ? onLoad : undefined
  );
  const labels = loadOlderLabels[table];

  return (
    <div className="collection-monitor-load-more">
      {onLoad ? (
        <button
          className="secondary-button"
          disabled={busy}
          onClick={onLoad}
          ref={buttonRef}
          type="button"
        >
          {loading ? labels.loading : labels.load}
        </button>
      ) : (
        <p>
          Showing the latest {shown.toLocaleString("en-GB")} {table} runs.
        </p>
      )}
    </div>
  );
}

export function CollectionMonitorView({
  monitor,
  loadOlder = {}
}: Readonly<{
  monitor: CollectionMonitorResponse;
  loadOlder?: Readonly<Partial<Record<PagedTable, LoadOlderRunsProps>>>;
}>) {
  const completedScrollRef = useRef<HTMLDivElement>(null);
  const failedScrollRef = useRef<HTMLDivElement>(null);

  return (
    <main className="page-shell collection-monitor-page">
      <div className="collection-monitor-heading">
        <div>
          <h1>Collection monitor</h1>
          <p>
            Operator view of persisted discovery and character evidence runs.
          </p>
        </div>
        <p>
          Updated <span className="visually-hidden">at </span>
          {dateTime(monitor.generatedAt)}
        </p>
      </div>

      <section className="collection-monitor-section">
        <h2 id="collection-monitor-in-flight">In flight and pending</h2>
        <div
          aria-labelledby="collection-monitor-in-flight"
          className="collection-monitor-table-scroll collection-monitor-table-scroll--capped"
          role="region"
          tabIndex={0}
        >
          <table aria-labelledby="collection-monitor-in-flight">
            <thead>
              <tr>
                <th scope="col">Character</th>
                <th scope="col">Started by</th>
                <th scope="col">Status</th>
                <th scope="col">Origin</th>
                <th scope="col">Step</th>
                <th scope="col">Attempt</th>
                <th scope="col">Started</th>
                <th scope="col">Elapsed</th>
                <th scope="col">Retry after</th>
              </tr>
            </thead>
            <tbody>
              {monitor.inFlight.length === 0 ? (
                <tr>
                  <td colSpan={9}>
                    No evidence runs are in flight or pending.
                  </td>
                </tr>
              ) : (
                monitor.inFlight.map((run) => (
                  <tr key={characterKey(run.character)}>
                    <CharacterCell character={run.character} />
                    <RootCell root={run.root} />
                    <td>
                      <span className="state-badge" data-state={run.status}>
                        {run.status}
                      </span>
                    </td>
                    <td>{code(run.origin)}</td>
                    <td>
                      {run.collectionProgress ? (
                        <CollectionProgress
                          announce={false}
                          phases={run.collectionProgress}
                          subject={characterText(run.character)}
                        />
                      ) : null}
                    </td>
                    <td>{run.attempt}</td>
                    <td>{dateTime(run.startedAt)}</td>
                    <td>{duration(run.elapsedSeconds)}</td>
                    <td>{dateTime(run.retryAfterAt)}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>

      <section className="collection-monitor-section">
        <h2 id="collection-monitor-completed">Completed</h2>
        <div
          aria-labelledby="collection-monitor-completed"
          className="collection-monitor-table-scroll collection-monitor-table-scroll--capped"
          ref={completedScrollRef}
          role="region"
          tabIndex={0}
        >
          <table aria-labelledby="collection-monitor-completed">
            <thead>
              <tr>
                <th scope="col">Character</th>
                <th scope="col">Started by</th>
                <th scope="col">State</th>
                <th scope="col">Origin</th>
                <th scope="col">Limitation</th>
                <th scope="col">Parse limitation</th>
                <th scope="col">Completed</th>
                <th scope="col">Evidence version</th>
              </tr>
            </thead>
            <tbody>
              {monitor.completed.length === 0 ? (
                <tr>
                  <td colSpan={8}>No completed evidence runs.</td>
                </tr>
              ) : (
                monitor.completed.map((run, index) => (
                  <tr
                    key={`${characterKey(run.character)}:${run.completedAt ?? index}`}
                  >
                    <CharacterCell character={run.character} />
                    <RootCell root={run.root} />
                    <td>
                      <span className="state-badge" data-state={run.state}>
                        {run.state}
                      </span>
                    </td>
                    <td>{code(run.origin)}</td>
                    <td>{code(run.limitationCode)}</td>
                    <td>{code(run.parseLimitationCode)}</td>
                    <td>{dateTime(run.completedAt)}</td>
                    <td>{run.evidenceVersion}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
          {monitor.hasMoreCompleted ? (
            <LoadOlderRuns
              {...loadOlder.completed}
              scrollRef={completedScrollRef}
              shown={monitor.completed.length}
              table="completed"
            />
          ) : null}
        </div>
      </section>

      <section className="collection-monitor-section">
        <h2 id="collection-monitor-failed">Failed</h2>
        <div
          aria-labelledby="collection-monitor-failed"
          className="collection-monitor-table-scroll collection-monitor-table-scroll--capped"
          ref={failedScrollRef}
          role="region"
          tabIndex={0}
        >
          <table aria-labelledby="collection-monitor-failed">
            <thead>
              <tr>
                <th scope="col">Character</th>
                <th scope="col">Started by</th>
                <th scope="col">Origin</th>
                <th scope="col">Error</th>
                <th scope="col">Stopped</th>
              </tr>
            </thead>
            <tbody>
              {monitor.failed.length === 0 ? (
                <tr>
                  <td colSpan={5}>No failed evidence runs.</td>
                </tr>
              ) : (
                monitor.failed.map((run, index) => (
                  <tr
                    key={`${characterKey(run.character)}:${run.stoppedAt ?? index}`}
                  >
                    <CharacterCell character={run.character} />
                    <RootCell root={run.root} />
                    <td>{code(run.origin)}</td>
                    <td>{code(run.errorCode)}</td>
                    <td>{dateTime(run.stoppedAt)}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
          {monitor.hasMoreFailed ? (
            <LoadOlderRuns
              {...loadOlder.failed}
              scrollRef={failedScrollRef}
              shown={monitor.failed.length}
              table="failed"
            />
          ) : null}
        </div>
      </section>

      <section className="collection-monitor-section">
        <h2 id="collection-monitor-discovery-runs">Discovery runs</h2>
        <div
          aria-labelledby="collection-monitor-discovery-runs"
          className="collection-monitor-table-scroll collection-monitor-table-scroll--capped"
          role="region"
          tabIndex={0}
        >
          <table aria-labelledby="collection-monitor-discovery-runs">
            <thead>
              <tr>
                <th scope="col">Character</th>
                <th scope="col">Started from</th>
                <th scope="col">Status</th>
                <th scope="col">Requested</th>
                <th scope="col">Started</th>
                <th scope="col">First result</th>
                <th scope="col">Sweep</th>
                <th scope="col">Sealed</th>
                <th scope="col">Cycles</th>
                <th scope="col">Requests charged</th>
                <th scope="col">Attempt</th>
                <th scope="col">Error</th>
                <th scope="col">Sweep released</th>
              </tr>
            </thead>
            <tbody>
              {monitor.discoveryRuns.length === 0 ? (
                <tr>
                  <td colSpan={13}>No discovery runs have been requested.</td>
                </tr>
              ) : (
                monitor.discoveryRuns.map((run) => (
                  <tr key={`${characterKey(run.character)}:${run.requestedAt}`}>
                    <CharacterCell character={run.character} />
                    <td>
                      {run.startedFrom === null
                        ? "Not recorded"
                        : code(run.startedFrom)}
                    </td>
                    <td>
                      <span className="state-badge" data-state={run.status}>
                        {run.status}
                      </span>
                    </td>
                    <td>{dateTime(run.requestedAt)}</td>
                    <td>{dateTime(run.startedAt)}</td>
                    <td>{dateTime(run.completedAt)}</td>
                    <SweepCell sweep={run.sweep} />
                    <td>
                      {run.sweep.state === "sealed_time_unknown"
                        ? "Time not recorded"
                        : dateTime(run.sweep.sealedAt)}
                    </td>
                    <td>
                      {run.sweep.chargedRequests === null
                        ? "—"
                        : run.sweep.publishedCycles}
                    </td>
                    <td>{run.sweep.chargedRequests ?? "—"}</td>
                    <td>{run.attempt}</td>
                    <td>{code(run.errorCode)}</td>
                    <td>{code(run.fingerprintReleaseReason)}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>
    </main>
  );
}

export function CollectionMonitorClient({
  initialMonitor
}: Readonly<{ initialMonitor: CollectionMonitorResponse }>) {
  const [monitor, setMonitor] = useState(initialMonitor);
  const [announcement, setAnnouncement] = useState("");
  const [error, setError] = useState<string | null>(null);
  const monitorRef = useRef(initialMonitor);
  const [depth, setDepth] = useState(pageSizes);
  const depthRef = useRef(depth);
  const [loadingTable, setLoadingTable] = useState<PagedTable | null>(null);
  const loadingRef = useRef(false);
  const [autoLoad, setAutoLoad] = useState({ completed: true, failed: true });

  const onSnapshot = useCallback((snapshot: CollectionMonitorResponse) => {
    const nextAnnouncement = publicationAnnouncement(
      monitorRef.current,
      snapshot
    );
    monitorRef.current = snapshot;
    setMonitor(snapshot);
    setError(null);
    if (nextAnnouncement) setAnnouncement(nextAnnouncement);
  }, []);

  const onTerminalError = useCallback((response: Response) => {
    setError(terminalErrorMessage(response));
  }, []);

  // Each poll carries the depth it asked for: a poll already in flight when
  // older runs are loaded was read shallower, and must not undo that page.
  const readCurrentMonitor = useCallback(
    async (signal: AbortSignal): Promise<PollReadResult<PolledMonitor>> => {
      const depth = depthRef.current;
      const result = await readMonitor(signal, depth);
      return result.kind === "snapshot"
        ? { kind: "snapshot", value: { monitor: result.value, depth } }
        : result;
    },
    []
  );

  const onPolledSnapshot = useCallback(
    ({ monitor: snapshot, depth }: PolledMonitor) => {
      if (
        depth.completed < depthRef.current.completed ||
        depth.failed < depthRef.current.failed
      ) {
        return;
      }
      onSnapshot(snapshot);
    },
    [onSnapshot]
  );

  useAuthoritativePoll({
    active: monitor.hasActiveRuns,
    read: readCurrentMonitor,
    onSnapshot: onPolledSnapshot,
    onTerminalError
  });

  const loadOlderRuns = useCallback(
    async (table: PagedTable) => {
      // One at a time: each load carries the other table's depth, so two that
      // overlapped would undo each other's page.
      if (loadingRef.current) return;
      loadingRef.current = true;
      const nextDepth = {
        ...depthRef.current,
        [table]: Math.min(
          depthLimits[table],
          depthRef.current[table] + pageSizes[table]
        )
      };
      setLoadingTable(table);
      setAutoLoad((current) => ({ ...current, [table]: true }));
      let loaded = false;
      try {
        const result = await readMonitor(
          new AbortController().signal,
          nextDepth
        );
        if (result.kind === "snapshot") {
          loaded = true;
          depthRef.current = nextDepth;
          setDepth(nextDepth);
          onSnapshot(result.value);
        } else if (result.kind === "terminal") {
          onTerminalError(result.response);
        }
      } catch {
        // Handled below: the button stays for a deliberate retry.
      } finally {
        // Without this, a failing page would be re-requested the moment the
        // still-visible button re-arms the observer.
        if (!loaded) {
          setAutoLoad((current) => ({ ...current, [table]: false }));
        }
        loadingRef.current = false;
        setLoadingTable(null);
      }
    },
    [onSnapshot, onTerminalError]
  );

  const loadOlder = (table: PagedTable): LoadOlderRunsProps => ({
    loading: loadingTable === table,
    busy: loadingTable !== null,
    autoLoad: autoLoad[table],
    onLoad:
      depth[table] < depthLimits[table]
        ? () => void loadOlderRuns(table)
        : undefined
  });

  return (
    <>
      <p className="visually-hidden" aria-live="polite" role="status">
        {announcement}
      </p>
      {error ? (
        <p className="view-error" role="alert">
          {error}
        </p>
      ) : null}
      <CollectionMonitorView
        loadOlder={{
          completed: loadOlder("completed"),
          failed: loadOlder("failed")
        }}
        monitor={monitor}
      />
    </>
  );
}
