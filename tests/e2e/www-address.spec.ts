import { expect, test } from "playwright/test";

import { seedVerifiedAccount } from "./support/seed";
import { startWwwRelay, type WwwRelay } from "./support/www-relay";

const password = "e2e-account-password-long-enough";
let relay: WwwRelay;

test.beforeEach(async ({ baseURL }) => {
  relay = await startWwwRelay(baseURL!);
});
test.afterEach(async () => relay.close());

test("a www page visit lands on the same path and can sign in", async ({
  page,
  baseURL
}) => {
  const email = "www-visitor@example.test";
  await seedVerifiedAccount(email, password);
  relay.namesWww = true;

  await page.goto(`${relay.origin}/operations/login?from=www`);
  await expect(page).toHaveURL(`${baseURL}/operations/login?from=www`);
  await page.getByLabel("Email address").fill(email);
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(`${baseURL}/account`);
});

test("the API, health checks and icon still answer on www", async ({
  request
}) => {
  relay.namesWww = true;
  for (const path of [
    "/api/account/session",
    "/health",
    "/ready",
    "/icon.svg",
    "/brand/raiderio-mark.png"
  ]) {
    // Node does not resolve *.localhost everywhere, so go to the port.
    const { port } = new URL(relay.origin);
    const response = await request.get(`http://127.0.0.1:${port}${path}`, {
      maxRedirects: 0
    });
    expect(response.status(), path).toBe(200);
  }
});

test("a tab already open on www moves over on its next navigation", async ({
  page,
  baseURL
}) => {
  await page.goto(`${relay.origin}/`);
  await expect(page).toHaveURL(`${relay.origin}/`);
  relay.namesWww = true;

  // Opening the menu mounts its links, so Next prefetches them now. Each
  // prefetch is redirected to another origin, which the browser blocks.
  const blockedPrefetch = page.waitForEvent("requestfailed", (request) =>
    [request, request.redirectedFrom()].some((hop) =>
      hop?.url().includes("_rsc=")
    )
  );
  await page.getByRole("button", { name: "Open menu" }).click();
  await blockedPrefetch;
  await expect(page).toHaveURL(`${relay.origin}/`);

  await page.getByRole("link", { name: "Create account" }).click();
  await expect(page).toHaveURL(`${baseURL}/account/create`);
  await expect(
    page.getByRole("button", { name: "Create account" })
  ).toBeVisible();
});

test("a sign-in form left open on www blames the address", async ({ page }) => {
  await page.goto(`${relay.origin}/operations/login`);
  await page.getByLabel("Email address").fill("www-stale@example.test");
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(
    page.getByText("Sign-in is not available from this address.")
  ).toBeVisible();
});
