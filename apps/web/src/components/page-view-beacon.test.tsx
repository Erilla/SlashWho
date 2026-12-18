// @vitest-environment jsdom

import { cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PageViewBeacon, resetPageViewBeacon } from "./page-view-beacon";

/** The hard load's entry, by default for the page the test is on. */
const navigation = (name = window.location.href) => ({
  name,
  startTime: 0,
  responseStart: 140,
  domContentLoadedEventEnd: 420,
  loadEventEnd: 910
});

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  resetPageViewBeacon();
  fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
  vi.stubGlobal("fetch", fetchMock);
  window.history.replaceState(null, "", "/");
  vi.spyOn(performance, "getEntriesByType").mockImplementation(() => [
    navigation() as unknown as PerformanceEntry
  ]);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("PageViewBeacon (#860)", () => {
  it("sends the page literal and navigation timings, nothing else", async () => {
    window.history.replaceState(null, "", "/dossiers/eu/silvermoon/ryii?x=1");

    render(<PageViewBeacon page="dossier" />);

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const [path, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(path).toBe("/api/page-views");
    expect(init).toMatchObject({ method: "POST", keepalive: true });
    expect(JSON.parse(init.body as string)).toEqual({
      page: "dossier",
      ttfbMs: 140,
      domContentLoadedMs: 420,
      loadMs: 910
    });
  });

  it("reports a document's load once, across client-side navigations", async () => {
    // Break caught: the document keeps one navigation entry, so a soft
    // navigation would report the first page's timing again.
    const { unmount } = render(<PageViewBeacon page="landing" />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    unmount();

    render(<PageViewBeacon page="dossier" />);
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("never reports another page's hard load under its own name", async () => {
    // Break caught: a document hard-loaded on /account, which mounts no
    // beacon, soft-navigated to Settings and reported /account's timings as
    // a settings view.
    vi.mocked(performance.getEntriesByType).mockReturnValue([
      navigation(
        "https://slashwho.example/account"
      ) as unknown as PerformanceEntry
    ]);
    window.history.replaceState(null, "", "/settings");

    const { unmount } = render(<PageViewBeacon page="settings" />);
    await new Promise((resolve) => setTimeout(resolve, 10));
    unmount();
    // Nor does any later page in the same document.
    window.history.replaceState(null, "", "/changelog");
    render(<PageViewBeacon page="changelog" />);
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("still reports when only the hash or search has changed since the load", async () => {
    window.history.replaceState(null, "", "/dossiers/eu/silvermoon/ryii");
    vi.mocked(performance.getEntriesByType).mockReturnValue([
      navigation() as unknown as PerformanceEntry
    ]);
    window.history.replaceState(
      null,
      "",
      "/dossiers/eu/silvermoon/ryii?section=raids#raids"
    );

    render(<PageViewBeacon page="dossier" />);

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
  });

  it("does not count a speculative prerender as a view", async () => {
    Object.defineProperty(document, "prerendering", {
      configurable: true,
      value: true
    });
    try {
      render(<PageViewBeacon page="landing" />);
      await new Promise((resolve) => setTimeout(resolve, 10));

      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      delete (document as { prerendering?: boolean }).prerendering;
    }
  });

  it("sends nothing while the browser has no finished navigation entry", async () => {
    vi.mocked(performance.getEntriesByType).mockReturnValue([]);

    render(<PageViewBeacon page="demo" />);
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(fetchMock).not.toHaveBeenCalled();
  });
});
