import type {
  DossierLoadCount,
  DossierLoadEndpoint,
  DossierLoadFailure,
  DossierLoadOutcome,
  DossierLoadReport,
  DossierLoadTiming
} from "./dossier-load-fields";
import {
  DOSSIER_LOAD_MAX_COUNT,
  DOSSIER_LOAD_MAX_MS,
  dossierLoadPath
} from "./dossier-load-limits";
import { topShownSlot } from "./server-read";

/**
 * What this page view will report about its own load (#795). Held in memory
 * for as long as the view lasts, sent once as it ends, and kept nowhere.
 */
export type DossierLoadView = {
  readonly report: DossierLoadReport;
  /** Zero for a page load, whose clock starts at navigation. */
  readonly startedAt: number;
  /** Hidden for any time so far, so waits no longer mean a visitor waited. */
  hidden: boolean;
  charactersShown: boolean;
};

let current: DossierLoadView | null = null;
/**
 * Whether this document's own load has been given to a view. A document has
 * one navigation entry, so only the first view can be timed from it.
 */
let loadTaken = false;

/** For tests: forget the document's views. */
export function resetDossierLoadViews(): void {
  current = null;
  loadTaken = false;
}

function count(
  view: DossierLoadView | null,
  name: DossierLoadCount | DossierLoadFailure
): void {
  if (view)
    view.report[name] = Math.min(
      (view.report[name] ?? 0) + 1,
      DOSSIER_LOAD_MAX_COUNT
    );
}

function time(
  { report }: DossierLoadView,
  name: DossierLoadTiming,
  ms: number
): void {
  report[name] = Math.round(Math.min(Math.max(ms, 0), DOSSIER_LOAD_MAX_MS));
}

function send(report: DossierLoadReport): void {
  try {
    const body = JSON.stringify(report);
    // As JSON rather than the text/plain a string is sent as: the route takes
    // nothing else, so no other site can post to it without a preflight.
    if (
      navigator.sendBeacon?.(
        dossierLoadPath,
        new Blob([body], { type: "application/json" })
      )
    )
      return;
    void fetch(dossierLoadPath, {
      method: "POST",
      keepalive: true,
      headers: { "content-type": "application/json" },
      body
    }).catch(() => {});
  } catch {
    // A lost report is never worth a visitor's page.
  }
}

/**
 * Starts reporting a dossier view and returns what ends it. The report goes
 * out once: when the page is left, or on the returned call, which a client
 * navigation makes. A page restored from the back-forward cache has already
 * reported and loads nothing, so it does not report again.
 */
export function openDossierLoadView(): () => void {
  const [entry] = performance.getEntriesByType?.("navigation") ?? [];
  const prerendering =
    (document as { prerendering?: boolean }).prerendering === true;
  // Reached by a link from another page of this document, the load was that
  // page's. Only the path is compared: section links change the hash alone.
  const loaded =
    !loadTaken &&
    !prerendering &&
    entry !== undefined &&
    URL.canParse(entry.name) &&
    new URL(entry.name).pathname === window.location.pathname;
  loadTaken = true;
  // A speculative prerender is not a view.
  if (prerendering) return () => {};

  const view: DossierLoadView = {
    report: {
      viewStart: loaded ? "load" : "navigation",
      followedResearch: false,
      fullReads: 0,
      progressReads: 0,
      unreachable: 0,
      pollUnavailable: 0
    },
    startedAt: loaded ? 0 : performance.now(),
    hidden: document.visibilityState === "hidden",
    charactersShown: false
  };
  current = view;

  let leaving = false;
  let sent = false;
  const finish = () => {
    if (sent) return;
    sent = true;
    document.removeEventListener("visibilitychange", onVisibility);
    window.removeEventListener("pagehide", onPageHide);
    if (current === view) current = null;
    send(view.report);
  };
  // Leaving a visible page fires `pagehide` and then `visibilitychange`, and
  // only the second makes the web-vitals library give its final figures. It
  // listens on the window's capture phase, so by now they have arrived.
  const onVisibility = () => {
    if (document.visibilityState !== "hidden") return;
    view.hidden = true;
    if (leaving) finish();
  };
  const onPageHide = () => {
    leaving = true;
    if (document.visibilityState === "hidden") finish();
  };
  document.addEventListener("visibilitychange", onVisibility);
  window.addEventListener("pagehide", onPageHide);
  return finish;
}

/** Whether the open view began with the page load, so has web vitals. */
export function isLoadedDossierView(): boolean {
  return current?.report.viewStart === "load";
}

/** The first commit with a dossier in it, and the first beyond its root. */
export function reportDossierShown(
  characters: number,
  rootOnly: boolean
): void {
  const view = current;
  if (!view || view.charactersShown) return;
  // A top the server rendered was on show before this code ran (#1068).
  const shownAt = isLoadedDossierView()
    ? (window as { [topShownSlot]?: number })[topShownSlot]
    : undefined;
  const waited = (shownAt ?? performance.now()) - view.startedAt;
  if (!view.hidden && view.report.dossierShownMs === undefined)
    time(view, "dossierShownMs", waited);
  if (rootOnly) return;
  view.charactersShown = true;
  view.report.characterBucket =
    characters <= 1 ? "1" : characters <= 5 ? "2_to_5" : "6_or_more";
  if (!view.hidden) time(view, "charactersShownMs", waited);
}

/** The linked characters are not on show yet and a discovery job is why. */
export function reportResearchFollowed(): void {
  if (current && !current.charactersShown)
    current.report.followedResearch = true;
}

export function reportEarlyRead(used: boolean): void {
  if (current) current.report.earlyRead ??= used;
}

/** The server made this view's first read (#1068). */
export function reportServerRead(): void {
  if (current) current.report.serverRead = true;
}

export function reportDossierTrouble(
  name: "unreachable" | "pollUnavailable"
): void {
  count(current, name);
}

type DossierReadReport = Readonly<{
  failed(outcome: DossierLoadOutcome, error?: unknown): void;
  read(size: number, parseMs: number, validateMs: number): void;
}>;

/**
 * Reports one request on the view open as it starts, so that an answer that
 * comes back after a client navigation is not put down to the next dossier.
 */
export function reportDossierRead(
  endpoint: DossierLoadEndpoint | undefined
): DossierReadReport {
  const view = endpoint ? current : null;
  if (endpoint === "dossier") count(view, "fullReads");
  if (endpoint === "dossier_evidence_runs") count(view, "progressReads");
  return {
    failed(outcome, error) {
      // The page's own doing, not a failure.
      if ((error as Error | undefined)?.name === "AbortError") return;
      count(view, `${endpoint!}_${outcome}`);
    },
    read(size, parseMs, validateMs) {
      if (!view || endpoint !== "dossier") return;
      const { report } = view;
      if (report.sizeBucket === undefined) {
        report.sizeBucket =
          size < 100_000 ? "small" : size < 500_000 ? "medium" : "large";
        time(view, "firstParseMs", parseMs);
        time(view, "firstValidateMs", validateMs);
      }
      time(
        view,
        "parseValidateMs",
        (report.parseValidateMs ?? 0) + parseMs + validateMs
      );
    }
  };
}

/** A metric as the web-vitals library reports it, as much as is used. */
type Vital = Readonly<{ name: string; value: number; navigationType: string }>;

/**
 * Takes a web vital for the view this document was loaded for. Browsers that
 * report soft navigations end one set of figures at a section link and start
 * another, so the page keeps its worst shift and interaction across them; its
 * first byte and largest paint are the load's alone.
 */
export function reportDossierVital({
  name,
  value,
  navigationType
}: Vital): void {
  if (!current || !isLoadedDossierView()) return;
  const { report } = current;
  if (name === "CLS")
    report.cls = Math.max(report.cls ?? 0, Math.round(value * 1_000) / 1_000);
  else if (name === "INP")
    time(current, "inpMs", Math.max(report.inpMs ?? 0, value));
  else if (navigationType === "soft-navigation") return;
  else if (name === "LCP") time(current, "lcpMs", value);
  else if (name === "TTFB") time(current, "ttfbMs", value);
}
