import type { ApplicantDossier } from "@slashwho/contracts";
import { expect, test, type Page } from "playwright/test";

/**
 * What a visitor is told when a tier search is refused or has to wait (#853),
 * at phone width, against answers served by the test: no provider is asked.
 */
const key = { region: "eu", realm: "silvermoon", name: "tierwaits" } as const;
const readPath = "/api/dossiers/eu/silvermoon/tierwaits";
const runId = "10000000-0000-4000-8000-000000000853";
const now = new Date("2026-12-23T12:00:00.000Z");
const first = "Amirdrassil, the Dream's Hope";
const second = "Aberrus, the Shadowed Crucible";

type State = ApplicantDossier["characters"][number]["evidenceState"];
type Search = ApplicantDossier["raids"][number]["tierSearch"];

function dossier(evidenceState: State, tierSearch?: Search): ApplicantDossier {
  const raid = { imageUrl: null, cuttingEdge: null, bosses: [] };
  return {
    root: key,
    publishedVersion: "g.test",
    research: { state: "complete", message: "Research is complete." },
    characters: [
      {
        key,
        displayName: "Tierwaits",
        className: null,
        source: "raiderio_declared",
        raiderIoUrl: "https://raider.io/characters/eu/silvermoon/tierwaits",
        evidenceState,
        researchState: evidenceState === "complete" ? "complete" : "gathering"
      }
    ],
    ...(evidenceState === "complete" ? {} : { evidenceRunIds: [runId] }),
    raids: [
      {
        ...raid,
        raidId: "first",
        raidName: first,
        ...(tierSearch ? { tierSearch } : {})
      },
      { ...raid, raidId: "second", raidName: second }
    ],
    cuttingEdges: [],
    limitations: []
  };
}

async function open(
  page: Page,
  server: {
    dossier: ApplicantDossier;
    run?: object;
    press?: { status: number; headers?: Record<string, string>; json: object };
  }
) {
  let presses = 0;
  await page.setViewportSize({ width: 375, height: 812 });
  await page.clock.install({ time: now });
  await page.route("**/api/dossiers**", async (route) => {
    const request = route.request();
    const { pathname } = new URL(request.url());
    if (request.method() === "POST") {
      presses++;
      await route.fulfill(server.press ?? { status: 500, json: {} });
    } else if (pathname === "/api/dossiers/evidence-runs") {
      await route.fulfill({ json: { runs: server.run ? [server.run] : [] } });
    } else if (pathname === readPath) {
      await route.fulfill({ json: server.dossier });
    } else await route.fulfill({ status: 404, json: {} });
  });
  await page.goto("/dossiers/eu/silvermoon/tierwaits");
  return { presses: () => presses };
}

const button = (page: Page, raidName: string) =>
  page.getByRole("button", { name: `Search guild logs for ${raidName}` });

/** The time as the page's own locale and zone show it. */
const shownTime = (page: Page, at: Date) =>
  page.evaluate(
    (value) =>
      new Date(value).toLocaleTimeString(undefined, { timeStyle: "short" }),
    at.toISOString()
  );

async function expectFits(page: Page) {
  expect(
    await page.evaluate(
      () =>
        document.documentElement.scrollWidth -
        document.documentElement.clientWidth
    )
  ).toBeLessThanOrEqual(0);
}

test("a search limit is explained and lifts without a reload", async ({
  page
}) => {
  const { presses } = await open(page, {
    dossier: dossier("complete"),
    press: {
      status: 429,
      headers: { "retry-after": "600" },
      json: { error: { code: "rate_limited", message: "Too many requests." } }
    }
  });

  await button(page, first).click();

  const time = await shownTime(page, new Date(now.getTime() + 10 * 60_000));
  const status = page
    .locator(".dossier-tier-search", { has: button(page, first) })
    .getByRole("status");
  // The page's clock runs on from `now`, so the minute may round up by one.
  const later = await shownTime(page, new Date(now.getTime() + 11 * 60_000));
  await expect(status).toHaveText(
    new RegExp(
      `^Search limit reached\\. You can search again at (${time}|${later})\\.$`
    )
  );
  for (const raid of [first, second]) {
    await expect(button(page, raid)).toBeDisabled();
    await expect(button(page, raid)).toHaveAccessibleDescription(
      /^Search limit reached/
    );
  }
  await expectFits(page);

  await page.clock.runFor(600_000);
  await expect(button(page, first)).toBeEnabled();
  await expect(button(page, second)).toBeEnabled();
  await expect(status).toHaveText("You can search again now.");
  expect(presses()).toBe(1);
});

test("a busy dossier holds its tiers until the collection ends", async ({
  page
}) => {
  const run = {
    id: runId,
    key,
    version: "running",
    collectionProgress: [],
    evidenceState: "scanning",
    state: "running"
  };
  const server = { dossier: dossier("scanning"), run };
  await open(page, server);

  await expect(button(page, first)).toBeDisabled();
  await expect(button(page, first)).toHaveAccessibleDescription(
    "This character's evidence is being collected. This tier can be searched once that finishes."
  );
  await expectFits(page);

  server.dossier = dossier("complete");
  server.run = { ...run, state: "settled", version: "complete" };
  await page.clock.runFor(15_000);
  await expect(button(page, first)).toBeEnabled();
});

test("a search put off for the hourly allowance says until when", async ({
  page
}) => {
  const run = {
    id: runId,
    key,
    version: "running",
    collectionProgress: [],
    evidenceState: "scanning",
    state: "running"
  };
  const server: Parameters<typeof open>[1] = {
    dossier: dossier("scanning", {
      state: "running",
      searchedAt: now.toISOString(),
      searchableAgainAt: new Date(now.getTime() + 86_400_000).toISOString(),
      characters: [
        {
          key,
          displayName: "Tierwaits",
          state: "running",
          runId,
          searchedAt: now.toISOString(),
          searchableAgainAt: new Date(now.getTime() + 86_400_000).toISOString()
        }
      ]
    }),
    run
  };
  await open(page, server);
  await expect(button(page, first)).toHaveText("Searching…");
  await expect(button(page, second)).toHaveAccessibleDescription(
    `${first} is being searched. This tier can be searched once that finishes.`
  );

  // The time is not known until the queue has rescheduled the search.
  server.run = {
    ...run,
    state: "queued",
    version: "deferred",
    waitingUntil: null
  };
  await page.clock.runFor(3_000);
  const status = page
    .locator(".dossier-tier-search", { has: button(page, first) })
    .getByRole("status");
  await expect(button(page, first)).toHaveText("Search waiting");
  await expect(status).toContainText("the time of the next try is not known");

  const until = new Date(now.getTime() + 30 * 60_000);
  server.run = { ...server.run, waitingUntil: until.toISOString() };
  await page.clock.runFor(12_000);
  await expect(status).toContainText(
    `Waiting for the hourly Warcraft Logs allowance: next try at ${await shownTime(page, until)}.`
  );
  await expect(button(page, second)).toBeDisabled();
  await expectFits(page);
});
