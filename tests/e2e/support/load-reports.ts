import type { Page } from "playwright/test";

export const reportPath = "/api/dossier-loads";

/**
 * Keeps a copy of each beacon the page sends, where the next page can read it:
 * Playwright sees neither a beacon's body nor one sent as the page is left.
 */
export async function copyBeacons(page: Page) {
  await page.addInitScript((path) => {
    const texts = new WeakMap<Blob, string>();
    const NativeBlob = window.Blob;
    window.Blob = class extends NativeBlob {
      constructor(parts?: BlobPart[], options?: BlobPropertyBag) {
        super(parts, options);
        if (typeof parts?.[0] === "string") texts.set(this, parts[0]);
      }
    };
    const send = navigator.sendBeacon.bind(navigator);
    navigator.sendBeacon = (url, body) => {
      const queued = send(url, body);
      if (url === path && queued)
        localStorage.setItem(
          "reports",
          JSON.stringify([
            ...(JSON.parse(localStorage.getItem("reports") ?? "[]") as []),
            JSON.parse(texts.get(body as Blob)!)
          ])
        );
      return queued;
    };
  }, reportPath);
}

export function reports(page: Page): Promise<Record<string, unknown>[]> {
  return page.evaluate(
    () =>
      JSON.parse(localStorage.getItem("reports") ?? "[]") as Record<
        string,
        unknown
      >[]
  );
}
