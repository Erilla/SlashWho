import { chromium } from "playwright";
import { readFileSync } from "node:fs";
const [mode, which, device] = process.argv.slice(2);
const LOADS = 25;
const phone = device === "phone";
const size = phone ? { width: 390, height: 844 } : { width: 1366, height: 900 };
const demo = JSON.parse(readFileSync("apps/web/src/app/demo/ryii-dossier.json", "utf8"));
const kills = demo.raids.flatMap((r) => r.bosses).filter((b) => b.state === "kill");
let k = 0;
const large = { ...demo, raids: demo.raids.map((r) => ({ ...r, bosses: r.bosses.map((b) => b.state === "kill" ? b : { ...kills[k++ % kills.length], bossId: b.bossId, bossName: b.bossName, bossOrder: b.bossOrder, imageUrl: b.imageUrl }) })) };
const path = which === "large" ? "/dossiers/eu/silvermoon/ryii" : "/demo";
const wait = (p, n) => p.waitForTimeout(n);
const med = (v) => { const s = v.toSorted((a, b) => a - b); return s.length % 2 ? s[s.length >> 1] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2; };
const json = (status, body) => ({ status, contentType: "application/json", body });
const browser = await chromium.launch();
console.log("chromium", browser.version());

async function load(port, invalidations) {
  const c = await browser.newContext({ viewport: size, deviceScaleFactor: phone ? 2 : 1, isMobile: phone, hasTouch: phone });
  const p = await c.newPage();
  await p.route(/^(?!http:\/\/127\.0\.0\.1)/, (r) => r.abort());
  await p.route(/\/api\/dossiers\/eu\//, (r) => r.fulfill(json(200, JSON.stringify(large))));
  await p.route(/\/api\/dossiers$/, (r) => r.fulfill(json(503, "{}")));
  await p.route(/\/api\/dossiers\/evidence-runs/, (r) => r.fulfill(json(503, "{}")));
  const cdp = await c.newCDPSession(p);
  if (phone) await cdp.send("Emulation.setCPUThrottlingRate", { rate: 4 });
  await p.addInitScript(() => {
    const seen = new MutationObserver(() => {
      if (!document.getElementById("limitations-heading")) return;
      seen.disconnect();
      performance.mark("bench-dom");
      requestAnimationFrame(() => { const ch = new MessageChannel(); ch.port1.onmessage = () => performance.mark("bench-frame"); ch.port2.postMessage(0); });
    });
    seen.observe(document, { childList: true, subtree: true });
    window.__long = []; window.__loaf = [];
    new PerformanceObserver((l) => { for (const e of l.getEntries()) window.__long.push([e.startTime, e.duration]); }).observe({ type: "longtask", buffered: true });
    new PerformanceObserver((l) => { for (const e of l.getEntries()) window.__loaf.push([e.startTime, e.duration, e.scripts.map((s) => [s.startTime, s.forcedStyleAndLayoutDuration, s.invoker])]); }).observe({ type: "long-animation-frame", buffered: true });
  });
  const events = [];
  cdp.on("Tracing.dataCollected", (e) => events.push(...e.value));
  const done = new Promise((r) => cdp.once("Tracing.tracingComplete", r));
  await cdp.send("Tracing.start", { transferMode: "ReportEvents", categories: "devtools.timeline,blink.user_timing,loading" + (invalidations ? ",disabled-by-default-devtools.timeline.invalidationTracking,disabled-by-default-devtools.timeline.stack" : "") });
  await p.goto(`http://127.0.0.1:${port}${path}`, { waitUntil: "domcontentloaded" });
  await p.waitForFunction(() => performance.getEntriesByName("bench-frame").length);
  await p.waitForFunction(() => !document.querySelector(".dossier-raid:not([data-drawn])"));
  await wait(p, 1200);
  await p.evaluate(() => performance.mark("bench-scroll"));
  await wait(p, 100);
  // Input scrolling: the page's own scroll listener runs as it does for a visitor.
  await p.mouse.move(size.width / 2, size.height / 2);
  await p.mouse.wheel(0, 300);
  await wait(p, 1800);
  await cdp.send("Tracing.end"); await done;
  const at = (n) => events.find((e) => e.name === n);
  const dom = at("bench-dom"), frame = at("bench-frame"), scroll = at("bench-scroll");
  const main = events.filter((e) => e.pid === frame.pid && e.tid === frame.tid).sort((a, b) => a.ts - b.ts || (b.dur ?? 0) - (a.dur ?? 0));
  const scripts = main.filter((e) => ["FunctionCall", "EvaluateScript", "RunMicrotasks", "v8.callFunction"].includes(e.name) && e.dur);
  const forced = (e) => scripts.some((s) => s.ts <= e.ts && s.ts + s.dur >= e.ts + e.dur);
  const page = await p.evaluate(() => { const f = performance.getEntriesByName("bench-frame")[0].startTime, d = performance.getEntriesByName("bench-dom")[0].startTime, s = performance.getEntriesByName("bench-scroll")[0].startTime;
    const later = window.__long.filter(([t]) => t >= f && t < s).map(([, x]) => x);
    const total = (from) => window.__loaf.flatMap(([, , scripts]) => scripts).filter(([t]) => t >= from && t < s).reduce((n, x) => n + x[1], 0);
    return { domToFrame: f - d, longAfterFrame: later.reduce((a, b) => a + b, 0), blockingAfterFrame: later.reduce((a, b) => a + Math.max(0, b - 50), 0), longestAfterFrame: Math.max(0, ...later), loafForcedAll: total(0), loafForcedAfterFrame: total(f), elements: document.querySelectorAll("*").length }; });
  await c.close();
  const out = { forcedStyle: 0, forcedLayout: 0, forcedAfterFrame: 0, style: 0, layout: 0, rendering: 0, scrollStyle: 0, scrollElements: 0 };
  for (const e of main) {
    const kind = { Layout: "layout", UpdateLayoutTree: "style", PrePaint: "other", Paint: "other", Layerize: "other", Commit: "other" }[e.name];
    if (!kind || !e.dur) continue;
    const ms = e.dur / 1000;
    if (e.ts >= scroll.ts) { if (kind === "style") { out.scrollStyle += ms; out.scrollElements += e.args.elementCount ?? 0; } continue; }
    out.rendering += ms;
    if (kind === "other") continue;
    out[kind] += ms;
    if (forced(e)) { out[kind === "style" ? "forcedStyle" : "forcedLayout"] += ms; if (e.ts > frame.ts) out.forcedAfterFrame += ms; }
  }
  if (invalidations) report(main, dom, frame, scroll, forced);
  return { ...out, ...page };
}

const sources = new Map();
function where(f) { if (!f) return "-"; return `${f.functionName || "?"} ${f.url.split("/").pop()}:${f.lineNumber}:${f.columnNumber}`; }
function report(main, dom, frame, scroll, forced) {
  let pending = new Map();
  const rel = (e) => ((e.ts - frame.ts) / 1000).toFixed(0);
  console.log(`--- trace; dom at ${rel(dom)} frame at 0 scroll at ${rel(scroll)}`);
  for (const e of main) {
    if (/Invalidat/.test(e.name) && !/^(Layout|Paint)Invalidation/.test(e.name)) {
      const d = e.args.data ?? {};
      const st = d.stackTrace ?? [];
      for (const f of st.slice(0, 3)) if (f?.url) sources.set(where(f), f);
      const key = [e.name.replace("InvalidationTracking", ""), d.reason, d.extraData, d.nodeName, d.changedClass ?? d.changedAttribute ?? d.changedId ?? d.changedPseudo, d.selectorPart, d.subtree ? "SUBTREE" : "", st.slice(0, 3).map(where).join(" < ")].join(" | ");
      pending.set(key, (pending.get(key) ?? 0) + 1);
    }
    if (e.name === "ParseHTML" && e.dur > 3000) console.log(`  ${rel(e)}ms ParseHTML ${(e.dur / 1000).toFixed(1)}`);
    if (e.name === "Layout" && e.dur > 3000) console.log(`  ${rel(e)}ms Layout ${(e.dur / 1000).toFixed(1)}ms ${forced(e) ? "FORCED" : "frame"} dirty ${e.args.beginData?.dirtyObjects}/${e.args.beginData?.totalObjects} ${(e.args.beginData?.stackTrace ?? []).slice(0, 2).map((f) => { sources.set(where(f), f); return where(f); }).join(" < ")}`);
    if (e.name === "UpdateLayoutTree") {
      if (e.dur > 3000 || e.args.elementCount > 400) {
        const st = e.args.beginData?.stackTrace ?? [];
        for (const f of st.slice(0, 3)) if (f?.url) sources.set(where(f), f);
        console.log(`  ${rel(e)}ms Style ${(e.dur / 1000).toFixed(1)}ms ${e.args.elementCount} elements ${forced(e) ? "FORCED" : "frame"} ${st.slice(0, 3).map(where).join(" < ")}`);
        for (const [key, n] of [...pending].sort((a, b) => b[1] - a[1]).slice(0, 14)) console.log(`      ${n}x ${key}`);
      }
      pending = new Map();
    }
  }
}

if (mode === "probe") {
  await load(4002, false);
  for (let i = 0; i < 2; i++) { console.log(JSON.stringify(await load(4002, true))); }
  for (const [name, f] of sources) { try { const t = (await (await fetch(f.url)).text()).split("\n")[f.lineNumber - 1] ?? ""; console.log(`SRC ${name}: ${t.slice(Math.max(0, f.columnNumber - 60), f.columnNumber + 160)}`); } catch { } }
}
const ports = mode === "probe" ? [["main", 4002]] : [["before", 4001], ["after", 4002]];
const rows = Object.fromEntries(ports.map(([n]) => [n, []]));
for (const [, port] of ports) await load(port, false);
for (let i = 0; i < LOADS; i++) for (const [n, port] of i % 2 ? ports.toReversed() : ports) rows[n].push(await load(port, false));
console.log(`${which} ${device}, ${LOADS} loads each, median [min-max]`);
for (const key of Object.keys(rows[ports[0][0]][0])) console.log(key.padEnd(22), ...ports.map(([n]) => { const v = rows[n].map((r) => r[key]); return `${n} ${med(v).toFixed(1)} [${Math.min(...v).toFixed(1)}-${Math.max(...v).toFixed(1)}]`.padEnd(36); }));
await browser.close();
