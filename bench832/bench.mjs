import { chromium, firefox, webkit } from "playwright"; import { readFileSync } from "node:fs";
const [which, device] = process.argv.slice(2); const LOADS = 10;
const size = device === "phone" ? { width: 390, height: 844 } : { width: 1366, height: 900 };
const med = (v) => { const s = v.toSorted((a, b) => a - b); return s.length % 2 ? s[s.length >> 1] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2; };
const demo = JSON.parse(readFileSync("apps/web/src/app/demo/ryii-dossier.json", "utf8"));
// Every raid full of kills, as ryun's is nearly so: incomplete bosses take another boss's kill.
const kills = demo.raids.flatMap((r) => r.bosses).filter((b) => b.state === "kill"); let k = 0;
const large = { ...demo, raids: demo.raids.map((r) => ({ ...r, bosses: r.bosses.map((b) => b.state === "kill" ? b : { ...kills[k++ % kills.length], bossId: b.bossId, bossName: b.bossName, bossOrder: b.bossOrder, imageUrl: b.imageUrl }) })) };
const ids = demo.raids.map((r) => `dossier-raid-${r.raidId}`);
const mocked = async (p) => {
  await p.route(/^(?!http:\/\/127\.0\.0\.1)/, (r) => r.abort());
  await p.route(/\/api\/dossiers\/eu\//, (r) => r.fulfill({ contentType: "application/json", body: JSON.stringify(large) }));
  await p.route(/\/api\/dossiers$/, (r) => r.fulfill({ status: 503, contentType: "application/json", body: "{}" }));
  await p.route(/\/api\/dossiers\/evidence-runs/, (r) => r.fulfill({ status: 503, contentType: "application/json", body: "{}" }));
};
const path = which === "large" ? "/dossiers/eu/silvermoon/ryii" : "/demo";
const gap = (p, id) => p.evaluate((id) => Math.round(document.getElementById(id).getBoundingClientRect().top - document.querySelector(".site-header").getBoundingClientRect().bottom), id);
const wait = (p, n) => p.waitForTimeout(n);

if (which === "browsers") {
  for (const type of [chromium, firefox, webkit]) for (const port of [4001, 4002]) {
    const b = await type.launch();
    for (const s of [{ width: 390, height: 844 }, { width: 1366, height: 900 }]) {
      const open = async (url, hold) => { const c = await b.newContext({ viewport: s }); const p = await c.newPage(); await mocked(p);
        if (hold) await p.addInitScript(() => { window.requestIdleCallback = () => 0; });
        await p.goto(`http://127.0.0.1:${port}${url}`, { waitUntil: "domcontentloaded" }); await p.waitForSelector("html[data-dossier-scrollbar]"); await p.waitForSelector(".dossier-raid"); return p; };
      const tag = `${type.name()} ${b.version()} ${port === 4001 ? "before" : "after "} ${s.width}`;
      let p = await open("/demo", true); const o = { cv: await p.evaluate(() => getComputedStyle(document.querySelectorAll(".dossier-raid")[20]).contentVisibility ?? "none") };
      o.jumps = []; for (const id of [ids[28], ids[0], ids[14]]) { await p.evaluate((id) => document.querySelector(`.dossier-section-navigation a[href="#${id}"]`).click(), id); await wait(p, 700); o.jumps.push(await gap(p, id)); }
      o.drift = await p.evaluate(async () => { const f = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))); scrollTo(0, 1e6); await f(); await f(); const out = []; for (let i = 0; i < 60; i++) { const h = [...document.querySelectorAll("h3,h4")].find((e) => { const t = e.getBoundingClientRect().top; return t > 300 && t < 800 && (!e.checkVisibility || e.checkVisibility({ contentVisibilityAuto: true })); }); const y = scrollY, t = h?.getBoundingClientRect().top; scrollBy(0, -250); const m = scrollY - y; await f(); if (h) { const d = h.getBoundingClientRect().top - t + m; if (Math.abs(d) > 1) out.push(Math.round(d)); } } return out; });
      await p.context().close();
      for (const [name, url] of [["demoFragment", "/demo"], ["liveFragment", "/dossiers/eu/silvermoon/ryii"]]) { p = await open(`${url}#${ids[28]}`, false); await wait(p, 2500); o[name] = await gap(p, ids[28]); o.undrawn = await p.locator(".dossier-raid:not([data-drawn])").count(); await p.context().close(); }
      console.log(tag, JSON.stringify(o));
    }
    await b.close();
  }
  process.exit(0);
}

const browser = await chromium.launch(); const rows = { before: [], after: [] };
async function load(port) {
  const c = await browser.newContext({ viewport: size, deviceScaleFactor: device === "phone" ? 2 : 1, isMobile: device === "phone", hasTouch: device === "phone" });
  const p = await c.newPage(); await mocked(p); const cdp = await c.newCDPSession(p);
  if (device === "phone") await cdp.send("Emulation.setCPUThrottlingRate", { rate: 4 });
  await p.addInitScript(() => {
    const seen = new MutationObserver(() => { if (!document.getElementById("limitations-heading")) return; seen.disconnect(); performance.mark("bench-dom"); requestAnimationFrame(() => { const ch = new MessageChannel(); ch.port1.onmessage = () => performance.mark("bench-frame"); ch.port2.postMessage(0); }); });
    seen.observe(document, { childList: true, subtree: true });
    window.__long = []; new PerformanceObserver((l) => { for (const e of l.getEntries()) window.__long.push([e.startTime, e.duration]); }).observe({ type: "longtask", buffered: true });
    window.__ev = []; new PerformanceObserver((l) => { for (const e of l.getEntries()) if (e.interactionId) window.__ev.push(e.duration); }).observe({ type: "event", durationThreshold: 16 });
  });
  const events = []; cdp.on("Tracing.dataCollected", (e) => events.push(...e.value)); const done = new Promise((r) => cdp.once("Tracing.tracingComplete", r));
  await cdp.send("Tracing.start", { categories: "devtools.timeline,blink.user_timing,loading", transferMode: "ReportEvents" });
  await p.goto(`http://127.0.0.1:${port}${path}`, { waitUntil: "domcontentloaded" });
  await p.waitForFunction(() => performance.getEntriesByName("bench-frame").length);
  if (port === 4002) await p.waitForFunction(() => !document.querySelector(".dossier-raid:not([data-drawn])"));
  await wait(p, 700);
  await cdp.send("Tracing.end"); await done;
  const dom = events.find((e) => e.name === "bench-dom"), frame = events.find((e) => e.name === "bench-frame");
  const names = { Layout: "layout", UpdateLayoutTree: "style", PrePaint: "paint", Paint: "paint", Layerize: "paint", Commit: "paint" };
  const sum = { layout: 0, style: 0, paint: 0, allRendering: 0 };
  for (const e of events) { const n = names[e.name]; if (!n || !e.dur || e.pid !== frame.pid || e.tid !== frame.tid) continue; sum.allRendering += e.dur / 1000; if (e.ts <= frame.ts) sum[n] += e.dur / 1000; }
  const page = await p.evaluate(() => { const at = (n) => performance.getEntriesByName(n)[0].startTime; const f = at("bench-frame"); return { fcp: performance.getEntriesByName("first-contentful-paint")[0]?.startTime ?? 0, domToFrame: f - at("bench-dom"), firstLong: Math.max(0, ...window.__long.filter(([s]) => s < f).map(([, d]) => d)), laterLong: Math.max(0, ...window.__long.filter(([s]) => s >= f).map(([, d]) => d)), elements: document.querySelectorAll("*").length, bosses: document.querySelectorAll(".dossier-boss").length, height: document.documentElement.scrollHeight }; });
  const s = p.locator(".dossier-boss summary").first(); await s.scrollIntoViewIfNeeded(); await wait(p, 300); await p.evaluate(() => { window.__ev = []; }); if (device === "phone") await s.tap(); else await s.click(); await wait(p, 600);
  const inp = await p.evaluate(() => Math.max(0, ...window.__ev));
  await c.close(); return { ...sum, firstFrameRendering: sum.layout + sum.style + sum.paint, ...page, panelInp: inp };
}
for (const port of [4001, 4002]) await load(port);
for (let i = 0; i < LOADS; i++) for (const [n, port] of i % 2 ? [["after", 4002], ["before", 4001]] : [["before", 4001], ["after", 4002]]) rows[n].push(await load(port));
console.log(`${which} ${device}, ${LOADS} loads each, median [min-max]`);
for (const key of Object.keys(rows.before[0])) console.log(key.padEnd(20), ...["before", "after"].map((n) => { const v = rows[n].map((r) => r[key]); return `${n} ${Math.round(med(v))} [${Math.round(Math.min(...v))}-${Math.round(Math.max(...v))}]`.padEnd(34); }));
await browser.close();
