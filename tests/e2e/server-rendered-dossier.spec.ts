import { readFileSync } from "node:fs";
import { expect, test, type Page } from "playwright/test";

import { startCuttingRelay } from "./support/cutting-relay";
import { copyBeacons, reports } from "./support/load-reports";
import {
  seedCharacterEvidence,
  seedSnapshot,
  seedSyntheticEvidence,
  suppressCharacter
} from "./support/seed";

// Set by the global setup, before any test runs: the same build as the suite's
// own server, with SERVER_RENDERED_DOSSIER_ENABLED on.
const on = process.env.E2E_SERVER_RENDERED_URL!;
const serverLog = "e2e-logs/web-server-rendered.log";
/** What a browser sends when it opens a page. */
const opening = { "sec-fetch-dest": "document" };
const earlyScript = "__slashwhoEarlyDossierRead";
/** `pageStartedSlot`, which the page sets once its own code has started. */
const pageStarted = "__slashwhoPageStarted";
/** Only the raids' data holds this; the top is sent without any raid. */
const raidData = "Queen Ansurek";

/** React's call that puts the streamed top on show. */
const showTop = '$RC("';

const path = (name: string) => `/dossiers/eu/silvermoon/${name}`;
const raids = (page: Page) =>
  page.getByRole("heading", { name: "Nerub-ar Palace" });
const characters = (page: Page) =>
  page.getByRole("heading", { name: "Connected characters" });
const loadingRest = (page: Page) =>
  page.getByText("Loading the rest of the dossier…");

async function seedFinished(name: string) {
  const key = { region: "eu", realm: "silvermoon", name } as const;
  await seedSnapshot({
    key,
    displayName: name[0]!.toUpperCase() + name.slice(1),
    refreshedAt: new Date()
  });
  await seedCharacterEvidence(key);
  return key;
}

/** The dossier reads the server has recorded since the returned call began. */
function countReads() {
  const count = () =>
    readFileSync(serverLog, "utf8")
      .split("\n")
      .filter(
        (line) =>
          line.includes('"event":"http_request"') &&
          line.includes('"endpoint":"dossier"')
      ).length;
  const before = count();
  return () => count() - before;
}

/** The browser's own full dossier reads, and anything React complained of. */
function watch(page: Page, name: string) {
  const reads: string[] = [];
  const errors: string[] = [];
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === `/api${path(name)}`)
      reads.push(request.url());
  });
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => {
    if (/hydrat|Minified React error/i.test(message.text()))
      errors.push(message.text());
  });
  return { reads, errors };
}

test("the HTML holds the characters and Cutting Edge, then the raids' data", async ({
  request
}) => {
  await seedFinished("servertop");
  const reads = countReads();
  const response = await request.get(`${on}${path("servertop")}`, {
    headers: opening
  });
  const html = await response.text();

  expect(response.headers()["cache-control"]).toContain("no-store");
  const heading = html.indexOf('id="dossier-characters-heading"');
  const edge = html.indexOf('id="historic-cutting-edge-heading"');
  expect(heading).toBeGreaterThan(0);
  expect(edge).toBeGreaterThan(heading);
  const reveal = html.indexOf(showTop);
  expect(reveal).toBeGreaterThan(edge);
  expect(html.indexOf(raidData)).toBeGreaterThan(reveal);
  expect(html).not.toContain(earlyScript);
  await expect.poll(reads).toBe(1);
});

test("a large dossier's data never goes ahead of its top", async ({
  request
}) => {
  const key = await (async () => {
    const key = {
      region: "eu",
      realm: "silvermoon",
      name: "serverlarge"
    } as const;
    await seedSnapshot({
      key,
      displayName: "Serverlarge",
      refreshedAt: new Date()
    });
    await seedSyntheticEvidence(key, {
      kills: 1_500,
      wipes: 500,
      tierBests: 40,
      cuttingEdges: 12
    });
    return key;
  })();
  for (let load = 0; load < 10; load += 1) {
    const html = await (
      await request.get(`${on}${path(key.name)}`, { headers: opening })
    ).text();
    const reveal = html.indexOf(showTop);
    expect(reveal).toBeGreaterThan(0);
    // Raids are listed only in the data, never in the top's empty list.
    expect(html.indexOf("firstKills")).toBeGreaterThan(reveal);
  }
});

test("other visits get today's page, and only a browser's visit is read for", async ({
  request
}) => {
  await seedFinished("servernot");
  const reads = countReads();
  for (const headers of [
    {},
    { "sec-fetch-dest": "empty" },
    { ...opening, "sec-purpose": "prefetch;prerender" },
    { ...opening, cookie: "slashwho-browser-keys=1" },
    { ...opening, cookie: "__Host-slashwho-operator=a-session" }
  ]) {
    const html = await (
      await request.get(`${on}${path("servernot")}`, { headers })
    ).text();
    expect(html).toContain(earlyScript);
    expect(html).not.toContain("dossier-characters-heading");
  }
  // A read after them, so that a late record of theirs would be counted too.
  await request.get(`${on}${path("servernot")}`, { headers: opening });
  await expect.poll(reads).toBe(1);
});

test("the suite's own server, with the switch off, sends today's page", async ({
  baseURL,
  request
}) => {
  await seedFinished("serveroff");
  const html = await (
    await request.get(`${baseURL}${path("serveroff")}`, { headers: opening })
  ).text();
  expect(html).toContain(earlyScript);
  expect(html).not.toContain("dossier-characters-heading");
});

test("a visit makes one read, on the server, and reports itself", async ({
  page
}) => {
  await seedFinished("serverone");
  const { reads, errors } = watch(page, "serverone");
  await copyBeacons(page);
  const counted = countReads();
  const vitals = page.waitForResponse(async (response) =>
    response.url().endsWith(".js")
      ? (await response.text()).includes("largest-contentful-paint")
      : false
  );
  await page.goto(`${on}${path("serverone")}`);
  await expect(raids(page)).toBeVisible();
  await expect(loadingRest(page)).toHaveCount(0);
  await vitals;
  expect(errors).toEqual([]);
  expect(reads).toEqual([]);
  expect(counted()).toBe(1);

  await page.goto(`${on}/changelog`);
  const [report, ...more] = await reports(page);
  expect(more).toEqual([]);
  expect(report).toMatchObject({
    viewStart: "load",
    serverRead: true,
    fullReads: 1,
    sizeBucket: "small",
    characterBucket: "1"
  });
  for (const name of [
    "dossierShownMs",
    "charactersShownMs",
    "firstParseMs",
    "firstValidateMs"
  ])
    expect(report![name], name).toEqual(expect.any(Number));
});

test("the time a dossier was shown is the top's, not the JavaScript's", async ({
  page
}) => {
  await seedFinished("servershown");
  // The page's code arrives long after its HTML.
  await page.route("**/_next/static/**/*.js", async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    await route.continue();
  });
  await page.goto(`${on}${path("servershown")}`, { waitUntil: "commit" });
  await expect(characters(page)).toBeVisible();
  await expect(loadingRest(page)).toBeVisible();
  await expect(raids(page)).toBeVisible();
  const shown = await page.evaluate(() => ({
    top: (window as unknown as { __slashwhoTopShown: number })
      .__slashwhoTopShown,
    now: performance.now()
  }));
  expect(shown.top).toBeGreaterThan(0);
  expect(shown.now - shown.top).toBeGreaterThan(1_000);
});

test("a browser with another clock keeps the server's HTML", async ({
  page
}) => {
  await seedFinished("serverclock");
  const { errors } = watch(page, "serverclock");
  // Two hours on, so every age the page words is different.
  await page.addInitScript(() => {
    const now = Date.now.bind(Date);
    const ahead = 7_200_000;
    window.Date = class extends Date {
      constructor(...values: []) {
        super(...((values.length ? values : [now() + ahead]) as []));
      }
      static override now() {
        return now() + ahead;
      }
    } as DateConstructor;
  });
  await page.goto(`${on}${path("serverclock")}`);
  await expect(raids(page)).toBeVisible();
  await expect(page.locator(".dossier-refresh-age")).toHaveText("2 hours ago");
  expect(errors).toEqual([]);
});

/** The page's own code has taken over, and watches for the cut itself. */
const started = (page: Page) =>
  page.waitForFunction((slot) => slot in window, pageStarted);

for (const [when, name, cutBefore, arrived, noticedMs] of [
  [
    "after the top has arrived",
    "servercutafter",
    raidData,
    (page: Page) => expect(characters(page)).toBeVisible(),
    10_000
  ],
  [
    "before the top has arrived",
    "servercutbefore",
    'id="dossier-characters-heading"',
    started,
    25_000
  ]
] as const) {
  test(`a page cut off ${when} reads the dossier itself`, async ({ page }) => {
    await seedFinished(name);
    const relay = await startCuttingRelay(on, cutBefore);
    try {
      const { reads } = watch(page, name);
      // A page cut off never finishes loading, so nothing may wait for that.
      await page.goto(`${relay.origin}${path(name)}`, { waitUntil: "commit" });
      await arrived(page);
      relay.cut();
      await expect(raids(page)).toBeVisible({ timeout: noticedMs });
      await expect(loadingRest(page)).toHaveCount(0);
      expect(reads).toHaveLength(1);
    } finally {
      await relay.close();
    }
  });
}

test("a page cut off with no way to read again says so", async ({ page }) => {
  await seedFinished("servercutlost");
  const relay = await startCuttingRelay(on, raidData);
  try {
    await page.route("**/api/dossiers/**", (route) => route.abort());
    await page.goto(`${relay.origin}${path("servercutlost")}`, {
      waitUntil: "commit"
    });
    await expect(characters(page)).toBeVisible();
    relay.cut();
    await expect(
      page.getByText(
        "The dossier could not be loaded. Please check your connection."
      )
    ).toBeVisible({ timeout: 10_000 });
    await expect(characters(page)).toBeVisible();
    await expect(loadingRest(page)).toHaveCount(0);
  } finally {
    await relay.close();
  }
});

test("a page cut off before its code can start is loaded again", async ({
  page
}) => {
  await seedFinished("servercutearly");
  // Next's first script, right behind the loading view.
  const relay = await startCuttingRelay(on, 'id="_R_"');
  try {
    await page.goto(`${relay.origin}${path("servercutearly")}`, {
      waitUntil: "commit"
    });
    await expect(page.getByText("Loading applicant dossier…")).toBeVisible();
    relay.cut();
    relay.mend();
    await expect(raids(page)).toBeVisible({ timeout: 25_000 });
    await expect(loadingRest(page)).toHaveCount(0);
  } finally {
    await relay.close();
  }
});

test("a character with no dossier starts research from the server's answer", async ({
  page
}) => {
  const { reads, errors } = watch(page, "serverunknown");
  const started = page.waitForRequest(
    (request) =>
      request.method() === "POST" &&
      new URL(request.url()).pathname === "/api/dossiers"
  );
  await page.route("**/api/dossiers", (route) =>
    route.fulfill({
      status: 429,
      json: { error: { code: "rate_limited", message: "Invented refusal." } }
    })
  );
  await page.goto(`${on}${path("serverunknown")}`);
  await started;
  await expect(page.getByRole("alert").first()).toBeVisible();
  expect(reads).toEqual([]);
  expect(errors).toEqual([]);
});

test("a removed connected character is nowhere in the HTML", async ({
  request
}) => {
  const root = {
    region: "eu",
    realm: "silvermoon",
    name: "serverkept"
  } as const;
  const removed = { ...root, name: "serverremoved" };
  await seedSnapshot({
    key: root,
    displayName: "Serverkept",
    refreshedAt: new Date(),
    characters: [
      { key: root, displayName: "Serverkept", className: "Mage", level: 80 },
      {
        key: removed,
        displayName: "Serverremoved",
        className: "Mage",
        level: 80
      }
    ]
  });
  await seedCharacterEvidence(root);
  await seedCharacterEvidence(removed);
  const html = async () =>
    (await request.get(`${on}${path(root.name)}`, { headers: opening })).text();

  expect(await html()).toMatch(/serverremoved/i);
  await suppressCharacter(removed, "e2e");
  const after = await html();
  expect(after).toContain('id="dossier-characters-heading"');
  expect(after).not.toMatch(/serverremoved/i);
});

test("a link to a raid lands on it once the raids have arrived", async ({
  page
}) => {
  await page.setViewportSize({ width: 412, height: 500 });
  await seedFinished("serverhash");
  await page.goto(`${on}${path("serverhash")}`);
  await expect(raids(page)).toBeVisible();
  const id = await page
    .locator("[id^='dossier-raid-']")
    .first()
    .getAttribute("id");
  await page.goto("about:blank");
  await page.goto(`${on}${path("serverhash")}#${id}`);
  await expect(page.locator(`[id='${id}']`)).toBeInViewport();
  await expect
    .poll(() => page.evaluate(() => window.scrollY))
    .toBeGreaterThan(0);
});

test("saved keys send the next visit to today's page, and say nothing else", async ({
  context,
  page
}) => {
  await seedFinished("serverkeys");
  const secret = "invented-saved-key";
  await page.goto(`${on}/changelog`);
  await page.evaluate((value) => {
    localStorage.setItem(
      "slashwho:api-credentials",
      JSON.stringify({ raiderIoAccessKey: value })
    );
    localStorage.setItem(
      "slashwho:dossier-hidden-characters:eu/silvermoon/serverkeys",
      JSON.stringify(["eu/silvermoon/serverkeys"])
    );
  }, secret);
  // The first visit finds the keys, which no cookie had told the server of.
  await page.goto(`${on}${path("serverkeys")}`);
  await expect(characters(page)).toBeVisible();
  const saved = async () =>
    (await context.cookies()).map(({ name, value }) => [name, value]);
  await expect.poll(saved).toEqual([["slashwho-browser-keys", "1"]]);

  const next = await page.goto(`${on}${path("serverkeys")}`);
  const html = await next!.text();
  expect(html).toContain(earlyScript);
  expect(html).not.toContain(secret);
  expect(html).not.toContain("dossier-characters-heading");
  expect(readFileSync(serverLog, "utf8")).not.toContain(secret);

  await expect(characters(page)).toBeVisible();
  await page.evaluate(() =>
    localStorage.removeItem("slashwho:api-credentials")
  );
  await page.goto(`${on}${path("serverkeys")}`);
  await expect.poll(saved).toEqual([]);
});
