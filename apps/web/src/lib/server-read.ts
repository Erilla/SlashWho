import type { ApplicantDossier } from "@slashwho/contracts";

/**
 * Says only that this browser has saved provider keys, never what they are,
 * so the server leaves those visitors to the browser's own read (#1068).
 */
export const savedKeysCookie = "slashwho-browser-keys";

/** The dossier API route's own answer, as the page's render received it. */
export type ServerRead = Readonly<{
  status: number;
  body: string;
  retryAfter: string | null;
}>;

/** What a finished dossier shows ahead of its raids. */
export type DossierTop = Readonly<{
  dossier: ApplicantDossier;
  /**
   * The server's clock as it rendered the top. The browser's first render uses
   * it too, so text such as "2 minutes ago" cannot differ between them.
   */
  renderedAt: number;
}>;

/** Where the page notes when the top came on show, for its load report. */
export const topShownSlot = "__slashwhoTopShown";
