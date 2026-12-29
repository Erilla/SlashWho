"use client";

import { topStallMs, unstartedPageScript } from "../lib/page-stall";

/**
 * Watches for a page cut off before its own code could start. It goes ahead of
 * the loading view, so that whoever can see that view has this too. Like
 * `EarlyDossierReadScript`, it is an async module so that no stylesheet holds
 * it back, and `text/plain` after a client navigation, when it has no use.
 */
export function UnstartedPageScript() {
  return (
    <script
      type={typeof window === "undefined" ? "module" : "text/plain"}
      async
      suppressHydrationWarning
      dangerouslySetInnerHTML={{
        __html: unstartedPageScript(
          topStallMs,
          "The dossier could not be loaded. Please check your connection."
        )
      }}
    />
  );
}
