/**
 * PROTOTYPE (#1030): loads each dossier in each version in turn, in a fresh
 * browser context each time, and prints medians and ranges. Needs stack.mts.
 *
 *   PROFILE=phone|desktop RUNS=7 DOSSIERS=small,large MODES=off,full,split,top,late,hold \
 *     corepack pnpm exec tsx tests/profile/prototype-1030/browser.mts
 */
import { writeFileSync } from "node:fs";
import { chromium, devices } from "playwright";

import { dossiers, servers, visitor } from "./servers";

const phone = process.env.PROFILE !== "desktop";
const runs = Number(process.env.RUNS ?? 7);
const modes = (process.env.MODES ?? "off,full,split,top,late,hold").split(",");
const names = (process.env.DOSSIERS ?? "small,large").split(
  ","
) as (keyof typeof dossiers)[];

type Marks = Record<string, number>;

/** Runs before the page's scripts; every time is on the page's own clock. */
function instrument() {
  const marks: Record<string, number> = { cls: 0, blockedMs: 0, longestMs: 0 };
  (window as unknown as { __marks: typeof marks }).__marks = marks;
  let sessionValue = 0;
  let sessionStart = 0;
  let sessionEnd = 0;
  new PerformanceObserver((list) => {
    for (const entry of list.getEntries() as (PerformanceEntry & {
      value: number;
      hadRecentInput: boolean;
    })[]) {
      if (entry.hadRecentInput) continue;
      const at = entry.startTime;
      if (at - sessionEnd > 1000 || at - sessionStart > 5000) {
        sessionValue = 0;
        sessionStart = at;
      }
      sessionEnd = at;
      sessionValue += entry.value;
      marks.cls = Math.max(marks.cls!, sessionValue);
    }
  }).observe({ type: "layout-shift", buffered: true });
  new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) marks.lcp = entry.startTime;
  }).observe({ type: "largest-contentful-paint", buffered: true });
  new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) {
      marks.blockedMs! += Math.max(0, entry.duration - 50);
      marks.longestMs = Math.max(marks.longestMs!, entry.duration);
    }
  }).observe({ type: "longtask", buffered: true });

  // A thing counts as shown one frame after it is laid out and visible: a
  // streamed section sits in a hidden element before React reveals it.
  const shown = (name: string, find: () => Element | null | undefined) => {
    if (marks[name] !== undefined || !find()?.checkVisibility()) return;
    marks[name] = -1;
    requestAnimationFrame(() =>
      setTimeout(() => (marks[name] = performance.now()))
    );
  };
  const visibleToggle = () =>
    [
      ...document.querySelectorAll<HTMLButtonElement>(
        ".dossier-character-visibility-toggle, button[aria-pressed]"
      )
    ].find((button) => button.checkVisibility());
  const frame = () => {
    shown("readable", () =>
      document.getElementById("dossier-characters-heading")
    );
    shown("whole", () =>
      [...document.querySelectorAll(".dossier-raid")].at(-1)
    );
    requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);

  // The first moment React has a handler on the control, then a press of it,
  // timed to the frame that shows the answer.
  const timer = setInterval(() => {
    const toggle = visibleToggle();
    if (
      !toggle ||
      !Object.keys(toggle).some((key) => key.startsWith("__reactProps"))
    )
      return;
    clearInterval(timer);
    marks.hydrated = performance.now();
    const before = toggle.outerHTML;
    toggle.click();
    const wait = () => {
      if (toggle.outerHTML === before) return void requestAnimationFrame(wait);
      requestAnimationFrame(() =>
        setTimeout(() => (marks.tapAnswered = performance.now()))
      );
    };
    wait();
  }, 25);
}

const browser = await chromium.launch({
  ...(process.env.CHROMIUM ? { executablePath: process.env.CHROMIUM } : {}),
  // Artwork and icons live on other hosts. Nothing but this machine is reached.
  args: [
    "--no-proxy-server",
    "--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1"
  ]
});

async function load(mode: string, name: keyof typeof dossiers): Promise<Marks> {
  const { port } = servers.find((server) => server.mode === mode)!;
  const context = await browser.newContext({
    ...(phone ? devices["Pixel 7"] : devices["Desktop Chrome"]),
    extraHTTPHeaders: visitor
  });
  try {
    const page = await context.newPage();
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("console", (message) => {
      if (
        message.type() === "error" &&
        !/ERR_NAME|Failed to load/.test(message.text())
      )
        errors.push(message.text());
    });
    const cdp = await context.newCDPSession(page);
    await cdp.send("Network.enable");
    if (phone) {
      await cdp.send("Network.emulateNetworkConditions", {
        offline: false,
        latency: 150,
        downloadThroughput: 1_600_000 / 8,
        uploadThroughput: 750_000 / 8
      });
      await cdp.send("Emulation.setCPUThrottlingRate", { rate: 4 });
    }
    const kinds = new Map<string, string>();
    const bytes: Marks = { html: 0, js: 0, api: 0 };
    let reads = 0;
    cdp.on("Network.responseReceived", ({ requestId, response, type }) => {
      const { pathname } = new URL(response.url);
      const read = /^\/api\/dossiers\/eu\/[^/]+\/[^/]+$/.test(pathname);
      if (read) reads += 1;
      kinds.set(
        requestId,
        type === "Document"
          ? "html"
          : read
            ? "api"
            : pathname.endsWith(".js")
              ? "js"
              : "other"
      );
    });
    cdp.on("Network.loadingFinished", ({ requestId, encodedDataLength }) => {
      const kind = kinds.get(requestId);
      if (kind && kind in bytes) bytes[kind]! += encodedDataLength;
    });
    // tsx names functions through a helper that the page does not have.
    await page.addInitScript("globalThis.__name = (value) => value");
    await page.addInitScript(instrument);
    await page.goto(`http://127.0.0.1:${port}${dossiers[name]}`, {
      waitUntil: "commit"
    });
    await page
      .waitForFunction(
        () => {
          const { readable, whole, tapAnswered } = (
            window as unknown as { __marks: Record<string, number> }
          ).__marks;
          return readable! > 0 && whole! > 0 && tapAnswered! > 0;
        },
        undefined,
        { timeout: 20_000, polling: 100 }
      )
      .catch(async (cause: unknown) => {
        const marks = await page.evaluate("JSON.stringify(window.__marks)");
        throw new Error(`${mode} ${name} ${marks} ${errors.join()}`, { cause });
      });
    // Long enough for a late shift, paint or read to be counted.
    await page.waitForTimeout(700);
    const marks = await page.evaluate(() => {
      const { __marks } = window as unknown as {
        __marks: Record<string, number>;
      };
      const [navigation] = performance.getEntriesByType(
        "navigation"
      ) as PerformanceNavigationTiming[];
      return {
        ...__marks,
        ttfb: navigation!.responseStart,
        htmlDone: navigation!.responseEnd,
        firstPaint: performance.getEntriesByName("first-contentful-paint")[0]!
          .startTime,
        nodes: document.querySelectorAll("*").length
      };
    });
    if (errors.length) console.error(mode, name, errors.slice(0, 2));
    return { ...marks, ...bytes, reads };
  } finally {
    await context.close();
  }
}

const all: Record<string, Marks[]> = {};
for (const name of names) {
  for (const mode of modes) await load(mode, name); // discarded
  for (let run = 0; run < runs; run += 1)
    // Alternated, and each round starts with a different version.
    for (let index = 0; index < modes.length; index += 1) {
      const mode = modes[(run + index) % modes.length]!;
      (all[`${name} ${mode}`] ??= []).push(await load(mode, name));
    }
}
await browser.close();

const columns = [
  "ttfb",
  "firstPaint",
  "readable",
  "whole",
  "lcp",
  "hydrated",
  "tapAnswered",
  "cls",
  "blockedMs",
  "longestMs",
  "htmlDone",
  "html",
  "js",
  "api",
  "reads",
  "nodes"
];
for (const column of columns) {
  const cells = Object.entries(all).map(([label, loads]) => {
    const values = loads
      .map((marks) => marks[column] ?? NaN)
      .sort((a, b) => a - b);
    const round = (value: number) =>
      column === "cls" ? value.toFixed(3) : `${Math.round(value)}`;
    return `${label}: ${round(values[Math.floor(values.length / 2)]!)} (${round(values[0]!)}-${round(values.at(-1)!)})`;
  });
  console.log(`${column.padEnd(12)} ${cells.join(" | ")}`);
}
if (process.env.OUT) writeFileSync(process.env.OUT, JSON.stringify(all));
