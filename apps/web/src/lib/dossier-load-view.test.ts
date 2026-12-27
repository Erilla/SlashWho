// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { fetchDossierApi, parseDossierResponse } from "./dossier-api";
import type { DossierLoadReport } from "./dossier-load-fields";
import {
  isLoadedDossierView,
  openDossierLoadView,
  reportDossierShown,
  reportDossierTrouble,
  reportDossierVital,
  reportEarlyRead,
  reportResearchFollowed,
  reportServerRead,
  resetDossierLoadViews
} from "./dossier-load-view";
import { topShownSlot } from "./server-read";

const page = "/dossiers/eu/inventedrealm/inventedname";
const schema = {
  safeParse: (value: unknown) =>
    typeof value === "object" && value !== null && "mode" in value
      ? { success: true as const, data: value }
      : { success: false as const }
};

let now = 0;
let visibility: DocumentVisibilityState = "visible";
let entries: { name: string }[] = [];
const sendBeacon = vi.fn<(path: string, body: Blob) => boolean>();
const closers: (() => void)[] = [];

function open(): () => void {
  const close = openDossierLoadView();
  closers.push(close);
  return close;
}

function setVisibility(state: DocumentVisibilityState) {
  visibility = state;
  document.dispatchEvent(new Event("visibilitychange", { bubbles: true }));
}

/** A visible page being left, in the order browsers do it. */
function leave() {
  window.dispatchEvent(new Event("pagehide"));
  setVisibility("hidden");
}

function text(blob: Blob): Promise<string> {
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.readAsText(blob);
  });
}

async function sent(): Promise<DossierLoadReport[]> {
  return Promise.all(
    sendBeacon.mock.calls.map(
      async ([, body]) => JSON.parse(await text(body)) as DossierLoadReport
    )
  );
}

beforeEach(() => {
  resetDossierLoadViews();
  now = 0;
  visibility = "visible";
  entries = [{ name: `https://slashwho.example${page}?job=1` }];
  window.history.replaceState(null, "", `${page}#raids`);
  vi.spyOn(performance, "now").mockImplementation(() => now);
  vi.spyOn(performance, "getEntriesByType").mockImplementation(
    () => entries as unknown as PerformanceEntry[]
  );
  vi.spyOn(document, "visibilityState", "get").mockImplementation(
    () => visibility
  );
  sendBeacon.mockReset().mockReturnValue(true);
  Object.defineProperty(navigator, "sendBeacon", {
    configurable: true,
    value: sendBeacon
  });
});

afterEach(() => {
  for (const close of closers.splice(0)) close();
  delete (navigator as { sendBeacon?: unknown }).sendBeacon;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const vital = (name: string, value: number, navigationType = "navigate") =>
  reportDossierVital({ name, value, navigationType });

describe("a dossier view's load report (#795)", () => {
  it("reports a page load once as it is left, with nothing that names it", async () => {
    open();
    expect(isLoadedDossierView()).toBe(true);
    reportEarlyRead(true);
    now = 812.6;
    reportDossierShown(3, false);
    vital("TTFB", 90.2);
    vital("LCP", 830.5);
    vital("FCP", 300);
    expect(sendBeacon).not.toHaveBeenCalled();
    leave();

    expect(sendBeacon).toHaveBeenCalledExactlyOnceWith(
      "/api/dossier-loads",
      expect.objectContaining({ type: "application/json" })
    );
    expect(await sent()).toEqual([
      {
        viewStart: "load",
        earlyRead: true,
        followedResearch: false,
        dossierShownMs: 813,
        charactersShownMs: 813,
        characterBucket: "2_to_5",
        ttfbMs: 90,
        lcpMs: 831,
        fullReads: 0,
        progressReads: 0,
        unreachable: 0,
        pollUnavailable: 0
      }
    ]);
  });

  it("times a server-rendered top from when it was on show, for its load alone", async () => {
    // Break caught (#1068): the page's own code runs a second or more after
    // the top can be read, which hid the whole gain.
    vi.stubGlobal(topShownSlot, 480);
    const close = open();
    reportServerRead();
    now = 2_100;
    reportDossierShown(3, false);
    close();
    now = 9_000;
    open();
    now = 9_300;
    reportDossierShown(1, false);
    leave();
    vi.unstubAllGlobals();
    const reports = await sent();
    expect(reports).toMatchObject([
      { serverRead: true, dossierShownMs: 480, charactersShownMs: 480 },
      { viewStart: "navigation", dossierShownMs: 300 }
    ]);
    expect(reports[1]).not.toHaveProperty("serverRead");
  });

  it("waits for the vitals the browser finalises after pagehide", async () => {
    // Break caught: sent on `pagehide`, the report went out before the
    // library gave CLS and INP, which it does on the `visibilitychange` after.
    open();
    const library = () => {
      vital("CLS", 0);
      vital("INP", 48);
    };
    window.addEventListener("visibilitychange", library, {
      capture: true,
      once: true
    });
    leave();
    expect(await sent()).toMatchObject([{ cls: 0, inpMs: 48 }]);
  });

  it("leaves out a vital the browser never gave", async () => {
    open();
    leave();
    const [report] = await sent();
    for (const name of ["lcpMs", "inpMs", "cls", "ttfbMs", "earlyRead"])
      expect(report).not.toHaveProperty(name);
  });

  it("does not send when the tab is only switched away from", () => {
    open();
    setVisibility("hidden");
    setVisibility("visible");
    expect(sendBeacon).not.toHaveBeenCalled();
    // Closed from the background there is no later visibility change.
    setVisibility("hidden");
    window.dispatchEvent(new Event("pagehide"));
    expect(sendBeacon).toHaveBeenCalledOnce();
  });

  it("sends once across the back-forward cache and an unmount", () => {
    const close = open();
    leave();
    window.dispatchEvent(new Event("pageshow"));
    setVisibility("visible");
    vital("LCP", 5, "back-forward-cache");
    leave();
    close();
    expect(sendBeacon).toHaveBeenCalledOnce();
  });

  it("reports each dossier reached inside the site as its own view", async () => {
    const close = open();
    now = 100;
    reportDossierShown(1, false);
    close();
    now = 5_000;
    open();
    expect(isLoadedDossierView()).toBe(false);
    now = 5_250;
    reportDossierShown(9, false);
    // The document's own figures, which belong to the first dossier.
    vital("CLS", 0.4);
    vital("INP", 300);
    leave();
    const reports = await sent();
    expect(reports).toMatchObject([
      { viewStart: "load", dossierShownMs: 100, characterBucket: "1" },
      {
        viewStart: "navigation",
        dossierShownMs: 250,
        characterBucket: "6_or_more"
      }
    ]);
    expect(reports[1]).not.toHaveProperty("cls");
    expect(reports[1]).not.toHaveProperty("inpMs");
  });

  it("does not time a dossier by another page's load", async () => {
    entries = [{ name: "https://slashwho.example/" }];
    now = 9_000;
    open();
    now = 9_100;
    reportDossierShown(1, false);
    leave();
    expect(await sent()).toMatchObject([
      { viewStart: "navigation", dossierShownMs: 100 }
    ]);
  });

  it("does not report a speculative prerender", () => {
    Object.defineProperty(document, "prerendering", {
      configurable: true,
      value: true
    });
    try {
      open();
      leave();
      expect(sendBeacon).not.toHaveBeenCalled();
    } finally {
      delete (document as { prerendering?: boolean }).prerendering;
    }
  });

  it("tells the first dossier shown from the linked characters after it", async () => {
    open();
    reportResearchFollowed();
    now = 200;
    reportDossierShown(1, true);
    now = 4_000;
    reportDossierShown(6, false);
    now = 9_000;
    reportDossierShown(7, false);
    leave();
    expect(await sent()).toMatchObject([
      {
        followedResearch: true,
        dossierShownMs: 200,
        charactersShownMs: 4_000,
        characterBucket: "6_or_more"
      }
    ]);
  });

  it("does not count research that started after everything was shown", async () => {
    open();
    reportDossierShown(4, false);
    reportResearchFollowed();
    leave();
    expect(await sent()).toMatchObject([{ followedResearch: false }]);
  });

  it("leaves out waits a hidden page cannot measure", async () => {
    // Break caught: a page opened in a background tab polls nothing until it
    // is looked at, and reported that as minutes of loading.
    visibility = "hidden";
    open();
    setVisibility("visible");
    now = 240_000;
    reportDossierShown(2, false);
    leave();
    const [report] = await sent();
    expect(report).not.toHaveProperty("dossierShownMs");
    expect(report).not.toHaveProperty("charactersShownMs");
    expect(report).toMatchObject({ characterBucket: "2_to_5" });
  });

  it("keeps the worst shift and interaction across section links", async () => {
    open();
    vital("LCP", 700);
    vital("CLS", 0.2);
    vital("INP", 120);
    vital("LCP", 20, "soft-navigation");
    vital("TTFB", 0, "soft-navigation");
    vital("CLS", 0.05, "soft-navigation");
    vital("INP", 240, "soft-navigation");
    leave();
    const [report] = await sent();
    expect(report).toMatchObject({ lcpMs: 700, cls: 0.2, inpMs: 240 });
    expect(report).not.toHaveProperty("ttfbMs");
  });

  it.each([
    ["has no sendBeacon", undefined],
    ["will not queue the beacon", () => false],
    ["throws from sendBeacon", null]
  ])("never lets the page notice a browser that %s", (_case, beacon) => {
    Object.defineProperty(navigator, "sendBeacon", {
      configurable: true,
      value:
        beacon === null
          ? () => {
              throw new TypeError("blocked");
            }
          : beacon
    });
    const fetchMock = vi.fn().mockRejectedValue(new TypeError("offline"));
    vi.stubGlobal("fetch", fetchMock);
    open();
    expect(leave).not.toThrow();
    if (beacon === null) return;
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(
      "/api/dossier-loads",
      expect.objectContaining({
        method: "POST",
        keepalive: true,
        headers: { "content-type": "application/json" }
      })
    );
  });
});

describe("what the report learns of each read", () => {
  const read = (
    response: Promise<Response>,
    options: Parameters<typeof parseDossierResponse>[2] = {
      endpoint: "dossier"
    }
  ) => parseDossierResponse(response, schema, options).catch(() => undefined);

  it("times parsing and validating apart from the download", async () => {
    open();
    const body = JSON.stringify({ mode: "x".repeat(120_000) });
    const parse = JSON.parse.bind(JSON);
    const slowSchema = {
      safeParse(value: unknown) {
        now += 30;
        return schema.safeParse(value);
      }
    };
    const respond = () => {
      const response = new Response(body);
      vi.spyOn(response, "text").mockImplementation(async () => {
        now += 1_000;
        return body;
      });
      return Promise.resolve(response);
    };
    vi.spyOn(JSON, "parse").mockImplementation((value: string) => {
      now += 7;
      return parse(value) as unknown;
    });
    await parseDossierResponse(respond(), slowSchema, { endpoint: "dossier" });
    await parseDossierResponse(respond(), slowSchema, { endpoint: "dossier" });
    vi.mocked(JSON.parse).mockRestore();
    leave();
    expect(await sent()).toMatchObject([
      {
        fullReads: 2,
        sizeBucket: "medium",
        firstParseMs: 7,
        firstValidateMs: 30,
        parseValidateMs: 74
      }
    ]);
  });

  it("counts failures by endpoint and how each ended", async () => {
    open();
    const runs = { endpoint: "dossier_evidence_runs" } as const;
    await read(Promise.resolve(new Response("not json")));
    await read(Promise.resolve(Response.json({ other: 1 })));
    await read(Promise.resolve(Response.json({}, { status: 500 })));
    await read(Promise.reject(new TypeError("offline")), runs);
    await read(Promise.resolve(Response.json({ mode: "x" })), runs);
    reportDossierTrouble("unreachable");
    reportDossierTrouble("pollUnavailable");
    leave();
    const [report] = await sent();
    expect(report).toMatchObject({
      dossier_unexpected: 2,
      dossier_refused: 1,
      dossier_evidence_runs_network: 1,
      fullReads: 3,
      progressReads: 2,
      unreachable: 1,
      pollUnavailable: 1
    });
    expect(report).not.toHaveProperty("dossier_network");
  });

  it("counts a body lost part-way as the network's fault, not a mismatch", async () => {
    open();
    const response = new Response("{}");
    vi.spyOn(response, "text").mockRejectedValue(new TypeError("lost"));
    await expect(
      parseDossierResponse(Promise.resolve(response), schema, {
        endpoint: "dossier"
      })
    ).resolves.toMatchObject({ kind: "unexpected" });
    leave();
    const [report] = await sent();
    expect(report).toMatchObject({ dossier_network: 1 });
    expect(report).not.toHaveProperty("dossier_unexpected");
  });

  it("counts neither the page's own aborts, a 409, nor an accepted refusal", async () => {
    open();
    await read(Promise.reject(new DOMException("stop", "AbortError")));
    await read(Promise.resolve(Response.json({}, { status: 409 })));
    await read(Promise.resolve(Response.json({ mode: "x" }, { status: 503 })), {
      endpoint: "dossier_tier_search",
      answers: [503]
    });
    leave();
    const [report] = await sent();
    expect(
      Object.keys(report!).filter((name) =>
        /_(refused|unexpected|network)$/.test(name)
      )
    ).toEqual([]);
  });

  it("puts a late answer down to the dossier that asked", async () => {
    // Break caught: a slow failure from the last dossier counted on the next.
    const close = open();
    let refuse!: (error: Error) => void;
    const late = read(
      new Promise<Response>((_resolve, reject) => {
        refuse = reject;
      })
    );
    close();
    open();
    refuse(new TypeError("offline"));
    await late;
    leave();
    expect((await sent())[1]).not.toHaveProperty("dossier_network");
  });

  it("reads as before with no view open and no name given", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(Response.json({ mode: "x" }))
    );
    await expect(fetchDossierApi("/api/x", schema)).resolves.toMatchObject({
      kind: "ok"
    });
    await expect(
      fetchDossierApi("/api/x", schema, {}, { endpoint: "dossier" })
    ).resolves.toBeDefined();
  });
});
