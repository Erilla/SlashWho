import { expect, test, type Page } from "playwright/test";

const evidenceFile = /\/demo\/evidence\/[0-9a-f]+\/[^/]+\/[^/]+$/;

/** Opens the demo once it answers clicks: the page marks the raids it draws. */
async function openDemo(page: Page) {
  await page.goto("/demo");
  await page.locator(".dossier-raid[data-drawn]").first().waitFor();
}

test("opens the demo's evidence from its own files, never the live API", async ({
  page
}) => {
  const read: string[] = [];
  page.on("request", (request) => {
    const { pathname } = new URL(request.url());
    if (pathname.startsWith("/api/dossiers") || evidenceFile.test(pathname))
      read.push(pathname);
  });
  await openDemo(page);

  const panel = page.getByRole("group", { name: "The Twin Fangs evidence" });
  const file = page.waitForResponse((response) =>
    evidenceFile.test(new URL(response.url()).pathname)
  );
  await panel.getByText("View kill evidence").click();
  const response = await file;
  expect(response.status()).toBe(200);
  expect(response.headers()["cache-control"]).toBe(
    "public, max-age=31536000, immutable"
  );
  await expect(
    panel.getByRole("button", { name: "Choose from 3 kill reports" })
  ).toBeVisible();
  await expect(panel.getByText("Loading other kills…")).toHaveCount(0);

  // Kept once read: closing and opening again asks for nothing.
  await panel.getByText("View kill evidence").click();
  await panel.getByText("View kill evidence").click();
  await expect(
    panel.getByRole("button", { name: "Choose from 3 kill reports" })
  ).toBeVisible();
  expect(read).toEqual([new URL(response.url()).pathname]);
});

test("says when the demo's evidence could not be loaded, and tries again", async ({
  page
}) => {
  await page.route(evidenceFile, (route) => route.abort(), { times: 1 });
  await openDemo(page);
  const panel = page.getByRole("group", { name: "The Twin Fangs evidence" });
  await panel.getByText("View kill evidence").click();
  await expect(
    panel.getByText("Reports, wipes and roster could not be loaded.")
  ).toBeVisible();
  await expect(panel.getByText("There may be other kills.")).toBeVisible();

  await panel.getByRole("button", { name: "Try again" }).click();
  await expect(
    panel.getByRole("button", { name: "Choose from 3 kill reports" })
  ).toBeVisible();
  await expect(panel.getByText("There may be other kills.")).toHaveCount(0);
});

test("answers 404 for demo evidence that was never captured", async ({
  request
}) => {
  const response = await request.get("/demo/evidence/older/1/1");
  expect(response.status()).toBe(404);
  expect(response.headers()["cache-control"] ?? "").not.toContain("immutable");
});
