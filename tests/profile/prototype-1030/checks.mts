/**
 * PROTOTYPE (#1030): which path each kind of visit takes, and how many
 * dossier reads the server records for it. Needs stack.mts.
 */
import { readFileSync } from "node:fs";
import { chromium, devices, type Page } from "playwright";

import { dossiers, opening, servers, visitor } from "./servers";

const checked = process.env.MODE ?? "hold";
const { port } = servers.find((server) => server.mode === checked)!;
const site = `http://127.0.0.1:${port}`;
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** Full dossier reads the web process has recorded, with their statuses. */
const recorded = () =>
  readFileSync(`e2e-logs/prototype-${checked}.log`, "utf8")
    .split("\n")
    .filter((line) => line.includes('"endpoint":"dossier"'))
    .map((line) => (JSON.parse(line) as { status: number }).status);

async function check(label: string, visit: () => Promise<string>) {
  const before = recorded().length;
  const result = await visit();
  await pause(300);
  console.log(
    `${label}: ${result}; reads recorded: ${JSON.stringify(recorded().slice(before))}`
  );
}
const html = async (headers: Record<string, string>) => {
  const body = await (
    await fetch(`${site}${dossiers.small}`, { headers })
  ).text();
  return body.includes('id="dossier-characters-heading"')
    ? "dossier in the HTML"
    : "today's shell";
};

await check("browser opening the page", () => html(opening));
await check("crawler or link preview (no Sec-Fetch-Dest)", () => html(visitor));
await check("keys saved in the browser", () =>
  html({ ...opening, cookie: "slashwho-browser-keys=1" })
);
await check("signed in", () =>
  html({ ...opening, cookie: "__Host-slashwho-account=v1.x.y" })
);
await check("client navigation", () =>
  html({ ...visitor, "sec-fetch-dest": "empty", rsc: "1" })
);

const browser = await chromium.launch({
  ...(process.env.CHROMIUM ? { executablePath: process.env.CHROMIUM } : {}),
  args: [
    "--no-proxy-server",
    "--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1"
  ]
});
async function visit(
  path: string,
  act: (page: Page, requests: string[]) => Promise<string>,
  slow = false
) {
  const context = await browser.newContext({
    ...devices["Pixel 7"],
    extraHTTPHeaders: visitor
  });
  const page = await context.newPage();
  const requests: string[] = [];
  page.on("request", (request) => {
    const { pathname } = new URL(request.url());
    if (/^\/api\/dossiers(?!\/recent)/.test(pathname))
      requests.push(`${request.method()} ${pathname}`);
  });
  if (slow) {
    const cdp = await context.newCDPSession(page);
    await cdp.send("Emulation.setCPUThrottlingRate", { rate: 4 });
    await cdp.send("Network.enable");
    await cdp.send("Network.emulateNetworkConditions", {
      offline: false,
      latency: 150,
      downloadThroughput: 200_000,
      uploadThroughput: 93_750
    });
  }
  await page.goto(`${site}${path}`, { waitUntil: "commit" });
  const result = await act(page, requests);
  await context.close();
  return result;
}
await check("character never researched", () =>
  visit("/dossiers/eu/silvermoon/protounknown", async (page, requests) => {
    await pause(1500);
    return `browser sent ${JSON.stringify(requests.slice(0, 3))}, shows ${JSON.stringify(await page.locator(".dossier-status, .view-error").first().textContent())}`;
  })
);
const toggle = '.dossier-page button[aria-pressed="true"]';
await check("hidden characters from an earlier visit", () =>
  visit(
    dossiers.small,
    async (page) => {
      await page.waitForFunction(() =>
        Object.keys(document.querySelector("button[aria-pressed]") ?? {}).some(
          (key) => key.startsWith("__reactProps")
        )
      );
      await page.locator(toggle).first().click();
      await page.waitForSelector('button[aria-pressed="false"]');
      await page.reload({ waitUntil: "commit" });
      const first = await page.waitForSelector("button[aria-pressed]", {
        state: "visible"
      });
      const early = await first.getAttribute("aria-pressed");
      await page.waitForSelector('button[aria-pressed="false"]');
      return `server HTML says pressed=${early}, the browser corrects it to false`;
    },
    true
  )
);
await check("tap before the JavaScript has arrived", () =>
  visit(
    dossiers.large,
    async (page) => {
      await page.waitForSelector(toggle, { state: "visible" });
      const box = (await page.locator(toggle).first().boundingBox())!;
      const at = await page.evaluate(() => performance.now());
      await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
      await pause(4000);
      const lost =
        (await page.locator('button[aria-pressed="false"]').count()) === 0;
      return `tapped at about ${Math.round(at)} ms, ${lost ? "lost" : "answered later"}`;
    },
    true
  )
);
await browser.close();
