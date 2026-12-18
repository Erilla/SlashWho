import { describe, expect, it } from "vitest";

import {
  navigationTimings,
  PAGE_VIEW_MAX_TIMING_MS,
  pageViewPages,
  parsePageView
} from "./page-view";

const valid = {
  page: "dossier",
  ttfbMs: 130.4,
  domContentLoadedMs: 412.6,
  loadMs: 900
};

describe("parsePageView (#860)", () => {
  it("accepts a known page with timings rounded to whole milliseconds", () => {
    expect(parsePageView(valid)).toEqual({
      page: "dossier",
      ttfbMs: 130,
      domContentLoadedMs: 413,
      loadMs: 900
    });
  });

  it.each(pageViewPages)("accepts the %s page", (page) => {
    expect(parsePageView({ ...valid, page })?.page).toBe(page);
  });

  it.each([
    ["a path", "/dossiers/eu/silvermoon/ryii"],
    ["a differently cased literal", "Dossier"],
    ["a padded literal", " dossier"],
    ["an unknown literal", "admin"],
    ["a number", 1]
  ])("rejects %s as the page", (_case, page) => {
    expect(parsePageView({ ...valid, page })).toBeNull();
  });

  it.each([
    ["a string", "130"],
    ["NaN", Number.NaN],
    ["Infinity", Number.POSITIVE_INFINITY],
    ["a negative", -1],
    ["an oversized value", PAGE_VIEW_MAX_TIMING_MS + 1],
    ["null", null],
    ["a boolean", true]
  ])("rejects %s as a timing", (_case, ttfbMs) => {
    expect(parsePageView({ ...valid, ttfbMs })).toBeNull();
  });

  it("rejects a missing timing", () => {
    const missing: Partial<typeof valid> = { ...valid };
    delete missing.loadMs;
    expect(parsePageView(missing)).toBeNull();
  });

  it("rejects any key it does not know", () => {
    // Break caught: an extra key is the obvious way to smuggle a path or a
    // name onto the record.
    expect(parsePageView({ ...valid, path: "/dossiers/eu/x/y" })).toBeNull();
  });

  it.each([null, [], "dossier", 3])(
    "rejects a non-object body (%s)",
    (body) => {
      expect(parsePageView(body)).toBeNull();
    }
  );
});

describe("navigationTimings (#860)", () => {
  const entry = (overrides: Partial<PerformanceNavigationTiming>) =>
    ({
      startTime: 0,
      responseStart: 140,
      domContentLoadedEventEnd: 420,
      loadEventEnd: 910,
      ...overrides
    }) as PerformanceNavigationTiming;

  it("reads time to first byte, DOMContentLoaded and load from the entry", () => {
    expect(navigationTimings(entry({}))).toEqual({
      ttfbMs: 140,
      domContentLoadedMs: 420,
      loadMs: 910
    });
  });

  it("waits until the load event has finished", () => {
    expect(navigationTimings(entry({ loadEventEnd: 0 }))).toBeNull();
  });

  it("has nothing to report without a navigation entry", () => {
    expect(navigationTimings(undefined)).toBeNull();
  });
});
