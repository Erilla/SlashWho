import { expect, test } from "playwright/test";

import {
  countDiscoveryRuns,
  readCompletionsSeen,
  seedCharacterEvidence,
  seedSnapshot
} from "./support/seed";

const applicantUrls = [
  "https://raider.io/characters/eu/silvermoon/Ryii",
  "https://www.warcraftlogs.com/character/eu/silvermoon/Ryii"
] as const;

test("reports an absent character before creating discovery work", async ({
  page
}) => {
  // Break caught: absence could first become a queued run, expose a polling
  // URL, post a start webhook, and only then degrade into temporary failure.
  const fixtureBaseUrl = process.env.E2E_RAIDER_IO_BASE_URL;
  if (!fixtureBaseUrl) throw new Error("e2e_fixture_base_url_unavailable");
  await fetch(new URL("/__control/reset-stats", fixtureBaseUrl));
  const polledJobs: string[] = [];
  page.on("request", (request) => {
    if (request.url().includes("/api/dossiers/jobs/")) {
      polledJobs.push(request.url());
    }
  });

  await page.goto("/dossiers/eu/silvermoon/absent");

  await expect(page).toHaveURL("/dossiers/eu/silvermoon/absent");
  const notFoundAlert = page
    .getByRole("alert")
    .filter({ hasText: "The character was not found." });
  await expect(notFoundAlert).toHaveText("The character was not found.");
  expect(
    await countDiscoveryRuns({
      region: "eu",
      realm: "silvermoon",
      name: "absent"
    })
  ).toBe(0);
  expect(polledJobs).toEqual([]);

  await page.reload();
  await expect(notFoundAlert).toHaveText("The character was not found.");
  const stats = (await fetch(new URL("/__control/stats", fixtureBaseUrl)).then(
    (response) => response.json()
  )) as {
    discoveryWebhooks: number;
    characterRequests: Record<string, number>;
  };
  expect(stats.discoveryWebhooks).toBe(0);
  expect(stats.characterRequests["/api/characters/eu/silvermoon/absent"]).toBe(
    1
  );
  expect(
    await countDiscoveryRuns({
      region: "eu",
      realm: "silvermoon",
      name: "absent"
    })
  ).toBe(0);
  expect(polledJobs).toEqual([]);
});

test("researches an applicant pasted as a Warcraft Logs character-ID URL", async ({
  page
}) => {
  // Break caught: an ID URL names no realm or region, so without resolving it
  // in place the search either refuses it or submits a guess.
  await seedSnapshot({
    key: { region: "eu", realm: "silvermoon", name: "ryun" },
    displayName: "Ryun",
    refreshedAt: new Date("2026-09-11T00:00:00.000Z")
  });
  let answerLookup!: () => void;
  const lookupHeld = new Promise<void>((resolve) => {
    answerLookup = resolve;
  });
  await page.route("**/api/warcraft-logs/characters/*", async (route) => {
    await lookupHeld;
    await route.continue();
  });
  await page.goto("/");

  const character = page.getByLabel("Character/URL");
  await character.focus();
  await page.keyboard.insertText(
    "https://www.warcraftlogs.com/character/id/40989140"
  );
  await expect(
    page.getByRole("status", { name: "Looking up Warcraft Logs character" })
  ).toBeVisible();
  await expect(page.getByLabel("Realm")).toHaveCount(0);

  answerLookup();
  await expect(page.getByLabel("Realm")).toHaveValue("silvermoon");
  await expect(character).toHaveValue("Ryun");
  await expect(page.getByLabel("Region")).toHaveValue("eu");
  await expect(character).toBeFocused();
  await page.keyboard.press("Enter");

  await expect(page).toHaveURL(
    /\/dossiers\/eu\/silvermoon\/ryun(?:\?job=[\da-f-]+)?$/
  );
});

test("explains a Warcraft Logs character ID it cannot find", async ({
  page
}) => {
  await page.goto("/");

  await page
    .getByLabel("Character/URL")
    .fill("https://www.warcraftlogs.com/character/id/7");

  await expect(
    page
      .getByRole("alert")
      .filter({ hasText: "No Warcraft Logs character has that ID." })
  ).toBeVisible();
  await expect(page.getByLabel("Character/URL")).toHaveAccessibleDescription(
    "No Warcraft Logs character has that ID."
  );
});

for (const applicantUrl of applicantUrls) {
  test(`researches an applicant dossier from ${new URL(applicantUrl).hostname}`, async ({
    page
  }) => {
    // Break caught: either supported URL form could still enter the retired
    // character/history journey instead of rendering dossier evidence.
    await seedSnapshot({
      key: { region: "eu", realm: "silvermoon", name: "ryii" },
      displayName: "Ryii",
      refreshedAt: new Date("2026-09-11T00:00:00.000Z")
    });
    await seedCharacterEvidence(
      {
        region: "eu",
        realm: "silvermoon",
        name: "ryii"
      },
      { historicWorldRank: 147 }
    );
    await page.goto("/");
    await page.getByLabel("Character/URL").fill(applicantUrl);
    await page.getByRole("button", { name: "Research applicant" }).click();

    await expect(page).toHaveURL(
      /\/dossiers\/eu\/silvermoon\/ryii(?:\?job=[\da-f-]+)?$/
    );
    await expect(page.getByLabel("Character/URL")).toHaveCount(1);
    await expect(
      page.getByRole("button", { name: "Research applicant" })
    ).toHaveCount(1);
    await expect(page.locator("main").getByLabel("Character/URL")).toHaveCount(
      0
    );
    await expect(page.getByLabel("Character/URL")).toHaveValue("");
    await expect(page.getByLabel("Realm")).not.toBeVisible();
    await expect(
      page.getByRole("heading", { name: "Historic Cutting Edge" })
    ).toBeVisible();
    const raiderIoLink = page.locator("header").getByRole("link", {
      name: "View Ryii on Raider.IO (opens in a new tab)"
    });
    await expect(raiderIoLink).toHaveAttribute(
      "href",
      /raider\.io\/characters\/eu\/silvermoon\/ryii$/
    );
    await expect(raiderIoLink).toHaveAttribute("target", "_blank");
    const connectedCharacters = page.getByRole("list", {
      name: "Connected characters"
    });
    await expect(
      connectedCharacters.getByText("Ryii", { exact: true })
    ).toBeVisible();
    await expect(
      connectedCharacters.getByText("Frostalt", { exact: true })
    ).toBeVisible({ timeout: 30_000 });
    await expect(
      connectedCharacters.getByText("Nightalt", { exact: true })
    ).toBeVisible();
    await expect(page.getByText("Queen Ansurek")).toBeVisible();
    const evidence = page.getByRole("group", {
      name: "Queen Ansurek evidence"
    });
    await expect(evidence.getByText("World #147")).toBeVisible();
    await evidence.getByText("View kill evidence").click();
    await expect
      .poll(() =>
        evidence
          .locator(".dossier-evidence time")
          .evaluateAll((times) =>
            times.map((time) => time.getAttribute("datetime"))
          )
      )
      .toEqual(["2025-01-13T21:31:40.000Z"]);
    const reportMenu = evidence.getByRole("button", {
      name: "Choose from 2 kill reports"
    });
    await expect(reportMenu).toHaveAccessibleDescription("2 reports found");
    await reportMenu.click();
    const reportLinks = page
      .getByRole("list", { name: "Kill reports" })
      .getByRole("link");
    await expect(reportLinks).toHaveCount(2);
    expect(
      await reportLinks.evaluateAll((links) =>
        links.map((link) => link.getAttribute("href"))
      )
    ).toEqual(
      expect.arrayContaining([
        "https://www.warcraftlogs.com/reports/e2eReport#fight=9",
        "https://www.warcraftlogs.com/reports/e2eReport#fight=10"
      ])
    );
  });
}

test("shows submitted-character evidence while privacy-safe discovery is held", async ({
  page
}) => {
  await seedCharacterEvidence({
    region: "eu",
    realm: "silvermoon",
    name: "queued"
  });
  await fetch(`${process.env.E2E_RAIDER_IO_BASE_URL}/__control/hold`);
  await page.goto("/");
  await page
    .getByLabel("Character/URL")
    .fill("https://raider.io/characters/eu/silvermoon/queued");
  await page.getByRole("button", { name: "Research applicant" }).click();

  await expect(page).toHaveURL(/\/dossiers\/eu\/silvermoon\/queued\?job=/);
  const initialDisclosure = page.getByText(
    "Linked-character research is pending; stored evidence is shown only for the submitted character.",
    { exact: true }
  );
  await expect(initialDisclosure).toBeVisible();
  const queued = { region: "eu", realm: "silvermoon", name: "queued" } as const;
  expect(await readCompletionsSeen(queued)).toEqual([
    { started_from: "search", seen: false }
  ]);

  const evidence = page.getByRole("group", { name: "Queen Ansurek evidence" });
  await expect(evidence).toBeVisible();

  // Break caught (#1058): the read that ends the research put a new dossier on
  // show and took an open report menu away until its evidence was read again.
  await evidence.getByText("View kill evidence").click();
  const reportMenu = evidence.getByRole("button", {
    name: "Choose from 2 kill reports"
  });
  await reportMenu.click();
  const reportLinks = page
    .getByRole("list", { name: "Kill reports" })
    .getByRole("link");
  await expect(reportLinks).toHaveCount(2);
  const openedMenu = await reportMenu.elementHandle();
  let answerEvidence = () => {};
  const evidenceHeld = new Promise<void>((resolve) => {
    answerEvidence = resolve;
  });
  const bossEvidence = /\/api\/dossiers\/.+\/bosses\//;
  await page.route(bossEvidence, async (route) => {
    await evidenceHeld;
    // A later read may have overtaken this one and cancelled it.
    await route.continue().catch(() => undefined);
  });
  const evidenceReadAgain = page.waitForRequest(bossEvidence);
  await fetch(`${process.env.E2E_RAIDER_IO_BASE_URL}/__control/release`);
  await evidenceReadAgain;

  await expect(
    page.getByText(
      "Raider.IO shows no public account claim for Queued, so additional linked characters may exist.",
      { exact: true }
    )
  ).toBeVisible({ timeout: 15_000 });
  await expect(initialDisclosure).not.toBeVisible();
  // The browser's own poll is what marks it, so only a real one proves it (#886).
  await expect
    .poll(async () => (await readCompletionsSeen(queued))[0])
    .toEqual({ started_from: "search", seen: true });
  expect(await reportLinks.count()).toBe(2);
  const evidenceAnswered = page.waitForResponse(bossEvidence);
  answerEvidence();
  await evidenceAnswered;
  await expect(reportMenu).toHaveAccessibleDescription("2 reports found");
  expect(
    await openedMenu?.evaluate((element) => element === document.activeElement)
  ).toBe(true);
  expect(
    await reportLinks.evaluateAll((links) =>
      links.map((link) => link.getAttribute("href"))
    )
  ).toEqual(
    expect.arrayContaining([
      "https://www.warcraftlogs.com/reports/e2eReport#fight=9",
      "https://www.warcraftlogs.com/reports/e2eReport#fight=10"
    ])
  );
});

test("lists a searched character once on the landing page until its research completes", async ({
  page
}) => {
  // Break caught: the landing page repeated a character searched twice, or
  // kept its spinner after research finished because it never read again.
  await seedCharacterEvidence({
    region: "eu",
    realm: "silvermoon",
    name: "recent"
  });
  await fetch(`${process.env.E2E_RAIDER_IO_BASE_URL}/__control/hold`);
  try {
    for (let search = 0; search < 2; search += 1) {
      await page.goto("/");
      await page
        .getByLabel("Character/URL")
        .fill("https://raider.io/characters/eu/silvermoon/recent");
      await page.getByRole("button", { name: "Research applicant" }).click();
      await expect(page).toHaveURL(/\/dossiers\/eu\/silvermoon\/recent\?job=/);
    }

    await page.goto("/");
    await expect(page.getByText(/Research a World of Warcraft/)).toHaveCount(0);
    const table = page.getByRole("region", { name: "Recent searches" });
    const row = table.getByRole("row").filter({ hasText: "Recent-Silvermoon" });
    await expect(row).toHaveCount(1);
    await expect(table.getByRole("row").nth(1)).toContainText(
      "Recent-Silvermoon"
    );
    await expect(
      row.getByRole("link", { name: "Recent-Silvermoon" })
    ).toHaveAttribute("href", "/dossiers/eu/silvermoon/recent");
    await expect(row).toContainText("In progress");
  } finally {
    await fetch(`${process.env.E2E_RAIDER_IO_BASE_URL}/__control/release`);
  }

  await expect(
    page
      .getByRole("region", { name: "Recent searches" })
      .getByRole("row")
      .filter({ hasText: "Recent-Silvermoon" })
  ).toContainText("Completed", { timeout: 30_000 });
});

test("discloses that a partial snapshot may omit linked characters", async ({
  page
}) => {
  await seedSnapshot({
    key: { region: "eu", realm: "silvermoon", name: "partial" },
    displayName: "Partial",
    refreshedAt: new Date("2026-09-11T00:00:00.000Z"),
    state: "partial",
    limitationCode: "fingerprint_sweep_capped"
  });

  await page.goto("/dossiers/eu/silvermoon/partial");

  await expect(
    page.getByText(
      "Additional linked characters may exist; this dossier is not exhaustive.",
      { exact: true }
    )
  ).toBeVisible();
});

test("shows a grey no-log row when an entire supported tier has no evidence", async ({
  page
}) => {
  const key = { region: "eu", realm: "silvermoon", name: "no-logs" } as const;
  await seedSnapshot({
    key,
    displayName: "No Logs",
    refreshedAt: new Date("2026-09-11T00:00:00.000Z")
  });
  await seedCharacterEvidence(key, { withSampleKills: false });

  await page.goto("/dossiers/eu/silvermoon/no-logs");

  const tier = page.getByRole("group", {
    name: "The Venomous Abyss evidence"
  });
  await expect(tier).toHaveClass(/dossier-raid-no-logs/);
  await expect(tier.getByText("No logs found", { exact: true })).toBeVisible();
  await expect(
    tier.getByText(
      "No qualifying public logs found; this does not prove no attempt.",
      { exact: true }
    )
  ).toBeVisible();
  await expect(tier.getByRole("article")).toHaveCount(0);
});

test("starts a direct visit's dossier read while the page is still parsing", async ({
  page
}) => {
  // Break caught: the first read waited for the client to hydrate (#667).
  const key = { region: "eu", realm: "silvermoon", name: "earlyread" } as const;
  await seedSnapshot({
    key,
    displayName: "Earlyread",
    refreshedAt: new Date("2026-09-11T00:00:00.000Z")
  });
  await seedCharacterEvidence(key);
  const readPath = "/api/dossiers/eu/silvermoon/earlyread";
  const reads: string[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (request.method() === "GET" && url.pathname === readPath)
      reads.push(url.search);
  });
  const firstRead = page.waitForResponse(
    (response) => new URL(response.url()).pathname === readPath
  );

  await page.goto(`/dossiers/eu/silvermoon/earlyread`);

  await expect(
    page.getByRole("heading", { name: "Connected characters" })
  ).toBeVisible();
  expect((await firstRead).headers()["cache-control"]).toBe("no-store");
  expect(reads).toEqual([""]);
  const timing = await page.evaluate((path) => {
    const navigation = performance.getEntriesByType(
      "navigation"
    )[0] as PerformanceNavigationTiming;
    const read = performance
      .getEntriesByType("resource")
      .find((entry) => new URL(entry.name).pathname === path);
    return {
      readStart: read?.startTime ?? null,
      domInteractive: navigation.domInteractive
    };
  }, readPath);
  expect(timing.readStart).not.toBeNull();
  expect(timing.readStart!).toBeLessThan(timing.domInteractive);
});

test("reads Cutting Edge achievements from the fake Blizzard, never the live one", async ({
  page
}) => {
  // Break caught (#654): the web ignored BLIZZARD_BASE_URL, so every dossier
  // read here sent the inert e2e credentials to live Blizzard instead.
  const blizzardBaseUrl = process.env.E2E_BLIZZARD_BASE_URL;
  if (!blizzardBaseUrl) throw new Error("e2e_blizzard_base_url_unavailable");
  const achievementRequests = async () =>
    (
      (await fetch(new URL("/__control/stats", blizzardBaseUrl)).then(
        (response) => response.json()
      )) as { achievementRequests: number }
    ).achievementRequests;
  const key = {
    region: "eu",
    realm: "silvermoon",
    name: "fakeblizzard"
  } as const;
  await seedSnapshot({
    key,
    displayName: "Fakeblizzard",
    refreshedAt: new Date()
  });
  await seedCharacterEvidence(key, { withSampleKills: false });
  const before = await achievementRequests();

  await page.goto("/dossiers/eu/silvermoon/fakeblizzard");
  await expect(
    page.getByRole("heading", { name: "Connected characters" })
  ).toBeVisible();

  expect(await achievementRequests()).toBeGreaterThan(before);
});

test("collects Warcraft Logs evidence from the fake, never the live one", async ({
  page
}) => {
  // Break caught: the worker ignored WARCRAFT_LOGS_BASE_URL, so the evidence
  // run this read queues sent the inert e2e credentials to live Warcraft Logs.
  const warcraftLogsBaseUrl = process.env.E2E_WARCRAFT_LOGS_BASE_URL;
  if (!warcraftLogsBaseUrl)
    throw new Error("e2e_warcraft_logs_base_url_unavailable");
  const key = {
    region: "eu",
    realm: "silvermoon",
    name: "fakewarcraftlogs"
  } as const;
  const characterRequests = async () =>
    (
      (await fetch(new URL("/__control/stats", warcraftLogsBaseUrl)).then(
        (response) => response.json()
      )) as { characterRequests: Record<string, number> }
    ).characterRequests[key.name] ?? 0;
  // No stored evidence, so the dossier read queues a run for the worker.
  await seedSnapshot({
    key,
    displayName: "Fakewarcraftlogs",
    refreshedAt: new Date()
  });

  await page.goto("/dossiers/eu/silvermoon/fakewarcraftlogs");

  await expect.poll(characterRequests, { timeout: 30_000 }).toBeGreaterThan(0);
});

test("presents parse evidence with exact fight sources at desktop and mobile widths", async ({
  page
}) => {
  // Break caught: a parse could become detached from its precise fight source,
  // inaccessible without colour, hidden from a collapsed card, or force a
  // horizontal scroll on the dossier's existing mobile viewport.
  const key = {
    region: "eu",
    realm: "silvermoon",
    name: "parsecheck"
  } as const;
  const laterKey = {
    region: "eu",
    realm: "draenor",
    name: "laterparse"
  } as const;
  await seedSnapshot({
    key,
    displayName: "Parsecheck",
    refreshedAt: new Date("2026-09-11T00:00:00.000Z"),
    characters: [
      { key, displayName: "Parsecheck", className: "Mage", level: 80 },
      {
        key: laterKey,
        displayName: "Laterparse",
        className: "Priest",
        level: 80
      }
    ]
  });
  await seedCharacterEvidence(key);
  await seedCharacterEvidence(laterKey, {
    withLaterParseEvent: true,
    laterParseEventOnly: true
  });

  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto("/dossiers/eu/silvermoon/parsecheck");
  const boss = page.getByRole("group", { name: "Queen Ansurek evidence" });
  const firstKillParses = boss.locator(
    ":scope > [aria-label='First kill parses']"
  );
  const bestParses = boss.locator(":scope > [aria-label='Best parses']");
  await expect(firstKillParses).toBeVisible();
  await expect(bestParses).toBeVisible();
  await expect(
    firstKillParses.getByRole("link", { name: "Damage 99 percentile (Fire)" })
  ).toHaveAttribute("href", /e2eReport#fight=10$/);
  await expect(
    firstKillParses.getByAltText("Fire specialization").first()
  ).toBeVisible();
  await expect(
    bestParses.getByRole("link", { name: "Damage 100 percentile (Fire)" })
  ).toHaveAttribute("href", /e2eLaterReport#fight=11$/);
  await expect(
    firstKillParses
      .locator(".dossier-parse-metric")
      .filter({ hasText: "Healing" })
      .getByText("-", { exact: true })
  ).toBeVisible();
  await expect(
    firstKillParses
      .locator(".dossier-parse-metric")
      .filter({ hasText: "Boss Dam" })
      .getByText("-", { exact: true })
  ).toBeVisible();

  await boss.getByText("View kill evidence").click();
  const evidence = boss.getByRole("region", { name: "Kill evidence" });
  const latestEventParses = evidence.getByRole("region", {
    name: "Kill parses",
    exact: true
  });
  const firstEventParses = evidence.getByRole("region", {
    name: "First kill parses"
  });
  await expect(
    latestEventParses.getByRole("link", {
      name: "Damage 100 percentile (Fire)"
    })
  ).toHaveAttribute("href", /e2eLaterReport#fight=11$/);
  await expect(
    firstEventParses.getByRole("link", {
      name: "Damage 99 percentile (Fire)"
    })
  ).toHaveAttribute("href", /e2eReport#fight=10$/);
  await expect(
    latestEventParses.getByRole("group", { name: "Laterparse parses" })
  ).toBeVisible();
  await expect(
    firstEventParses.getByRole("group", { name: "Parsecheck parses" })
  ).toBeVisible();
  await expect(
    latestEventParses.getByText("Laterparse", { exact: true })
  ).toHaveCount(0);
  await expect(
    firstEventParses.getByText("Parsecheck", { exact: true })
  ).toHaveCount(0);
  await expect(
    firstKillParses.getByText("Parsecheck", { exact: true })
  ).toBeVisible();
  await expect(
    bestParses.getByText("Laterparse", { exact: true })
  ).toBeVisible();
  await expect(latestEventParses.locator("xpath=ancestor::dl")).not.toHaveClass(
    /dossier-evidence-first-kill/
  );
  await expect(firstEventParses.locator("xpath=ancestor::dl")).toHaveClass(
    /dossier-evidence-first-kill/
  );

  await page.setViewportSize({ width: 390, height: 844 });
  await firstKillParses.scrollIntoViewIfNeeded();
  await expect(firstKillParses).toBeVisible();
  await expect(firstKillParses).toBeInViewport();
  await expect(
    firstKillParses.getByRole("link", { name: "Damage 99 percentile (Fire)" })
  ).toHaveAttribute("href", /e2eReport#fight=10$/);

  await bestParses.scrollIntoViewIfNeeded();
  await expect(bestParses).toBeVisible();
  await expect(bestParses).toBeInViewport();
  await expect(
    bestParses.getByRole("link", { name: "Damage 100 percentile (Fire)" })
  ).toHaveAttribute("href", /e2eLaterReport#fight=11$/);

  await latestEventParses.scrollIntoViewIfNeeded();
  await expect(latestEventParses).toBeVisible();
  await expect(latestEventParses).toBeInViewport();
  await expect(
    latestEventParses.getByRole("link", {
      name: "Damage 100 percentile (Fire)"
    })
  ).toHaveAttribute("href", /e2eLaterReport#fight=11$/);
  await firstEventParses.scrollIntoViewIfNeeded();
  await expect(firstEventParses).toBeVisible();
  await expect(firstEventParses).toBeInViewport();
  await expect(
    firstEventParses.getByRole("link", {
      name: "Damage 99 percentile (Fire)"
    })
  ).toHaveAttribute("href", /e2eReport#fight=10$/);
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth
    )
  ).toBe(true);
});

test("keeps parse metrics aligned beside a wrapped long character name", async ({
  page
}) => {
  // Break caught: a long name could consume the flexible space before the
  // metrics, making every parse column begin at a different position or wrap
  // below the name on a narrow screen.
  const key = {
    region: "eu",
    realm: "silvermoon",
    name: "parsealignment"
  } as const;
  const longKey = {
    region: "eu",
    realm: "draenor",
    name: "unusuallylongparsecharactername"
  } as const;
  const longName = "Unusuallylongparsecharactername";
  await seedSnapshot({
    key,
    displayName: "Parsealignment",
    refreshedAt: new Date("2026-09-11T00:00:00.000Z"),
    characters: [
      { key, displayName: "Parsealignment", className: "Mage", level: 80 },
      { key: longKey, displayName: longName, className: "Priest", level: 80 }
    ]
  });
  await seedCharacterEvidence(key);
  await seedCharacterEvidence(longKey, {
    withLaterParseEvent: true,
    laterParseEventOnly: true
  });

  await page.goto("/dossiers/eu/silvermoon/parsealignment");
  const bestParses = page.getByRole("region", { name: "Best parses" });
  const shortRow = bestParses.getByRole("group", {
    name: "Parsealignment parses"
  });
  const longRow = bestParses.getByRole("group", {
    name: `${longName} parses`
  });

  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 844 });
    await longRow.scrollIntoViewIfNeeded();
    await expect(longRow).toBeVisible();

    const [shortMetricsLeft, longMetricsLeft, shortNameHeight, longNameHeight] =
      await Promise.all([
        shortRow
          .locator(".dossier-parse-metrics")
          .evaluate((element) => element.getBoundingClientRect().left),
        longRow
          .locator(".dossier-parse-metrics")
          .evaluate((element) => element.getBoundingClientRect().left),
        shortRow
          .locator(".dossier-parse-character")
          .evaluate((element) => element.getBoundingClientRect().height),
        longRow
          .locator(".dossier-parse-character")
          .evaluate((element) => element.getBoundingClientRect().height)
      ]);

    expect(Math.abs(shortMetricsLeft - longMetricsLeft)).toBeLessThanOrEqual(1);
    expect(longNameHeight).toBeGreaterThan(shortNameHeight);
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth
      )
    ).toBe(true);
  }
});
