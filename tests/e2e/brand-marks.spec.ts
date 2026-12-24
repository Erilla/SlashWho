import { expect, test } from "playwright/test";

test("serves the source marks from small immutable files without preloading them", async ({
  request
}) => {
  // The heading and its marks are in the server's HTML, so no dossier has to
  // exist, and nothing here starts research.
  const page = await request.get("/dossiers/eu/silvermoon/brandmarks");
  expect(page.status()).toBe(200);
  expect(page.headers()["cache-control"]).toContain("no-store");
  expect(page.headers()["link"] ?? "").not.toContain("-mark");

  const html = await page.text();
  expect(html).not.toMatch(/<link[^>]*as="image"[^>]*-mark/);
  const marks = new Set(
    html.match(
      /\/_next\/static\/media\/(?:raiderio|warcraft-logs)-mark[^"\\]*/g
    )
  );
  expect(marks.size).toBe(2);

  for (const path of marks) {
    const mark = await request.get(path);
    expect(mark.status()).toBe(200);
    expect(mark.headers()["cache-control"]).toBe(
      "public, max-age=31536000, immutable"
    );
    expect((await mark.body()).byteLength).toBeLessThanOrEqual(3_000);
  }
});
