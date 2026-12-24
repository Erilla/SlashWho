import { webkit } from "playwright"; import { readFileSync } from "node:fs";
const demo = readFileSync("apps/web/src/app/demo/ryii-dossier.json", "utf8");
const ids = JSON.parse(demo).raids.map((r) => `dossier-raid-${r.raidId}`);
for (const type of [webkit]) { const b = await type.launch();
  for (const [name, port] of [["before", 4001], ["after", 4002]]) for (const size of [{ width: 390, height: 844 }, { width: 1366, height: 900 }]) {
    const open = async (url) => { const p = await (await b.newContext({ viewport: size })).newPage(); console.log("open", url);
      await p.route(/^(?!http:\/\/127\.0\.0\.1)/, (r) => r.abort());
      await p.route(/\/api\/dossiers\/eu\//, (r) => r.fulfill({ contentType: "application/json", body: demo }));
      await p.route(/\/api\/dossiers(\/evidence-runs.*)?$/, (r) => r.fulfill({ status: 503, contentType: "application/json", body: "{}" }));
      await p.goto(`http://127.0.0.1:${port}${url}`, { waitUntil: "domcontentloaded" }); console.log("loaded"); await p.waitForSelector("html[data-dossier-scrollbar]"); console.log("ready"); await new Promise((r) => setTimeout(r, 2500)); console.log("waited"); return p; };
    const active = (p) => p.evaluate(() => document.querySelector(".dossier-section-navigation [aria-current]")?.getAttribute("href"));
    const out = {};
    for (const [k, u] of [["demo", "/demo"], ["live", "/dossiers/eu/silvermoon/ryii"]]) for (const id of ["", ids[14]]) { const p = await open(id ? `${u}#${id}` : u); out[`${k}${id ? "#" + id : ""}`] = await active(p); await p.context().close(); }
    const p = await open("/demo");
    out.toggle = await p.evaluate(() => { const r = document.documentElement, v = []; const c = (s) => getComputedStyle(document.querySelector(s)).scrollbarColor; const hidden = [c("html"), c("body"), c(".dossier-character-list")];
      for (let i = 0; i < 20; i++) { const t = performance.now(); r.dataset.dossierScrolling = ""; r.getBoundingClientRect(); r.offsetHeight; delete r.dataset.dossierScrolling; r.offsetHeight; v.push(performance.now() - t); }
      r.dataset.dossierScrolling = ""; const shown = [c("html"), c("body"), c(".dossier-character-list")]; return { medianMs: v.sort((a, b) => a - b)[10], hidden, shown }; });
    console.log(`RESULT ${type.name()} ${b.version()} ${name} ${size.width}`, JSON.stringify(out)); await p.context().close();
  } await b.close(); }
