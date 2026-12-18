"use client";

import { useEffect } from "react";

import {
  navigationTimings,
  pageViewPath,
  type PageViewPage
} from "../lib/page-view";

/**
 * Whether this document has reported its load. Module state outlives a
 * client-side navigation, which keeps the document's one navigation entry,
 * so a soft navigation to another page never reports the first page's
 * timing a second time. Page views therefore count hard loads.
 */
let reported = false;

/** For tests: forget that this document has reported. */
export function resetPageViewBeacon(): void {
  reported = false;
}

function report(page: PageViewPage): void {
  if (reported) return;
  const [entry] = performance.getEntriesByType("navigation") as
    | PerformanceNavigationTiming[]
    | [];
  const timings = navigationTimings(entry);
  if (timings === null) return;
  reported = true;
  void fetch(pageViewPath, {
    method: "POST",
    keepalive: true,
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ page, ...timings })
  }).catch(() => {
    // A lost page view is not worth a visitor-facing error.
  });
}

/**
 * Reports this hard page load's navigation timing once the load event has
 * finished (#860). `page` must be a literal: it is all the server learns of
 * where the visitor is.
 */
export function PageViewBeacon({ page }: Readonly<{ page: PageViewPage }>) {
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    // `loadEventEnd` is set only after the load handlers return, so read it
    // on the next task.
    const schedule = () => {
      timer = setTimeout(() => report(page), 0);
    };
    if (document.readyState === "complete") schedule();
    else window.addEventListener("load", schedule, { once: true });
    return () => {
      window.removeEventListener("load", schedule);
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [page]);
  return null;
}
