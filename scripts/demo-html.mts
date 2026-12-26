import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * The most HTML `/demo` may be, in bytes before compression (#837). The page
 * is its markup, about 0.90 MB, and the props it hydrates from, about 0.36 MB;
 * a phone parses all of it before the first paint. Sending either the kills
 * its cards do not lead with (0.5 MB) or its panels' evidence (0.8 MB) with
 * the page again goes past this.
 */
export const demoHtmlLimit = 1_400_000;

/** The page as the build wrote it, which is what the server sends. */
export function readDemoHtml(webRoot: string): string | null {
  const path = join(webRoot, ".next/server/app/demo.html");
  return existsSync(path) ? readFileSync(path, "utf8") : null;
}

export function demoHtmlProblems(html: string | null): readonly string[] {
  if (html === null)
    return ["The build wrote no HTML for /demo, so it cannot be checked."];
  const bytes = Buffer.byteLength(html);
  return bytes > demoHtmlLimit
    ? [
        `/demo is ${bytes} B of HTML, over its limit of ${demoHtmlLimit} B. Leave what only an open evidence panel shows to the files under /demo/evidence, or raise demoHtmlLimit in scripts/demo-html.mts and say why.`
      ]
    : [];
}
