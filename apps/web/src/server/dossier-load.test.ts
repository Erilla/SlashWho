import { describe, expect, it } from "vitest";

import {
  dossierLoadCounts,
  dossierLoadFailures,
  dossierLoadFields,
  dossierLoadFlags,
  dossierLoadTimings
} from "../lib/dossier-load-fields";
import {
  DOSSIER_LOAD_MAX_COUNT,
  DOSSIER_LOAD_MAX_MS
} from "../lib/dossier-load-limits";
import {
  DOSSIER_LOAD_MAX_BODY_BYTES,
  parseDossierLoad,
  readBoundedText
} from "./dossier-load";

const all = (names: readonly string[], value: unknown) =>
  Object.fromEntries(names.map((name) => [name, value]));

const fullest = {
  viewStart: "navigation",
  sizeBucket: "medium",
  characterBucket: "6_or_more",
  cls: 99.999,
  ...all(dossierLoadTimings, DOSSIER_LOAD_MAX_MS),
  ...all(dossierLoadFlags, false),
  ...all(dossierLoadCounts, DOSSIER_LOAD_MAX_COUNT),
  ...all(dossierLoadFailures, DOSSIER_LOAD_MAX_COUNT)
};

describe("parseDossierLoad (#795)", () => {
  it("rounds what it keeps and adds up the failures", () => {
    expect(
      parseDossierLoad({
        viewStart: "load",
        lcpMs: 1234.56,
        cls: 0.12345,
        earlyRead: true,
        serverRead: true,
        fullReads: 2,
        dossier_unexpected: 1,
        dossier_evidence_runs_network: 3
      })
    ).toEqual({
      viewStart: "load",
      lcpMs: 1235,
      cls: 0.123,
      earlyRead: true,
      serverRead: true,
      fullReads: 2,
      dossier_unexpected: 1,
      dossier_evidence_runs_network: 3,
      failures: 4
    });
  });

  it("keeps a real zero and never makes one of an absent value", () => {
    // Break caught: an unmeasured INP logged as 0 would read as a page that
    // answered at once.
    const load = parseDossierLoad({ viewStart: "load", cls: 0, lcpMs: 0 });
    expect(load).toEqual({ viewStart: "load", cls: 0, lcpMs: 0, failures: 0 });
  });

  it("leaves behind every field it does not know", () => {
    const load = parseDossierLoad(
      JSON.parse(`{
        "viewStart": "load",
        "url": "https://slashwho.example/dossiers/eu/inventedrealm/inventedname?q=1",
        "referrer": "https://elsewhere.example",
        "name": "inventedname",
        "realm": "inventedrealm",
        "guild": "Invented Guild",
        "userAgent": "InventedBrowser/1.0",
        "correlationId": "inventedcorrelation",
        "event": "http_request",
        "suppressed": 5,
        "failures": 7,
        "inventedname_refused": 1,
        "constructor": 1,
        "__proto__": { "lcpMs": 5 }
      }`)
    );
    expect(load).toEqual({ viewStart: "load", failures: 0 });
  });

  it("can give only the fields the event may hold", () => {
    const load = parseDossierLoad(fullest);
    expect(Object.keys(load!).sort()).toEqual([...dossierLoadFields].sort());
  });

  it("reads the fullest report a page can send", () => {
    expect(Buffer.byteLength(JSON.stringify(fullest))).toBeLessThanOrEqual(
      DOSSIER_LOAD_MAX_BODY_BYTES
    );
  });

  it.each([
    ["no start", { lcpMs: 1 }],
    ["an unknown start", { viewStart: "/dossiers/eu/a/b" }],
    ["a bucket that is not one", { viewStart: "load", sizeBucket: "123456" }],
    ["free text for a number", { viewStart: "load", lcpMs: "inventedname" }],
    ["a numeric string", { viewStart: "load", lcpMs: "12" }],
    ["null", { viewStart: "load", lcpMs: null }],
    ["a negative timing", { viewStart: "load", lcpMs: -1 }],
    [
      "a timing too long",
      { viewStart: "load", lcpMs: DOSSIER_LOAD_MAX_MS + 1 }
    ],
    ["an infinite timing", { viewStart: "load", lcpMs: Infinity }],
    ["NaN", { viewStart: "load", cls: NaN }],
    ["a layout shift too large", { viewStart: "load", cls: 101 }],
    ["part of a read", { viewStart: "load", fullReads: 1.5 }],
    [
      "too many reads",
      { viewStart: "load", fullReads: DOSSIER_LOAD_MAX_COUNT + 1 }
    ],
    ["a number for a flag", { viewStart: "load", earlyRead: 1 }],
    ["an object for a count", { viewStart: "load", dossier_refused: {} }],
    ["an array", [{ viewStart: "load" }]],
    ["null alone", null],
    ["a string", "load"]
  ])("refuses %s", (_case, value) => {
    expect(parseDossierLoad(value)).toBeNull();
  });
});

describe("readBoundedText", () => {
  const post = (body: BodyInit, headers: Record<string, string> = {}) =>
    new Request("https://slashwho.example/", {
      method: "POST",
      body,
      headers,
      duplex: "half"
    } as RequestInit);

  it("reads a body up to the limit", async () => {
    await expect(readBoundedText(post("é".repeat(4)), 8)).resolves.toBe("éééé");
    await expect(readBoundedText(post("é".repeat(4)), 7)).resolves.toBeNull();
  });

  it("stops reading a body that never declared its length", async () => {
    // Break caught: `request.text()` holds the whole body before anyone looks.
    let pulled = 0;
    let cancelled = false;
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        controller.enqueue(new Uint8Array(1_000));
      },
      cancel() {
        cancelled = true;
      }
    });
    await expect(readBoundedText(post(endless), 2_000)).resolves.toBeNull();
    expect(pulled).toBeLessThan(6);
    expect(cancelled).toBe(true);
  });

  it("gives nothing for a body its sender abandoned", async () => {
    const broken = new ReadableStream({
      pull(controller) {
        controller.error(new Error("aborted"));
      }
    });
    await expect(readBoundedText(post(broken), 100)).resolves.toBe("");
  });
});
