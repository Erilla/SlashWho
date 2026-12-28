import { appendFileSync } from "node:fs";
import { test, type Browser } from "playwright/test";
import { seedSnapshot, seedSyntheticEvidence } from "../e2e/support/seed";

const pairs = Number(process.env.BENCH_PAIRS ?? 20);
const out = process.env.BENCH_OUT!;

function instrument() {
  const m: Record<string, number> = { blocking: 0, longTasks: 0 };
  (window as any).__m = m;
  new PerformanceObserver((list) => {
    for (const e of list.getEntries()) { m.longTasks! += 1; m.blocking! += e.duration - 50; }
  }).observe({ type: "longtask", buffered: true });
  const at = (k: string) => { if (m[k] === undefined) { m[k] = -1; requestAnimationFrame(() => { const c = new MessageChannel(); c.port1.onmessage = () => { m[k] = performance.now(); }; c.port2.postMessage(0); }); } };
  const look = () => {
    const head = document.getElementById("dossier-characters-heading");
    if (head && head.getClientRects().length) at("shown");
    if (document.querySelector(".dossier-raid")) at("raids");
    if (head && Object.keys(head).some((k) => k.startsWith("__react"))) at("hydrated");
  };
  new MutationObserver(look).observe(document, { childList: true, subtree: true });
  const tick = () => { look(); if ((m.hydrated ?? 0) <= 0) requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
}

async function load(browser: Browser, url: string, rate: number) {
  const context = await browser.newContext({ extraHTTPHeaders: { "x-real-ip": "127.0.0.1" } });
  try {
    const page = await context.newPage();
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    const cdp = await context.newCDPSession(page);
    await cdp.send("Performance.enable");
    await cdp.send("Emulation.setCPUThrottlingRate", { rate });
    await page.addInitScript(instrument);
    await page.goto(url);
    await page.waitForFunction(() => { const m = (window as any).__m; return m.hydrated > 0 && m.raids > 0 && m.shown > 0; }, undefined, { timeout: 60_000, polling: 100 });
    await page.waitForTimeout(rate > 1 ? 2_500 : 1_200);
    const { metrics } = await cdp.send("Performance.getMetrics");
    const get = (n: string) => metrics.find((x) => x.name === n)!.value * 1000;
    const m = await page.evaluate(() => {
      const read = performance.getEntriesByType("resource").find((e) => /\/api\/dossiers\/[^/]+\/[^/]+\/[^/?]+$/.test(e.name)) as PerformanceResourceTiming | undefined;
      const nav = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming;
      return { ...(window as any).__m, fcp: performance.getEntriesByName("first-contentful-paint")[0]?.startTime, response: read?.responseEnd, html: nav.responseEnd };
    });
    return { ...m, task: get("TaskDuration"), script: get("ScriptDuration"), errors };
  } finally { await context.close(); }
}

test("bench", async ({ browser, baseURL }) => {
  const root = { region: "eu", realm: "silvermoon", name: "benchmedian" } as const;
  const names = ["benchmedian", ..."abcdefghi".split("").map((c) => `benchmedianalt${c}`)];
  const title = (s: string) => s[0]!.toUpperCase() + s.slice(1);
  await seedSnapshot({ key: root, displayName: "Benchmedian", refreshedAt: new Date(), characters: names.map((name) => ({ key: { ...root, name }, displayName: title(name), className: "Mage", level: 80 })) });
  for (const name of names) await seedSyntheticEvidence({ ...root, name }, { kills: 76, wipes: 161, tierBests: 2, cuttingEdges: 6 });
  const old = process.env.BENCH_OLD!, oldOn = process.env.BENCH_OLD_ON!, on = process.env.E2E_SERVER_RENDERED_URL!;
  const d = "/dossiers/eu/silvermoon/benchmedian";
  const cases = [["demo", old + "/demo", baseURL + "/demo"], ["client-read", old + d, baseURL + d], ["server-top", oldOn + d, on + d]] as const;
  for (let i = 0; i <= pairs; i += 1)
    for (const [name, before, after] of cases)
      for (const rate of [1, 4]) {
        const order = i % 2 ? [["before", before], ["after", after]] : [["after", after], ["before", before]];
        for (const [side, url] of order) appendFileSync(out, JSON.stringify({ i, name, rate, side, ...(await load(browser, url!, rate)) }) + "\n");
      }
});
