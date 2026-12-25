import { expect, test, type Page } from "playwright/test";

import { seedCharacterEvidence, seedSnapshot } from "./support/seed";

test("centers a compact desktop timeline on a tall viewport", async ({
  page
}) => {
  await page.setViewportSize({ width: 1600, height: 1200 });
  await page.goto("/demo");

  const navigation = page.getByRole("navigation", { name: "Dossier sections" });
  const first = await navigation
    .getByRole("link", { name: "Connected characters" })
    .boundingBox();
  const last = await navigation
    .getByRole("link", { name: "Data limitations" })
    .boundingBox();
  expect(first).not.toBeNull();
  expect(last).not.toBeNull();
  const headerBottom = await page
    .locator(".site-header")
    .evaluate((header) => header.getBoundingClientRect().bottom);
  const topSpace = first!.y - headerBottom;
  const bottomSpace = 1200 - (last!.y + last!.height);
  expect(last!.y + last!.height - first!.y).toBeLessThanOrEqual(400);
  expect(last!.y + last!.height - first!.y).toBeGreaterThanOrEqual(340);
  expect(Math.abs(topSpace - bottomSpace)).toBeLessThanOrEqual(20);

  const links = await navigation.locator("ol > li > a").all();
  expect(links.length).toBeGreaterThan(20);
  const hitAreas = await Promise.all(links.map((link) => link.boundingBox()));
  for (let index = 1; index < hitAreas.length; index += 1) {
    const previous = hitAreas[index - 1];
    const current = hitAreas[index];
    expect(previous).not.toBeNull();
    expect(current).not.toBeNull();
    expect(current!.y - (previous!.y + previous!.height)).toBeLessThanOrEqual(
      0.5
    );
  }

  const restingMarkWidth = (name: string) =>
    navigation
      .getByRole("link", { name })
      .evaluate((link) =>
        Number.parseFloat(getComputedStyle(link, "::after").width)
      );
  const sectionMark = await restingMarkWidth("Historic Cutting Edge");
  const raidMark = await restingMarkWidth("Raid: The Venomous Abyss");
  expect(sectionMark).toBeGreaterThan(raidMark);

  const majorLabels = navigation.locator(
    "a:not(.dossier-section-navigation-raid) .dossier-section-navigation-label"
  );
  for (const label of await majorLabels.all()) {
    const box = await label.boundingBox();
    expect(box).not.toBeNull();
    expect(box!.width).toBeLessThan(120);
  }
});

test("reveals the dossier page scrollbar while scrolling or near the edge", async ({
  page
}) => {
  await page.setViewportSize({ width: 1200, height: 900 });
  await page.goto("/demo");

  const root = page.locator("html");
  await expect(root).toHaveAttribute("data-dossier-scrollbar", "", {
    timeout: 15_000
  });
  const scrollbarColor = () =>
    root.evaluate((element) => getComputedStyle(element).scrollbarColor);
  const hidden = "rgba(0, 0, 0, 0) rgba(0, 0, 0, 0)";
  await expect.poll(scrollbarColor).toBe(hidden);

  const scrollingColor = await page.evaluate(async () => {
    await new Promise<void>((resolve) => {
      window.addEventListener("scroll", () => resolve(), { once: true });
      window.scrollTo(0, 500);
    });
    return getComputedStyle(document.documentElement).scrollbarColor;
  });
  expect(scrollingColor).not.toBe(hidden);
  await expect.poll(scrollbarColor).toBe(hidden);

  await page.mouse.move(1178, 200);
  await expect.poll(scrollbarColor).not.toBe(hidden);
  await page.mouse.move(20, 200);
  await expect.poll(scrollbarColor).toBe(hidden);
});

/** Boxes inside the page that scroll and whose colour is not the page's own. */
function mismatchedScrollers(page: Page) {
  return page.evaluate(() => {
    const colour = getComputedStyle(document.documentElement).scrollbarColor;
    const scrollers = [...document.querySelectorAll("body *")].filter(
      (element) => {
        const { overflowX, overflowY } = getComputedStyle(element);
        return [overflowX, overflowY].some((overflow) =>
          ["auto", "scroll"].includes(overflow)
        );
      }
    );
    return {
      found: [
        ...new Set(scrollers.map((element) => element.classList[0]))
      ].sort(),
      mismatched: scrollers
        .filter(
          (element) => getComputedStyle(element).scrollbarColor !== colour
        )
        .map((element) => element.className || element.tagName)
    };
  });
}

test("gives boxes that scroll inside the dossier the page's scrollbar", async ({
  page
}) => {
  await page.setViewportSize({ width: 1200, height: 900 });
  await page.goto("/demo");
  const root = page.locator("html");
  await expect(root).toHaveAttribute("data-dossier-scrollbar", "", {
    timeout: 15_000
  });
  const colour = (selector: string) =>
    page
      .locator(selector)
      .first()
      .evaluate((element) => getComputedStyle(element).scrollbarColor);
  const hidden = "rgba(0, 0, 0, 0) rgba(0, 0, 0, 0)";

  await page.getByText("View kill evidence").first().click();
  await expect(page.locator(".dossier-evidence-list").first()).toBeVisible();
  // The demo shows none of these, and the report menu and a dialog sit apart.
  await page.evaluate(() => {
    for (const name of [
      "dossier-guild-timeline-scroll",
      "dossier-report-menu-list",
      "dossier-roster"
    ]) {
      const box = document.createElement("div");
      box.className = name;
      document.body.append(box);
    }
    const dialog = document.createElement("dialog");
    dialog.className = "test-dialog";
    document.body.append(dialog);
    dialog.showModal();
  });

  // Every box that scrolls, so that a new one on this page cannot be missed.
  const { found, mismatched } = await mismatchedScrollers(page);
  expect(found).toEqual(
    expect.arrayContaining([
      "dossier-character-list",
      "dossier-cutting-edge-list",
      "dossier-evidence-list",
      "dossier-guild-timeline-scroll",
      "dossier-report-menu-list",
      "dossier-roster",
      "test-dialog"
    ])
  );
  expect(mismatched).toEqual([]);
  // Opening the panel scrolled the page, which shows the scrollbar for a while.
  await expect.poll(() => colour(".dossier-character-list")).toBe(hidden);
  expect((await mismatchedScrollers(page)).mismatched).toEqual([]);

  await page.mouse.move(1178, 200);
  await expect.poll(() => colour(".dossier-character-list")).not.toBe(hidden);
  expect((await mismatchedScrollers(page)).mismatched).toEqual([]);

  // Neither applies here, near the edge or not.
  for (const change of [
    () => page.emulateMedia({ forcedColors: "active" }),
    async () => {
      await page.emulateMedia({ forcedColors: null });
      await page.setViewportSize({ width: 1199, height: 900 });
    }
  ]) {
    await change();
    expect(await colour("html")).toBe("auto");
    expect((await mismatchedScrollers(page)).mismatched).toEqual([]);
  }
});

test("does not restyle the whole dossier when a scroll starts and stops", async ({
  page
}) => {
  await page.setViewportSize({ width: 1200, height: 900 });
  await page.goto("/demo");
  const root = page.locator("html");
  await expect(root).toHaveAttribute("data-dossier-scrollbar", "", {
    timeout: 15_000
  });
  // Until then most of the page has no style to work out again.
  await expect(page.locator(".dossier-raid:not([data-drawn])")).toHaveCount(0, {
    timeout: 15_000
  });

  type TraceEvent = Readonly<{ name: string; args: { elementCount?: number } }>;
  const session = await page.context().newCDPSession(page);
  const events: TraceEvent[] = [];
  session.on("Tracing.dataCollected", ({ value }) =>
    events.push(...(value as unknown as TraceEvent[]))
  );
  const complete = new Promise<void>((resolve) =>
    session.once("Tracing.tracingComplete", () => resolve())
  );
  await session.send("Tracing.start", {
    categories: "devtools.timeline",
    transferMode: "ReportEvents"
  });
  await page.mouse.move(600, 450);
  await page.mouse.wheel(0, 300);
  await expect(root).toHaveAttribute("data-dossier-scrolling", "");
  await expect(root).not.toHaveAttribute("data-dossier-scrolling", "");
  await page.evaluate(
    () =>
      new Promise((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(resolve))
      )
  );
  await session.send("Tracing.end");
  await complete;

  const restyled = events
    .filter(({ name }) => name === "UpdateLayoutTree")
    .map(({ args }) => args.elementCount ?? 0);
  expect(restyled.length).toBeGreaterThan(0);
  const elements = await page.locator("*").count();
  expect(Math.max(...restyled)).toBeLessThan(elements / 10);
});

test("colours raid ticks and names by evidence while keeping section hover white", async ({
  page
}) => {
  await page.setViewportSize({ width: 1200, height: 900 });
  await page.goto("/demo");

  const navigation = page.getByRole("navigation", { name: "Dossier sections" });
  const logged = navigation.getByRole("link", {
    name: "Raid: The Venomous Abyss"
  });
  const incomplete = navigation.getByRole("link", {
    name: "Raid: Ny'alotha, the Waking City"
  });
  await expect(logged).toHaveAttribute("data-evidence", "kill-log");
  await expect(logged).toHaveAttribute("aria-description", "Boss kill logged");
  await expect(logged).toHaveCSS("color", "rgb(54, 89, 66)");
  await logged.hover();
  await expect(logged).toHaveCSS("color", "rgb(108, 171, 122)");
  await expect(logged.locator(".dossier-section-navigation-label")).toHaveCSS(
    "color",
    "rgb(108, 171, 122)"
  );
  await expect(logged.locator(".dossier-section-navigation-label")).toHaveCSS(
    "visibility",
    "visible"
  );
  const raidLabel = await logged
    .locator(".dossier-section-navigation-label")
    .boundingBox();
  const evidenceHeading = await navigation
    .getByRole("link", { name: "Historic Mythic boss evidence" })
    .locator(".dossier-section-navigation-label")
    .boundingBox();
  expect(raidLabel).not.toBeNull();
  expect(evidenceHeading).not.toBeNull();
  expect(raidLabel!.y).toBeGreaterThanOrEqual(
    evidenceHeading!.y + evidenceHeading!.height
  );
  await expect(incomplete).toHaveAttribute("data-evidence", "incomplete");
  await expect(incomplete).toHaveCSS("color", "rgb(48, 48, 57)");

  const section = navigation.getByRole("link", {
    name: "Historic Cutting Edge"
  });
  await section.locator(".dossier-section-navigation-label").hover();
  await expect(section).toHaveCSS("color", "rgb(244, 244, 245)");
});

test("shows one raid label at a time while retaining the current tick", async ({
  page
}) => {
  await page.setViewportSize({ width: 1200, height: 900 });
  await page.goto("/demo");

  const navigation = page.getByRole("navigation", { name: "Dossier sections" });
  const current = navigation.getByRole("link", {
    name: "Raid: Amirdrassil, the Dream's Hope"
  });
  const hovered = navigation.getByRole("link", {
    name: "Raid: Aberrus, the Shadowed Crucible"
  });
  const currentLabel = current.locator(".dossier-section-navigation-label");
  const hoveredLabel = hovered.locator(".dossier-section-navigation-label");

  await current.click();
  await expect(current).toHaveAttribute("aria-current", "location");
  await page.mouse.move(20, 200);
  await expect(currentLabel).toBeVisible();

  await hovered.hover();
  await expect(hovered).toHaveCSS("cursor", "pointer");
  await expect(hoveredLabel).toBeVisible();
  await expect(currentLabel).toBeHidden();
  await expect(current).toHaveAttribute("aria-current", "location");
  await expect(current).toHaveCSS("color", "rgb(108, 171, 122)");

  await page.mouse.move(20, 200);
  await expect(currentLabel).toBeVisible();

  await current.hover();
  await current.focus();
  await page.keyboard.press("Tab");
  await expect(hovered).toBeFocused();
  expect(await current.evaluate((link) => link.matches(":hover"))).toBe(true);
  expect(await hovered.evaluate((link) => link.matches(":focus-visible"))).toBe(
    true
  );
  await expect(hoveredLabel).toBeVisible();
  await expect(currentLabel).toBeHidden();
  await page.mouse.move(20, 200);
  await expect(hoveredLabel).toBeVisible();
  await hovered.evaluate((link) => (link as HTMLElement).blur());
  await expect(currentLabel).toBeVisible();
});

test("navigates a long dossier without hiding targets behind the header", async ({
  page
}) => {
  await page.setViewportSize({ width: 1200, height: 900 });
  await page.goto("/demo");

  const navigation = page.getByRole("navigation", { name: "Dossier sections" });
  const raids = navigation.getByRole("link", { name: /^Raid:/ });
  expect(await raids.count()).toBeGreaterThan(20);
  await expect(navigation).toHaveCSS("position", "fixed");
  const rail = await navigation.boundingBox();
  const content = await page.locator(".dossier-layout").boundingBox();
  expect(rail).not.toBeNull();
  expect(content).not.toBeNull();
  expect(rail!.width).toBeLessThanOrEqual(48);
  expect(rail!.x).toBeGreaterThan(content!.x + content!.width);
  expect(rail!.x + rail!.width).toBeGreaterThan(1160);

  const firstRaid = raids.first();
  const raidLabel = firstRaid.locator(".dossier-section-navigation-label");
  await expect(raidLabel).toBeHidden();
  await firstRaid.hover();
  await expect(raidLabel).toBeVisible();
  const raidMark = await firstRaid.boundingBox();
  expect(raidMark).not.toBeNull();
  expect(raidMark!.height).toBeGreaterThanOrEqual(10);
  expect(raidMark!.height).toBeLessThanOrEqual(14);
  const hoveredRaid = raids.nth(5);
  const hoveredItem = hoveredRaid.locator("..");
  const preceding = hoveredItem.locator("xpath=preceding-sibling::li[1]/a");
  const following = hoveredItem.locator("xpath=following-sibling::li[1]/a");
  const secondFollowing = hoveredItem.locator(
    "xpath=following-sibling::li[2]/a"
  );
  const markWidth = (link: typeof hoveredRaid) =>
    link.evaluate((element) =>
      Number.parseFloat(getComputedStyle(element, "::after").width)
    );
  const restingWidth = await markWidth(following);
  await hoveredRaid.hover();
  expect(await markWidth(preceding)).toBeGreaterThan(restingWidth);
  expect(await markWidth(following)).toBeGreaterThan(restingWidth);
  expect(await markWidth(secondFollowing)).toBeGreaterThan(restingWidth);
  expect(await markWidth(following)).toBeGreaterThan(
    await markWidth(secondFollowing)
  );
  const longRaid = navigation.getByRole("link", {
    name: "Raid: Aberrus, the Shadowed Crucible"
  });
  await longRaid.hover();
  const longLabel = await longRaid
    .locator(".dossier-section-navigation-label")
    .boundingBox();
  expect(longLabel).not.toBeNull();
  expect(longLabel!.x).toBeGreaterThan(content!.x + content!.width);

  const mainSection = navigation.getByRole("link", {
    name: "Historic Cutting Edge"
  });
  const mainLabel = mainSection.locator(".dossier-section-navigation-label");
  await expect(mainLabel).toBeVisible();
  const mutedColor = await mainLabel.evaluate(
    (label) => getComputedStyle(label).color
  );
  await mainSection.hover();
  await expect(mainLabel).toHaveCSS("color", "rgb(244, 244, 245)");
  expect(mutedColor).not.toBe("rgb(244, 244, 245)");
  await mainSection.click();
  await expect(mainSection).toHaveAttribute("aria-current", "location");
  await page.mouse.move(20, 200);
  await expect(mainLabel).toHaveCSS("color", "rgb(244, 244, 245)");

  const targetLink = raids.last();
  const targetId = (await targetLink.getAttribute("href"))!.slice(1);
  await targetLink.click();
  await expect(targetLink).toHaveAttribute("aria-current", "location");
  await page.mouse.move(20, 200);
  await expect(
    targetLink.locator(".dossier-section-navigation-label")
  ).toBeVisible();
  await targetLink.focus();
  await expect(
    targetLink.locator(".dossier-section-navigation-label")
  ).toBeVisible();
  const geometry = await page.locator(`#${targetId}`).evaluate((target) => ({
    targetTop: target.getBoundingClientRect().top,
    headerBottom: document
      .querySelector(".site-header")!
      .getBoundingClientRect().bottom
  }));
  expect(geometry.targetTop).toBeGreaterThan(geometry.headerBottom);
  expect(geometry.targetTop).toBeLessThan(geometry.headerBottom + 40);

  await page.evaluate(() => window.scrollTo(0, 0));
  await expect(
    navigation.getByRole("link", { name: "Connected characters" })
  ).toHaveAttribute("aria-current", "location");
});

test("scrubs through dossier sections while dragging the desktop timeline", async ({
  page
}) => {
  await page.setViewportSize({ width: 1200, height: 900 });
  await page.goto("/demo");
  await expect(page.locator("html")).toHaveAttribute(
    "data-dossier-scrollbar",
    "",
    {
      timeout: 15_000
    }
  );

  const navigation = page.getByRole("navigation", { name: "Dossier sections" });
  const first = navigation.getByRole("link", { name: "Connected characters" });
  const destination = navigation.getByRole("link", { name: /^Raid:/ }).nth(14);
  const destinationId = (await destination.getAttribute("href"))!.slice(1);
  const start = await first.boundingBox();
  const end = await destination.boundingBox();
  expect(start).not.toBeNull();
  expect(end).not.toBeNull();
  const historyLength = await page.evaluate(() => window.history.length);

  await page.mouse.move(
    start!.x + start!.width / 2,
    start!.y + start!.height / 2
  );
  await page.mouse.down();
  await page.mouse.move(end!.x + end!.width / 2, end!.y + end!.height / 2, {
    steps: 12
  });
  await expect
    .poll(() => page.evaluate(() => window.scrollY))
    .toBeGreaterThan(200);
  const draggedScrollY = await page.evaluate(() => window.scrollY);
  await page.mouse.up();
  await expect(page).toHaveURL(new RegExp(`#${destinationId}$`));
  await expect(destination).toHaveAttribute("aria-current", "location");
  await page.mouse.move(20, 200);
  await expect(
    destination.locator(".dossier-section-navigation-label")
  ).toBeVisible();
  expect(await page.evaluate(() => window.history.length)).toBe(historyLength);

  // Poll the browser's own list of tabs rather than wait for Playwright's
  // "page" event or use toHaveURL. When the section's document commits while
  // Playwright is still attaching to the new tab, Playwright never sees that
  // commit. It then never emits "page", however long the timeout, and every
  // auto-waiting assertion on the tab waits forever for the navigation "to
  // finish". The production build serves the page quickly enough to hit that
  // race now and then.
  const browserSession = await page.context().browser()!.newBrowserCDPSession();
  const listTabs = async () =>
    (await browserSession.send("Target.getTargets")).targetInfos.filter(
      ({ type }) => type === "page"
    );
  const tabsBefore = new Set(
    (await listTabs()).map(({ targetId }) => targetId)
  );
  const findNewTab = async () =>
    (await listTabs()).find(({ targetId }) => !tabsBefore.has(targetId));
  await first.click({ modifiers: ["Control"] });
  await expect
    .poll(async () => (await findNewTab())?.url, { timeout: 15_000 })
    .toMatch(/\/demo#dossier-characters-heading$/);
  const newTab = await findNewTab();
  await browserSession.send("Target.closeTarget", {
    targetId: newTab!.targetId
  });
  await browserSession.detach();

  await first.click();
  await expect(page).toHaveURL(/#dossier-characters-heading$/);
  await expect
    .poll(() => page.evaluate(() => window.scrollY))
    .toBeLessThan(draggedScrollY);

  const rail = await navigation.boundingBox();
  expect(rail).not.toBeNull();
  await page.mouse.move(
    start!.x + start!.width / 2,
    start!.y + start!.height / 2
  );
  await page.mouse.down();
  await page.mouse.move(end!.x + end!.width / 2, rail!.y + rail!.height + 30, {
    steps: 12
  });
  await page.mouse.up();
  await expect(page).toHaveURL(/#limitations-heading$/);
});

test("keeps section navigation usable by keyboard on a narrow viewport", async ({
  page
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/demo");

  const navigation = page.getByRole("navigation", { name: "Dossier sections" });
  await expect(navigation).toHaveCSS("position", "static");
  const link = navigation.getByRole("link", {
    name: "Historic Mythic boss evidence"
  });
  await link.focus();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/#historic-mythic-evidence-heading$/);
  await expect(link).toHaveAttribute("aria-current", "location");
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth
  );
  expect(overflow).toBeLessThanOrEqual(0);
});

test("returns to the top from above the desktop timeline", async ({ page }) => {
  await page.setViewportSize({ width: 1200, height: 900 });
  await page.goto("/demo");

  const navigation = page.getByRole("navigation", { name: "Dossier sections" });
  await navigation.getByRole("link", { name: "Data limitations" }).click();
  await expect(page).toHaveURL(/#limitations-heading$/);
  expect(await page.evaluate(() => window.scrollY)).toBeGreaterThan(0);

  const button = navigation.getByRole("button", { name: "Back to top" });
  const box = await button.boundingBox();
  const first = await navigation
    .getByRole("link", { name: "Connected characters" })
    .boundingBox();
  const headerBottom = await page
    .locator(".site-header")
    .evaluate((header) => header.getBoundingClientRect().bottom);
  expect(box).not.toBeNull();
  expect(first).not.toBeNull();
  expect(box!.y).toBeGreaterThanOrEqual(headerBottom);
  expect(box!.y + box!.height).toBeLessThanOrEqual(first!.y);

  await button.click();
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0);
  await expect(page).not.toHaveURL(/#/);
  await expect(
    navigation.getByRole("link", { name: "Connected characters" })
  ).toHaveAttribute("aria-current", "location");
});

test("hides back to top on a narrow viewport", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/demo");

  await expect(
    page
      .getByRole("navigation", { name: "Dossier sections" })
      .getByRole("button", { name: "Back to top" })
  ).toBeHidden();
});

/**
 * Leaves every raid as the first frame has it, off-screen ones undrawn and at
 * an estimated height, which otherwise lasts only until the page falls idle.
 */
async function keepRaidsUndrawn(page: Page) {
  await page.addInitScript(() => {
    window.requestIdleCallback = () => 0;
  });
}

/** How far a section's top sits below the header; a jump leaves 12px. */
function gapBelowHeader(page: Page, id: string) {
  return page
    .locator(`[id="${id}"]`)
    .evaluate(
      (target) =>
        target.getBoundingClientRect().top -
        document.querySelector(".site-header")!.getBoundingClientRect().bottom
    );
}

for (const [device, viewport] of [
  ["phone", { width: 390, height: 844 }],
  ["desktop", { width: 1366, height: 900 }]
] as const) {
  test(`jumps to raids that have not been drawn on a ${device}`, async ({
    page
  }) => {
    await page.setViewportSize(viewport);
    await keepRaidsUndrawn(page);
    await page.goto("/demo");
    await expect(page.locator("html")).toHaveAttribute(
      "data-dossier-scrollbar",
      "",
      { timeout: 15_000 }
    );
    const links = page
      .getByRole("navigation", { name: "Dossier sections" })
      .getByRole("link", { name: /^Raid:/ });
    const last = (await links.count()) - 1;

    for (const index of [last, 0, Math.floor(last / 2)]) {
      const link = links.nth(index);
      const id = (await link.getAttribute("href"))!.slice(1);
      await link.click();
      await expect.poll(() => gapBelowHeader(page, id)).toBeLessThan(14);
      expect(await gapBelowHeader(page, id)).toBeGreaterThan(10);
      await expect(link).toHaveAttribute("aria-current", "location");
    }

    const id = (await links.nth(last).getAttribute("href"))!.slice(1);
    await page.goto("about:blank");
    await page.goto(`/demo#${id}`);
    await expect.poll(() => gapBelowHeader(page, id)).toBeLessThan(14);
    expect(await gapBelowHeader(page, id)).toBeGreaterThan(10);
    await expect(links.nth(last)).toHaveAttribute("aria-current", "location");
  });
}

/** Seeds a live dossier and returns its page's path. */
async function seedLiveDossier(name: string) {
  const key = { region: "eu", realm: "silvermoon", name } as const;
  await seedSnapshot({
    key,
    displayName: name,
    refreshedAt: new Date(),
    characters: [{ key, displayName: name, className: "Mage", level: 80 }]
  });
  await seedCharacterEvidence(key);
  return `/dossiers/eu/silvermoon/${name}`;
}

test("opens a live dossier at the section its address names", async ({
  page
}) => {
  const path = await seedLiveDossier("fragmented");
  await page.setViewportSize({ width: 1366, height: 900 });
  await page.goto(path);
  const links = page
    .getByRole("navigation", { name: "Dossier sections" })
    .getByRole("link", { name: /^Raid:/ });
  await expect(links.first()).toBeVisible({ timeout: 15_000 });
  const link = links.nth(Math.floor((await links.count()) / 2));
  const id = (await link.getAttribute("href"))!.slice(1);

  await page.goto("about:blank");
  for (const open of [() => page.goto(`${path}#${id}`), () => page.reload()]) {
    await open();
    await expect(link).toHaveAttribute("aria-current", "location", {
      timeout: 15_000
    });
    await expect.poll(() => gapBelowHeader(page, id)).toBeLessThan(14);
    expect(await gapBelowHeader(page, id)).toBeGreaterThan(10);
  }

  // A visitor who starts using the page before the dossier arrives keeps it.
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route(`**/api${path}`, async (route) => {
    await held;
    await route.continue();
  });
  await page.goto("about:blank");
  await page.goto(`${path}#${id}`);
  await expect(page.locator(".dossier-loading-spinner")).toBeVisible();
  await page.keyboard.press("Tab");
  release();
  await expect(link).toBeVisible({ timeout: 15_000 });
  // As long as a jump is held for, so a late one would show.
  await page.waitForTimeout(500);
  expect(await page.evaluate(() => window.scrollY)).toBe(0);
});

test("starts the dossier read once, before the stylesheet arrives", async ({
  page
}) => {
  const path = await seedLiveDossier("earlyread");
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const reads: (string | undefined)[] = [];
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === `/api${path}`)
      reads.push(request.headers()["x-dossier-read"]);
  });
  // The client's code is held with the stylesheet, so a read that starts now
  // can only be the one the HTML itself starts.
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  const heldFiles: string[] = [];
  await page.route("**/_next/static/**", async (route) => {
    heldFiles.push(new URL(route.request().url()).pathname);
    await held;
    await route.continue();
  });

  await page.goto(path, { waitUntil: "commit" });
  await expect.poll(() => reads).toEqual(["first"]);
  expect(heldFiles.some((file) => file.endsWith(".css"))).toBe(true);

  release();
  await expect(
    page.getByRole("navigation", { name: "Dossier sections" })
  ).toBeVisible({ timeout: 15_000 });
  expect(reads).toEqual(["first"]);
  expect(errors).toEqual([]);
});

test("finds, prints and scrolls past raids that have not been drawn", async ({
  page
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await keepRaidsUndrawn(page);
  await page.goto("/demo");
  await expect(page.locator("html")).toHaveAttribute(
    "data-dossier-scrollbar",
    "",
    { timeout: 15_000 }
  );
  const lastRaid = page.locator(".dossier-raid").last();
  await expect(lastRaid).toHaveCSS("content-visibility", "auto");

  // Raids above are drawn for the first time as they come into view from
  // below, and must not move what is being read.
  const jumps = await page.evaluate(async () => {
    const twoFrames = () =>
      new Promise((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(resolve))
      );
    window.scrollTo(0, document.documentElement.scrollHeight);
    await twoFrames();
    const moved: number[] = [];
    for (let step = 0; step < 40; step += 1) {
      const heading = [...document.querySelectorAll("h3, h4")].find(
        (element) => {
          const { top } = element.getBoundingClientRect();
          return (
            element.checkVisibility({ contentVisibilityAuto: true }) &&
            top > 300 &&
            top < 800
          );
        }
      );
      const scrolledFrom = window.scrollY;
      const before = heading?.getBoundingClientRect().top;
      window.scrollBy(0, -250);
      const scrolled = window.scrollY - scrolledFrom;
      await twoFrames();
      if (!heading || before === undefined) continue;
      const drift = heading.getBoundingClientRect().top - before + scrolled;
      if (Math.abs(drift) > 1) moved.push(drift);
    }
    return moved;
  });
  expect(jumps).toEqual([]);

  await page.evaluate(() => window.scrollTo(0, 0));
  const bossName = await lastRaid.locator("h4").last().textContent();
  expect(
    await page.evaluate(
      (text) =>
        (window as unknown as { find(text: string): boolean }).find(text),
      bossName!
    )
  ).toBe(true);
  await expect(lastRaid.locator("h4").last()).toBeInViewport();

  await page.emulateMedia({ media: "print" });
  await expect(lastRaid).toHaveCSS("content-visibility", "visible");
});

test("gives screen readers every raid heading once the page is idle", async ({
  page
}) => {
  await page.goto("/demo");
  await expect(page.locator(".dossier-raid:not([data-drawn])")).toHaveCount(0, {
    timeout: 15_000
  });
  // The browser's own tree: Playwright's role queries read the document, and
  // would find headings a screen reader is not given.
  const session = await page.context().newCDPSession(page);
  const { nodes } = await session.send("Accessibility.getFullAXTree");
  const exposed = nodes.filter(
    ({ ignored, role }) => !ignored && role?.value === "heading"
  ).length;
  expect(exposed).toBe(
    await page
      .locator("h1, h2, h3, h4, h5, h6")
      .evaluateAll(
        (headings) =>
          headings.filter((heading) => heading.checkVisibility()).length
      )
  );
});
