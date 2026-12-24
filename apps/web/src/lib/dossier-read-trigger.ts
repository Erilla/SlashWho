/**
 * What made the page read a dossier (#863), sent by the client on each full
 * read so the server's `http_request` record can tell a poll from a first
 * read. The client is not trusted: the server logs a value only when it is
 * exactly one of these, and `readKind`, which the server decides, stays the
 * authoritative field.
 */
export const dossierReadTriggerHeader = "x-dossier-read";

export const dossierReadTriggers = [
  "first",
  "poll",
  "refresh",
  "research",
  "tier-search",
  "stale-detail"
] as const;

export type DossierReadTrigger = (typeof dossierReadTriggers)[number];

/** The header a read sends to say what triggered it. */
export function dossierReadHeaders(
  trigger: DossierReadTrigger
): Record<string, string> {
  return { [dossierReadTriggerHeader]: trigger };
}

/**
 * The trigger a request names, or undefined for anything that is not exactly
 * one of the closed set: absent, unknown, padded, differently cased or
 * oversized values are all dropped, and never logged raw.
 */
export function parseDossierReadTrigger(
  headers: Headers
): DossierReadTrigger | undefined {
  const value = headers.get(dossierReadTriggerHeader);
  return dossierReadTriggers.find((trigger) => trigger === value);
}
