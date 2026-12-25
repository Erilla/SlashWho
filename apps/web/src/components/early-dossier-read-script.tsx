"use client";

import { earlyDossierReadScript } from "../lib/early-dossier-read";

/**
 * Starts a dossier's first read from the server HTML, before hydration. It is
 * an async module because a classic inline script waits for every stylesheet
 * linked before it, which on a phone held the read back by half a second or
 * more (#838).
 *
 * The script runs only on a full page load: rendered on the client, after a
 * client navigation, it is `text/plain` and the page's own read goes out.
 */
export function EarlyDossierReadScript({ path }: Readonly<{ path: string }>) {
  return (
    <script
      type={typeof window === "undefined" ? "module" : "text/plain"}
      async
      suppressHydrationWarning
      dangerouslySetInnerHTML={{ __html: earlyDossierReadScript(path) }}
    />
  );
}
