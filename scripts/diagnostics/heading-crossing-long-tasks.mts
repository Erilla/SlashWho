#!/usr/bin/env tsx
// Measure what a dossier's main thread does as it first appears, and as its
// heading scrolls out of view and back (#831).
// Run against a production build that is already serving:
//   corepack pnpm exec tsx scripts/diagnostics/heading-crossing-long-tasks.mts \
//     --url http://127.0.0.1:3000/demo
// Options: --loads N (default 3), --profile phone|desktop (default both).
// With --dossier <file>, the page's dossier reads are answered from that saved
// dossier, with every collection finished so that nothing polls, and its other
// API calls are dropped, so a live dossier page can be
// measured with no database or provider behind it:
//     --url http://127.0.0.1:3000/dossiers/eu/silvermoon/ryii \
//     --dossier apps/web/src/app/demo/ryii-dossier.json
//
// Each load is one fresh page, so --loads 1 with one profile costs the server
// a single dossier view. It prints timings and whether the page announced
// anything, never what a dossier holds. The browser reports only tasks of
// 50 ms or more, so "none" means every task was shorter than that. Script time
// is all the JavaScript a crossing ran, which shows work below that threshold.
import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";

import {
  chromium,
  type Browser,
  type CDPSession,
  type Page
} from "playwright/test";

import { runIfMain } from "../lib/cli.mts";

const profiles = {
  phone: {
    cpuThrottle: 4,
    context: {
      viewport: { width: 375, height: 812 },
      deviceScaleFactor: 3,
      isMobile: true,
      hasTouch: true
    }
  },
  desktop: {
    cpuThrottle: 1,
    context: { viewport: { width: 1440, height: 900 } }
  }
} as const;
type ProfileName = keyof typeof profiles;

type Crossing = { longTasks: number[]; scriptMs: number; badgeMs: number };
type Load = {
  /** Long tasks that began after the dossier was on the page. */
  afterDossier: number[];
  /** All the JavaScript the page ran up to 2.5 s after the dossier appeared. */
  loadScriptMs: number;
  announced: boolean;
  away: Crossing;
  back: Crossing;
};

type Marks = {
  longTasks: { start: number; duration: number }[];
  dossierAt: number | null;
  announced: boolean;
  scrolledAt: number;
  badgeAt: number | null;
};

/** Runs in the page before its scripts. */
function observe(): void {
  const marks: Marks = {
    longTasks: [],
    dossierAt: null,
    announced: false,
    scrolledAt: 0,
    badgeAt: null
  };
  (window as unknown as { __crossing: Marks }).__crossing = marks;
  new PerformanceObserver((list) => {
    for (const entry of list.getEntries())
      marks.longTasks.push({
        start: entry.startTime,
        duration: Math.round(entry.duration)
      });
  }).observe({ type: "longtask" });
  new MutationObserver(() => {
    if (document.getElementById("historic-mythic-evidence-heading"))
      marks.dossierAt ??= performance.now();
    const region = document.querySelector(
      '.dossier-page > [role="status"][aria-live]'
    );
    if (region?.textContent) marks.announced = true;
  }).observe(document, { childList: true, characterData: true, subtree: true });
}

/** The saved dossier as a page would read it once all collection had ended. */
async function settledDossier(path: string): Promise<string> {
  const saved = JSON.parse(await readFile(path, "utf8")) as {
    characters: { evidenceState?: string }[];
  };
  return JSON.stringify({
    ...saved,
    research: { state: "complete", message: "Complete." },
    characters: saved.characters.map((character) => ({
      ...character,
      researchState: "complete",
      evidenceState:
        character.evidenceState === "partial" ? "partial" : "complete"
    }))
  });
}

async function scriptSeconds(session: CDPSession): Promise<number> {
  const { metrics } = await session.send("Performance.getMetrics");
  const metric = metrics.find(({ name }) => name === "ScriptDuration");
  if (!metric) throw new Error("script_duration_missing");
  return metric.value;
}

async function cross(
  page: Page,
  session: CDPSession,
  away: boolean
): Promise<Crossing> {
  const before = await scriptSeconds(session);
  await page.evaluate((leaving) => {
    const marks = (window as unknown as { __crossing: Marks }).__crossing;
    marks.longTasks = [];
    marks.badgeAt = null;
    const observer = new MutationObserver(() => {
      const shown = document.querySelector(".dossier-header-identity") !== null;
      if (shown !== leaving) return;
      marks.badgeAt = performance.now();
      observer.disconnect();
    });
    observer.observe(document.body, { childList: true, subtree: true });
    const heading = document.querySelector(".dossier-heading")!;
    marks.scrolledAt = performance.now();
    window.scrollTo({
      top: leaving
        ? window.scrollY + heading.getBoundingClientRect().bottom + 100
        : 0,
      behavior: "instant"
    });
  }, away);
  await page.waitForTimeout(700);
  const scriptMs = ((await scriptSeconds(session)) - before) * 1_000;
  const marks = await page.evaluate(
    () => (window as unknown as { __crossing: Marks }).__crossing
  );
  if (marks.badgeAt === null) throw new Error("badge_not_seen");
  return {
    longTasks: marks.longTasks.map((task) => task.duration),
    scriptMs: Math.round(scriptMs),
    badgeMs: Math.round(marks.badgeAt - marks.scrolledAt)
  };
}

async function measureLoad(
  browser: Browser,
  url: string,
  name: ProfileName,
  dossier: string | null
): Promise<Load> {
  const profile = profiles[name];
  const context = await browser.newContext(profile.context);
  try {
    const page = await context.newPage();
    await page.addInitScript(observe);
    if (dossier !== null)
      await page.route("**/api/**", (route) =>
        route.request().method() === "GET" &&
        /^\/api\/dossiers\/[^/]+\/[^/]+\/[^/]+$/.test(
          new URL(route.request().url()).pathname
        )
          ? route.fulfill({ contentType: "application/json", body: dossier })
          : route.abort()
      );
    const session = await context.newCDPSession(page);
    await session.send("Performance.enable");
    await session.send("Emulation.setCPUThrottlingRate", {
      rate: profile.cpuThrottle
    });
    await page.goto(url, { waitUntil: "load" });
    await page.waitForFunction(
      () =>
        (window as unknown as { __crossing: Marks }).__crossing.dossierAt !==
        null
    );
    // Long enough for a second render after the first, and for a quiet page.
    await page.waitForTimeout(2_500);
    const loadScriptMs = Math.round((await scriptSeconds(session)) * 1_000);
    const first = await page.evaluate(
      () => (window as unknown as { __crossing: Marks }).__crossing
    );
    return {
      afterDossier: first.longTasks
        .filter((task) => task.start > first.dossierAt!)
        .map((task) => task.duration),
      loadScriptMs,
      announced: first.announced,
      away: await cross(page, session, true),
      back: await cross(page, session, false)
    };
  } finally {
    await context.close();
  }
}

function tasks(durations: readonly number[]): string {
  return durations.length === 0 ? "none" : `${durations.join(" + ")} ms`;
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      url: { type: "string" },
      dossier: { type: "string" },
      loads: { type: "string", default: "3" },
      profile: { type: "string" }
    }
  });
  const loads = Number(values.loads);
  if (!values.url) throw new Error("missing_arguments");
  if (!Number.isSafeInteger(loads) || loads < 1)
    throw new Error("invalid_loads");
  const names = (Object.keys(profiles) as ProfileName[]).filter(
    (name) => values.profile === undefined || values.profile === name
  );
  if (names.length === 0) throw new Error("invalid_profile");

  const dossier = values.dossier ? await settledDossier(values.dossier) : null;
  const browser = await chromium.launch();
  try {
    for (const name of names) {
      for (let load = 1; load <= loads; load += 1) {
        const sample = await measureLoad(browser, values.url, name, dossier);
        console.log(`${name}, load ${load} of ${loads}`);
        console.log(
          `  long tasks after the dossier appeared: ${tasks(sample.afterDossier)}, script in all ${sample.loadScriptMs} ms`
        );
        console.log(`  announced on load: ${sample.announced ? "yes" : "no"}`);
        for (const [label, crossing] of [
          ["heading leaves", sample.away],
          ["heading returns", sample.back]
        ] as const)
          console.log(
            `  ${label}: long tasks ${tasks(crossing.longTasks)}, script ${crossing.scriptMs} ms, badge after ${crossing.badgeMs} ms`
          );
      }
    }
  } finally {
    await browser.close();
  }
}

runIfMain(import.meta.url, main, "heading_crossing_long_tasks_failed");
