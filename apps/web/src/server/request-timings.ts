import { randomUUID } from "node:crypto";

import { logFailure, type StructuredLogger } from "@slashwho/application";
import {
  webRequestDurationBoundsMs,
  webRequestMeasures,
  type WebRequestMeasure,
  type WebRequestTimingRepository,
  type WebRequestTimings
} from "@slashwho/database";

/**
 * Every endpoint name `withHttpRequest` is given. Timings are stored under
 * these alone (#867): any other name is counted as `other`, so nothing a
 * request carries can reach the table. A test fails when a route's name is
 * missing here.
 */
export const webRequestEndpoints: ReadonlySet<string> = new Set([
  "account_credentials_delete",
  "account_credentials_get",
  "account_credentials_put",
  "account_email",
  "account_password",
  "account_recovery",
  "account_register",
  "account_session",
  "account_verification_resend",
  "account_verify",
  "admin_account_mutation",
  "admin_accounts",
  "admin_page_session",
  "bot_dossier_character",
  "bot_dossier_create",
  "bot_dossier_refresh",
  "bot_dossier_status",
  "bot_dossier_summary",
  "collection_monitor",
  "dossier",
  "dossier_boss_evidence",
  "dossier_connection",
  "dossier_connection_exclusion",
  "dossier_connection_rejection",
  "dossier_connection_rejection_undo",
  "dossier_connection_removal",
  "dossier_evidence_runs",
  "dossier_historic_alias",
  "dossier_load",
  "dossier_recent_searches",
  "dossier_refresh",
  "dossier_research_status",
  "dossier_start",
  "dossier_tier_search",
  "operator_session_login",
  "operator_session_logout",
  "page_view",
  "warcraft_logs_character"
]);

/** How often the web stores its request timings, when there are any. */
export const REQUEST_TIMINGS_INTERVAL_MS = 60_000;

/**
 * The most rows held in memory, about half a megabyte. An ordinary hour fills
 * a few dozen, so this is reached only when the database has been refusing
 * writes for many hours. Requests that would need another row are then left
 * out and counted in the log.
 */
export const REQUEST_TIMINGS_MAX_ROWS = 512;

/** How long a stopping process waits for its last timings to be stored. */
export const REQUEST_TIMINGS_STOP_TIMEOUT_MS = 1_000;

const HOUR_MS = 60 * 60_000;
const measureNames = Object.keys(webRequestMeasures) as WebRequestMeasure[];

/** The fields read from an `http_request` record. Everything else is ignored. */
export type TimedRequest = Readonly<
  { endpoint: string; status: number; durationMs: number } & Record<
    string,
    unknown
  >
>;

type Row = {
  bucketStart: number;
  endpoint: string;
  status: number;
  readKind: WebRequestTimings["readKind"];
  requestCount: number;
  durationMsSum: number;
  durationMsMax: number;
  durationCounts: number[];
  measures: Partial<
    Record<WebRequestMeasure, { sum: number; requests: number }>
  >;
};

export type RequestTimings = {
  /** Counts one finished request. In memory only, and never throws. */
  record(request: TimedRequest): void;
  /** Where to store them; until it is known they are held in memory. */
  storeIn(store: WebRequestTimingRepository | undefined): void;
  /**
   * Stores every row with requests not stored yet, and writes nothing when
   * there are none. Never rejects: what a failed write held is kept and
   * written again next time.
   */
  flush(logger: Pick<StructuredLogger, "warn">): Promise<void>;
};

/**
 * This process's request timings, added up by hour, endpoint, status and kind
 * of dossier read. Each write replaces the row with the totals so far, so a
 * repeated one counts nothing twice.
 */
export function createRequestTimings(
  options: { now?: () => number; writerId?: string; maxRows?: number } = {}
): RequestTimings {
  const now = options.now ?? Date.now;
  const writerId = options.writerId ?? randomUUID();
  const maxRows = options.maxRows ?? REQUEST_TIMINGS_MAX_ROWS;
  const rows = new Map<string, Row>();
  /** The request count each row was last stored with. */
  const storedCounts = new WeakMap<Row, number>();
  let store: WebRequestTimingRepository | undefined;
  let leftOut = 0;
  let pending: Promise<void> | undefined;

  const hourOf = (time: number) => Math.floor(time / HOUR_MS) * HOUR_MS;

  function add(request: TimedRequest): void {
    const { status, durationMs } = request;
    const endpoint = webRequestEndpoints.has(request.endpoint)
      ? request.endpoint
      : "other";
    const readKind =
      request.readKind === "initial" || request.readKind === "full"
        ? request.readKind
        : null;
    const bucketStart = hourOf(now());
    const key = `${bucketStart} ${endpoint} ${status} ${readKind}`;
    let row = rows.get(key);
    if (row === undefined) {
      if (rows.size >= maxRows) {
        leftOut += 1;
        return;
      }
      row = {
        bucketStart,
        endpoint,
        status,
        readKind,
        requestCount: 0,
        durationMsSum: 0,
        durationMsMax: 0,
        durationCounts: new Array<number>(
          webRequestDurationBoundsMs.length + 1
        ).fill(0),
        measures: {}
      };
      rows.set(key, row);
    }
    row.requestCount += 1;
    row.durationMsSum += durationMs;
    row.durationMsMax = Math.max(row.durationMsMax, durationMs);
    const bucket = webRequestDurationBoundsMs.findIndex(
      (bound) => durationMs <= bound
    );
    row.durationCounts[
      bucket === -1 ? webRequestDurationBoundsMs.length : bucket
    ]! += 1;
    for (const name of measureNames) {
      const value = request[name];
      // Absent is not measured, and adds nothing: never a zero.
      if (typeof value !== "number") continue;
      const measured = (row.measures[name] ??= { sum: 0, requests: 0 });
      measured.sum += value;
      measured.requests += 1;
    }
  }

  async function write(logger: Pick<StructuredLogger, "warn">): Promise<void> {
    if (store === undefined) return;
    const changed = [...rows.values()].filter(
      (row) => row.requestCount !== storedCounts.get(row)
    );
    if (changed.length > 0) {
      const counts = changed.map((row) => row.requestCount);
      try {
        await store.record(
          changed.map((row) => ({
            ...structuredClone(row),
            bucketStart: new Date(row.bucketStart),
            writerId
          }))
        );
      } catch (error) {
        logFailure(
          logger,
          {
            event: "web_request_timings_write_failed",
            count: changed.length
          },
          error
        );
        return;
      }
      changed.forEach((row, index) => {
        storedCounts.set(row, counts[index]!);
      });
    }
    // A stored hour is kept until the next has passed, so that a clock set
    // back a little adds to its row instead of starting one again from zero.
    const oldest = hourOf(now()) - HOUR_MS;
    for (const [key, row] of rows)
      if (
        row.bucketStart < oldest &&
        row.requestCount === storedCounts.get(row)
      )
        rows.delete(key);
    if (leftOut > 0) {
      logger.warn({ event: "web_request_timings_left_out", count: leftOut });
      leftOut = 0;
    }
  }

  return {
    record(request) {
      try {
        add(request);
      } catch {
        // Timings are never worth a response.
      }
    },
    storeIn(next) {
      store = next;
    },
    flush(logger) {
      // One write at a time: a call during one runs after it.
      const previous = pending ?? Promise.resolve();
      const next = previous.then(() => write(logger)).catch(() => undefined);
      pending = next;
      return next;
    }
  };
}

const sharedRequestTimingsKey = Symbol.for("slashwho.web.requestTimings");

/**
 * The process's one set of timings. On `globalThis` for the same reason as
 * `sharedRequestTracker`: Next loads the proxy and the instrumentation with
 * their own copies of this module.
 */
export function sharedRequestTimings(
  target: object = globalThis
): RequestTimings {
  const holder = target as Record<symbol, RequestTimings | undefined>;
  return (holder[sharedRequestTimingsKey] ??= createRequestTimings());
}

type SignalListener = (signal: NodeJS.Signals) => void;
type StopSignals = {
  listeners(event: "SIGTERM"): unknown[];
  removeAllListeners(event: "SIGTERM"): unknown;
  on(event: "SIGTERM", listener: SignalListener): unknown;
};

/**
 * Stores the process's request timings once a minute, and once more when it is
 * told to stop. The timer is unref'd, so it never holds the process open.
 *
 * Next's own SIGTERM listener ends the process as soon as its open requests
 * have finished, within milliseconds on a quiet server and before a write can
 * land. So the listeners already there are called once the write is done, or
 * after `REQUEST_TIMINGS_STOP_TIMEOUT_MS` whatever became of it. Requests
 * still running then are served as before and are not stored.
 */
export function startRequestTimings(
  logger: Pick<StructuredLogger, "warn">,
  options: {
    timings?: RequestTimings;
    intervalMs?: number;
    signals?: StopSignals;
  } = {}
): () => void {
  const timings = options.timings ?? sharedRequestTimings();
  const signals = options.signals ?? process;
  let writing = false;
  const timer = setInterval(() => {
    // A slow write is waited for, not queued behind.
    if (writing) return;
    writing = true;
    void timings.flush(logger).finally(() => (writing = false));
  }, options.intervalMs ?? REQUEST_TIMINGS_INTERVAL_MS);
  timer.unref();

  // With no listener to call afterwards the signal keeps its default action.
  const stopServer = signals.listeners("SIGTERM") as SignalListener[];
  if (stopServer.length > 0) {
    signals.removeAllListeners("SIGTERM");
    let stopping = false;
    signals.on("SIGTERM", (signal) => {
      if (stopping) return;
      stopping = true;
      clearInterval(timer);
      const waited = new Promise<void>((resolve) =>
        setTimeout(resolve, REQUEST_TIMINGS_STOP_TIMEOUT_MS)
      );
      void Promise.race([timings.flush(logger), waited]).then(() => {
        for (const stop of stopServer) stop(signal);
      });
    });
  }
  return () => clearInterval(timer);
}
