import { readFileSync } from "node:fs";
import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { UpstreamIconLink } from "./upstream-icon-link";

const marks = [
  { file: "raiderio-mark.png", source: "raiderio" },
  { file: "warcraft-logs-mark.png", source: "warcraft_logs" }
] as const;

describe.each(marks)("the $source mark", ({ file, source }) => {
  it("is not preloaded when it is rendered on the server", () => {
    const html = renderToString(
      <UpstreamIconLink href="https://example.test" label="x" source={source} />
    );

    expect(html).toContain(`/_next/static/media/${file}`);
    // React adds this for an ordinary image, and Next sends it as a header.
    expect(html).not.toContain('rel="preload"');
  });

  it("is 48 px on its longest side and at most 3 KB", () => {
    const png = readFileSync(
      new URL(`../../public/brand/${file}`, import.meta.url)
    );
    // A PNG's IHDR chunk holds its width and height at bytes 16 and 20.
    const longestSide = Math.max(png.readUInt32BE(16), png.readUInt32BE(20));

    expect(longestSide).toBe(48);
    expect(png.byteLength).toBeLessThanOrEqual(3_000);
  });
});
