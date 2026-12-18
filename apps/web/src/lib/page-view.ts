/**
 * Page-view timing (#860). The browser reports each hard page load's
 * navigation timing to `/api/page-views`, where it lands on that request's
 * `http_request` record. The page is named by a literal from this closed
 * set, chosen in source by the page that mounts the beacon, so no path,
 * character name or query string is ever sent or logged.
 */
export const pageViewPages = [
  "landing",
  "demo",
  "dossier",
  "changelog",
  "settings"
] as const;

export type PageViewPage = (typeof pageViewPages)[number];

export const pageViewPath = "/api/page-views";

/** The largest body the endpoint reads; a valid one is under 120 bytes. */
export const PAGE_VIEW_MAX_BODY_BYTES = 512;

/** Ten minutes: anything longer is not a navigation timing worth keeping. */
export const PAGE_VIEW_MAX_TIMING_MS = 600_000;

export type PageViewTimings = Readonly<{
  ttfbMs: number;
  domContentLoadedMs: number;
  loadMs: number;
}>;

export type PageView = Readonly<{ page: PageViewPage }> & PageViewTimings;

const timingKeys = ["ttfbMs", "domContentLoadedMs", "loadMs"] as const;
const payloadKeys = new Set<string>(["page", ...timingKeys]);

/**
 * A page view from an untrusted body, or null. Every key must be present and
 * known; the page must be exactly one of `pageViewPages`; each timing must be
 * a finite number from 0 to `PAGE_VIEW_MAX_TIMING_MS`, and is rounded to a
 * whole millisecond.
 */
export function parsePageView(value: unknown): PageView | null {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return null;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  if (
    keys.length !== payloadKeys.size ||
    keys.some((key) => !payloadKeys.has(key))
  )
    return null;
  const page = pageViewPages.find((known) => known === record.page);
  if (page === undefined) return null;
  const timings: Record<string, number> = {};
  for (const key of timingKeys) {
    const timing = record[key];
    if (
      typeof timing !== "number" ||
      !Number.isFinite(timing) ||
      timing < 0 ||
      timing > PAGE_VIEW_MAX_TIMING_MS
    )
      return null;
    timings[key] = Math.round(timing);
  }
  return { page, ...(timings as PageViewTimings) };
}

/**
 * The navigation's own timing, in milliseconds since it started, once the
 * load event has finished. Null before then, or where the browser has no
 * navigation entry.
 */
export function navigationTimings(
  entry: PerformanceNavigationTiming | undefined
): PageViewTimings | null {
  if (entry === undefined || entry.loadEventEnd <= 0) return null;
  return {
    ttfbMs: Math.max(0, entry.responseStart - entry.startTime),
    domContentLoadedMs: Math.max(
      0,
      entry.domContentLoadedEventEnd - entry.startTime
    ),
    loadMs: Math.max(0, entry.loadEventEnd - entry.startTime)
  };
}
