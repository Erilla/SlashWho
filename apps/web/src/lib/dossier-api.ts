import type { CharacterKey } from "@slashwho/domain/character-key";

import { credentialHeadersForRequest } from "./api-credentials";
import type { DossierLoadEndpoint } from "./dossier-load-fields";
import { reportDossierRead } from "./dossier-load-view";
import { characterPathSegments } from "./dossier-path";

export type DossierRequestInit = Omit<RequestInit, "headers"> & {
  headers?: Record<string, string>;
};

/** The route that starts research for a character URL. */
export const dossierStartApiPath = "/api/dossiers";

/**
 * A character's dossier API route, or one of its sub-routes. Every segment is
 * encoded, the character's and the caller's alike, so no call site decides for
 * itself which parts of a key need it.
 */
export function dossierApiPath(
  key: CharacterKey,
  ...subPath: readonly string[]
): string {
  return [
    "/api/dossiers",
    characterPathSegments(key),
    ...subPath.map(encodeURIComponent)
  ].join("/");
}

export function dossierJobApiPath(jobId: string): string {
  return `/api/dossiers/jobs/${encodeURIComponent(jobId)}`;
}

/**
 * Where a dossier's evidence runs have got to (#690), and with `tierSearch`
 * which of its searches are waiting for the hourly allowance (#853).
 */
export function evidenceRunsApiPath(
  ids: readonly string[],
  tierSearch = false
): string {
  return `/api/dossiers/evidence-runs?ids=${ids.map(encodeURIComponent).join(",")}${tierSearch ? "&search=1" : ""}`;
}

/**
 * Fetch a dossier API route with the visitor's saved credentials attached.
 * The dossier read, refresh and tier search routes resolve credential
 * overrides and otherwise fall back to the shared server credentials, so every
 * dossier call goes through here rather than each call site remembering them.
 */
export async function dossierFetch(
  path: string,
  init: DossierRequestInit = {}
): Promise<Response> {
  return fetch(path, {
    ...init,
    headers: { ...init.headers, ...(await credentialHeadersForRequest()) }
  });
}

export type DossierSchema<T> = {
  safeParse(
    value: unknown
  ): { success: true; data: T } | { success: false; data?: undefined };
};

/**
 * What a dossier API call answered. `refused` is any non-2xx status, with the
 * body kept for its error; `unexpected` is a 2xx whose body the schema
 * rejected, which callers report rather than render.
 */
export type DossierApiResult<T> =
  | Readonly<{ kind: "ok"; response: Response; data: T }>
  | Readonly<{ kind: "refused"; response: Response; body: unknown }>
  | Readonly<{ kind: "unexpected"; response: Response }>;

export type DossierReadOptions = Readonly<{
  /** Statuses parsed as a success is, for a refusal with the schema's body. */
  answers?: readonly number[];
  /** The request's name in the page's load report (#795); absent, unreported. */
  endpoint?: DossierLoadEndpoint;
}>;

/**
 * `dossierFetch`, then the body parsed against `schema`. It throws only when
 * the request itself does, an abort included, so a caller handles every
 * answer the server gave in one place.
 */
export function fetchDossierApi<T>(
  path: string,
  schema: DossierSchema<T>,
  init: DossierRequestInit = {},
  options: DossierReadOptions = {}
): Promise<DossierApiResult<T>> {
  return parseDossierResponse(dossierFetch(path, init), schema, options);
}

/**
 * A dossier API response read as `fetchDossierApi` reads its own. Every dossier
 * request passes through here, so this is where the page's load report learns
 * how each one ended and what reading its body cost.
 */
export async function parseDossierResponse<T>(
  request: Promise<Response>,
  schema: DossierSchema<T>,
  { answers = [], endpoint }: DossierReadOptions = {}
): Promise<DossierApiResult<T>> {
  const report = reportDossierRead(endpoint);
  let response: Response;
  try {
    response = await request;
  } catch (error) {
    report.failed("network", error);
    throw error;
  }
  // Text first, so that parsing is timed apart from the download.
  let text: string | null = null;
  try {
    text = await response.text();
  } catch (error) {
    report.failed("network", error);
  }
  const startedAt = performance.now();
  let body: unknown = null;
  try {
    if (text !== null) body = JSON.parse(text);
  } catch {
    // Not JSON: the schema, or the caller reading the refusal, says so.
  }
  if (!response.ok && !answers.includes(response.status)) {
    // 409 tells the page to do something else first, such as research.
    if (text !== null && response.status !== 409) report.failed("refused");
    return { kind: "refused", response, body };
  }
  const parsedAt = performance.now();
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    if (text !== null) report.failed("unexpected");
    return { kind: "unexpected", response };
  }
  report.read(
    text?.length ?? 0,
    parsedAt - startedAt,
    performance.now() - parsedAt
  );
  return { kind: "ok", response, data: parsed.data };
}
