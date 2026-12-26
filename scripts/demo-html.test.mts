import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, it } from "vitest";

import { demoHtmlLimit, demoHtmlProblems, readDemoHtml } from "./demo-html.mts";

it("holds the built page to its limit, counted in bytes", () => {
  expect(demoHtmlProblems("a".repeat(demoHtmlLimit))).toEqual([]);
  // Two bytes a character: half the limit in characters is the whole of it.
  const problems = demoHtmlProblems("é".repeat(demoHtmlLimit / 2 + 1));
  expect(problems).toHaveLength(1);
  expect(problems[0]).toContain(`${demoHtmlLimit + 2} B of HTML`);
});

it("reads the page from the build, and fails when there is none", async () => {
  // Break caught: a page that stops being prerendered passing unmeasured.
  const root = await mkdtemp(join(tmpdir(), "demo-html-"));
  try {
    expect(demoHtmlProblems(readDemoHtml(root))).toEqual([
      "The build wrote no HTML for /demo, so it cannot be checked."
    ]);
    await mkdir(join(root, ".next/server/app"), { recursive: true });
    await writeFile(join(root, ".next/server/app/demo.html"), "<p>demo</p>");
    expect(readDemoHtml(root)).toBe("<p>demo</p>");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
