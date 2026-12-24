#!/usr/bin/env tsx
// Measure how long a dossier's eye toggle takes to respond (#833).
// Run against a production build that is already serving:
//   corepack pnpm exec tsx scripts/diagnostics/visibility-toggle-inp.mts \
//     --url http://127.0.0.1:3000/demo --character Ryan
// Options: --loads N (default 3), --profile phone|desktop (default both).
//
// Each load is one fresh page and one hide then show, so --loads 1 with one
// profile costs the server a single dossier view. It prints timings only.
import { parseArgs } from "node:util";

import { chromium, type Browser, type Page } from "playwright/test";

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

type Timing = {
  /**
   * The slowest event of the interaction, which is what INP reports. Event
   * Timing leaves out anything under 16 ms, so 16 here means "at most 16".
   */
  interactionMs: number;
  /** From the press to the evidence list showing the new filter. */
  evidenceMs: number;
  longestTaskMs: number;
};

type Marks = {
  /** How long each event of the interaction took to reach the screen. */
  events: number[];
  pressedAt: number | null;
  longTasks: number[];
  evidenceAt: number | null;
};

/** Runs in the page before its scripts. */
function observe(): void {
  const marks: Marks = {
    events: [],
    pressedAt: null,
    longTasks: [],
    evidenceAt: null
  };
  (window as unknown as { __toggle: Marks }).__toggle = marks;
  new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) {
      const { interactionId = 0 } = entry as unknown as {
        interactionId?: number;
      };
      if (interactionId > 0) marks.events.push(entry.duration);
    }
  }).observe({
    type: "event",
    durationThreshold: 16
  } as PerformanceObserverInit);
  new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) marks.longTasks.push(entry.duration);
  }).observe({ type: "longtask" });
  addEventListener(
    "pointerdown",
    (event) => {
      marks.pressedAt = event.timeStamp;
    },
    { capture: true }
  );
}

async function toggle(
  page: Page,
  character: string,
  hide: boolean,
  touch: boolean
): Promise<Timing> {
  const eye = page.getByRole("button", {
    name: `Show ${character} in the evidence`,
    exact: true
  });
  await eye.scrollIntoViewIfNeeded();
  // Let the page go quiet, so the timing is the toggle's alone.
  await page.waitForTimeout(1_000);
  await page.evaluate((filtered) => {
    const marks = (window as unknown as { __toggle: Marks }).__toggle;
    marks.events = [];
    marks.pressedAt = null;
    marks.longTasks = [];
    marks.evidenceAt = null;
    // The line saying how many characters are shown commits with the evidence.
    const observer = new MutationObserver(() => {
      const shown = document.querySelector(".dossier-evidence-filter") !== null;
      if (shown !== filtered) return;
      marks.evidenceAt = performance.now();
      observer.disconnect();
    });
    observer.observe(document.body, { childList: true, subtree: true });
  }, hide);
  if (touch) await eye.tap();
  else await eye.click();
  await page.waitForFunction(
    () =>
      (window as unknown as { __toggle: Marks }).__toggle.evidenceAt !== null
  );
  await page.waitForTimeout(1_000);
  const pressed = await eye.getAttribute("aria-pressed");
  if (pressed !== String(!hide)) throw new Error("toggle_state_unexpected");

  const marks = await page.evaluate(
    () => (window as unknown as { __toggle: Marks }).__toggle
  );
  if (marks.pressedAt === null || marks.evidenceAt === null)
    throw new Error("toggle_not_measured");
  return {
    interactionMs: Math.max(16, ...marks.events),
    evidenceMs: Math.round(marks.evidenceAt - marks.pressedAt),
    longestTaskMs: Math.round(Math.max(0, ...marks.longTasks))
  };
}

async function measureLoad(
  browser: Browser,
  url: string,
  character: string,
  name: ProfileName
): Promise<{ hide: Timing; show: Timing }> {
  const profile = profiles[name];
  const context = await browser.newContext(profile.context);
  try {
    const page = await context.newPage();
    await page.addInitScript(observe);
    await page.goto(url, { waitUntil: "load" });
    await page
      .getByRole("heading", { name: "Historic Mythic boss evidence" })
      .waitFor();
    const session = await context.newCDPSession(page);
    await session.send("Emulation.setCPUThrottlingRate", {
      rate: profile.cpuThrottle
    });
    const touch = name === "phone";
    return {
      hide: await toggle(page, character, true, touch),
      show: await toggle(page, character, false, touch)
    };
  } finally {
    await context.close();
  }
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[middle]!
    : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      url: { type: "string" },
      character: { type: "string" },
      loads: { type: "string", default: "3" },
      profile: { type: "string" }
    }
  });
  const loads = Number(values.loads);
  if (!values.url || !values.character) throw new Error("missing_arguments");
  if (!Number.isSafeInteger(loads) || loads < 1)
    throw new Error("invalid_loads");
  const names = (Object.keys(profiles) as ProfileName[]).filter(
    (name) => values.profile === undefined || values.profile === name
  );
  if (names.length === 0) throw new Error("invalid_profile");

  const browser = await chromium.launch();
  try {
    for (const name of names) {
      const samples: { hide: Timing; show: Timing }[] = [];
      for (let load = 0; load < loads; load += 1)
        samples.push(
          await measureLoad(browser, values.url, values.character, name)
        );
      for (const action of ["hide", "show"] as const) {
        const line = (field: keyof Timing) => {
          const all = samples.map((sample) => sample[action][field]);
          return `median ${median(all)} ms (${all.join(", ")})`;
        };
        console.log(`${name} ${action}, n=${loads}`);
        console.log(`  interaction:      ${line("interactionMs")}`);
        console.log(`  evidence updated: ${line("evidenceMs")}`);
        console.log(`  longest task:     ${line("longestTaskMs")}`);
      }
    }
  } finally {
    await browser.close();
  }
}

runIfMain(import.meta.url, main, "visibility_toggle_inp_failed");
