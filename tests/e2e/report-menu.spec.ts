import { expect, test, type Locator, type Page } from "playwright/test";

/** Opens a boss's evidence on the demo, which is still once it is drawn. */
async function openEvidence(page: Page) {
  await page.goto("/demo");
  await page.locator(".dossier-raid[data-drawn]").first().waitFor();
  const panel = page.getByRole("group", { name: "The Twin Fangs evidence" });
  await panel.getByText("View kill evidence").click();
  const trigger = panel.getByRole("button", {
    name: "Choose from 3 kill reports"
  });
  await expect(trigger).toBeVisible();
  return trigger;
}

/**
 * Moves the trigger out from under a pointer that stays where it is, as late
 * results do, and waits until the browser has told the page.
 */
async function shiftAway(trigger: Locator) {
  await trigger.evaluate(
    (element) =>
      new Promise<void>((resolve) => {
        element.addEventListener("pointerleave", () => resolve(), {
          once: true
        });
        element.style.translate = "0 -200px";
      })
  );
  // Longer than the grace a pointer has to reach the menu.
  await trigger.page().waitForTimeout(400);
}

test("keeps a clicked report menu open when its button moves from under the mouse (#1058)", async ({
  page
}) => {
  const trigger = await openEvidence(page);
  await trigger.click();
  const links = page
    .getByRole("list", { name: "Kill reports" })
    .getByRole("link");
  await expect(links).toHaveCount(3);
  await shiftAway(trigger);
  expect(await links.count()).toBe(3);

  await page.keyboard.press("Escape");
  await expect(links).toHaveCount(0);
});

test("keeps a report menu opened by keyboard focus open when its button moves from under the mouse (#1058)", async ({
  page
}) => {
  const trigger = await openEvidence(page);
  await trigger.hover();
  await trigger.focus();
  const links = page
    .getByRole("list", { name: "Kill reports" })
    .getByRole("link");
  await expect(links).toHaveCount(3);
  await shiftAway(trigger);
  expect(await links.count()).toBe(3);

  await page.keyboard.press("Tab");
  await expect(links).toHaveCount(0);
});

test("opens a report menu on hover, lets the mouse reach it, and closes it after", async ({
  page
}) => {
  const trigger = await openEvidence(page);
  await trigger.hover();
  const menu = page.getByRole("list", { name: "Kill reports" });
  await expect(menu).toBeVisible();
  await menu.getByRole("link").first().hover();
  await page.waitForTimeout(400);
  await expect(menu).toBeVisible();
  await page.mouse.move(0, 0);
  await expect(menu).toHaveCount(0);
});

test.describe("by touch", () => {
  test.use({ hasTouch: true });

  test("opens a report menu on a tap and closes it on a tap elsewhere", async ({
    page
  }) => {
    const trigger = await openEvidence(page);
    await trigger.tap();
    const menu = page.getByRole("list", { name: "Kill reports" });
    await expect(menu).toBeVisible();
    await page.waitForTimeout(400);
    await expect(menu).toBeVisible();
    await page.touchscreen.tap(2, 2);
    await expect(menu).toHaveCount(0);
  });
});
