import { expect, test, type Page } from "playwright/test";

import { seedCharacterEvidence, seedSnapshot } from "./support/seed";

const reportPath = "/api/dossier-loads";

/**
 * Keeps a copy of each beacon the page sends, where the next page can read it:
 * Playwright sees neither a beacon's body nor one sent as the page is left.
 */
async function copyBeacons(page: Page) {
  await page.addInitScript((path) => {
    const texts = new WeakMap<Blob, string>();
    const NativeBlob = window.Blob;
    window.Blob = class extends NativeBlob {
      constructor(parts?: BlobPart[], options?: BlobPropertyBag) {
        super(parts, options);
        if (typeof parts?.[0] === "string") texts.set(this, parts[0]);
      }
    };
    const send = navigator.sendBeacon.bind(navigator);
    navigator.sendBeacon = (url, body) => {
      const queued = send(url, body);
      if (url === path && queued)
        localStorage.setItem(
          "reports",
          JSON.stringify([
            ...(JSON.parse(localStorage.getItem("reports") ?? "[]") as []),
            JSON.parse(texts.get(body as Blob)!)
          ])
        );
      return queued;
    };
  }, reportPath);
}

function reports(page: Page): Promise<Record<string, unknown>[]> {
  return page.evaluate(
    () =>
      JSON.parse(localStorage.getItem("reports") ?? "[]") as Record<
        string,
        unknown
      >[]
  );
}

test("a dossier page view reports how it loaded, once, as it is left (#795)", async ({
  page
}) => {
  const key = {
    region: "eu",
    realm: "silvermoon",
    name: "loadreport"
  } as const;
  await seedSnapshot({
    key,
    displayName: "Loadreport",
    refreshedAt: new Date()
  });
  await seedCharacterEvidence(key);
  await copyBeacons(page);
  // The library arrives after the page and is not waited for by anything.
  const vitals = page.waitForResponse(async (response) =>
    response.url().endsWith(".js")
      ? (await response.text()).includes("largest-contentful-paint")
      : false
  );

  await page.goto(`/dossiers/${key.region}/${key.realm}/${key.name}`);
  const panel = page.getByRole("heading", { name: "Connected characters" });
  await expect(panel).toBeVisible();
  await vitals;
  // Time for the browser to hand the library what it has already measured.
  await page.waitForTimeout(1_000);
  expect(await reports(page)).toEqual([]);

  await page.goto("/changelog");
  const sent = await reports(page);
  expect(sent).toHaveLength(1);
  const report = sent[0]!;
  expect(report).toMatchObject({
    viewStart: "load",
    followedResearch: false,
    earlyRead: true,
    sizeBucket: "small",
    characterBucket: "1",
    unreachable: 0,
    pollUnavailable: 0
  });
  for (const name of [
    "ttfbMs",
    "lcpMs",
    "cls",
    "dossierShownMs",
    "charactersShownMs",
    "firstParseMs",
    "firstValidateMs",
    "parseValidateMs"
  ])
    expect(report[name], name).toEqual(expect.any(Number));
  expect(report.fullReads).toBeGreaterThanOrEqual(1);
  expect(JSON.stringify(report)).not.toMatch(/loadreport|silvermoon|http/);

  // Coming back loads or restores the page. Either way the view that has
  // reported stays silent, and a new load reports once more at most.
  await page.goBack();
  await expect(panel).toBeVisible();
  const restored = await page.evaluate(
    () =>
      (
        performance.getEntriesByType(
          "navigation"
        )[0] as PerformanceNavigationTiming
      ).type === "navigate"
  );
  await page.goto("/changelog");
  expect(await reports(page)).toHaveLength(restored ? 1 : 2);
});

test("a dossier reached inside the site reports without the first page's figures", async ({
  page
}) => {
  const key = {
    region: "eu",
    realm: "silvermoon",
    name: "loadreportlink"
  } as const;
  await seedSnapshot({
    key,
    displayName: "Loadreportlink",
    refreshedAt: new Date()
  });
  await seedCharacterEvidence(key);
  await copyBeacons(page);

  await page.goto("/");
  await page
    .getByRole("textbox")
    .first()
    .fill(
      `https://raider.io/characters/${key.region}/${key.realm}/${key.name}`
    );
  await page.keyboard.press("Enter");
  await page.waitForURL(`**/dossiers/${key.region}/${key.realm}/${key.name}*`);
  await expect(
    page.getByRole("heading", { name: "Connected characters" })
  ).toBeVisible();
  const accepted = page.waitForResponse(
    (response) => new URL(response.url()).pathname === reportPath
  );
  // Left by a link, which unmounts the page and fires no `pagehide`.
  await page.getByRole("link", { name: "SlashWho home" }).click();

  expect((await accepted).status()).toBe(204);
  const [report, ...rest] = await reports(page);
  expect(rest).toEqual([]);
  expect(report).toMatchObject({ viewStart: "navigation" });
  for (const name of ["ttfbMs", "lcpMs", "inpMs", "cls"])
    expect(report).not.toHaveProperty(name);
  expect(report!.dossierShownMs).toEqual(expect.any(Number));
  await page.goto("/changelog");
  expect(await reports(page)).toHaveLength(1);
});
