import {
  attributeThrottlesTo,
  BLIZZARD_FAST_CALL_MS,
  bindThrottleScope,
  createMeasurementScope,
  createWorkTracker,
  databasePoolExhaustions,
  DB_POOL_EXHAUSTED_FIELD,
  type CallerLimiter,
  type CreateSearchResult,
  type MeasurementScope,
  type PublicReadAuthorizationResult,
  type WorkTracker,
  type WorkWindow
} from "@slashwho/application";
import {
  dossierStartResponseSchema,
  publicErrorHttpStatus,
  publicErrorMessages,
  safeApiErrorSchema,
  type PublicErrorCode,
  type ValidatedApplicantDossier
} from "@slashwho/contracts";
import { isDatabasePoolExhausted } from "@slashwho/database";
import type { CharacterKey } from "@slashwho/domain";
import { randomUUID, createHash } from "node:crypto";

import { parseCharacterRoute } from "../lib/character-route";
import { loadWebConfig } from "./config";
import {
  errorFields,
  type ErrorFields,
  type StructuredLogger
} from "@slashwho/application";
import { webLogger } from "./logger";
import { sharedRequestTimings, type RequestTimings } from "./request-timings";

/**
 * The discovery run a request started, joined or read, for its
 * `http_request` record alone (#885). Kept beside the scope because its
 * fields are numbers and closed literals, and an id is neither.
 */
const discoveryRuns = new WeakMap<MeasurementScope, string>();

/**
 * Puts a discovery run's id on the request's record, under the name the
 * worker's `discovery_run` uses. Pass the id of a run we stored, as read back
 * from it, and never one the caller sent.
 */
export function recordDiscoveryRun(
  scope: MeasurementScope,
  storedRunId: string
): void {
  discoveryRuns.set(scope, storedRunId);
}

/** What a press of search came to, as `dossier_start` records it (#885). */
export type StartResult = "job" | "joined" | "ready" | "refused" | "failed";

/**
 * Exhaustive over the service's results, so a new one does not compile until
 * it is named here. `failed` is ours or a provider's fault, `refused` an
 * answer about the request; `code` on the same record says which.
 */
export function startResultOf(result: CreateSearchResult): StartResult {
  switch (result.kind) {
    case "job":
      return result.joinedExistingRun ? "joined" : "job";
    case "character":
    case "group_ready":
      return "ready";
    case "not_found":
    case "rejected":
    case "invalid":
    case "unauthorized":
    case "client_ip_unavailable":
    case "rate_limited":
      return "refused";
    case "failed":
      return "failed";
  }
}

type RefusalOptions = {
  retryAfterSeconds?: number;
  /** Which caller allowance refused a 429. Logged, never sent. */
  limiter?: CallerLimiter;
};

/**
 * Why a response refused its request, for the `http_request` record alone
 * (#859). Kept beside the response rather than on it, so nothing here can
 * reach the visitor. Closed names and a duration only.
 */
type Refusal = Readonly<{
  code: PublicErrorCode;
  limiter?: CallerLimiter;
  retryAfterMs?: number;
}>;
const refusals = new WeakMap<Response, Refusal>();

/** Notes the cause of a refusal whose body is not `apiError`'s. */
export function withRefusal(
  response: Response,
  code: PublicErrorCode,
  options: RefusalOptions = {}
): Response {
  refusals.set(response, {
    code,
    ...(options.limiter === undefined ? {} : { limiter: options.limiter }),
    ...(options.retryAfterSeconds === undefined
      ? {}
      : { retryAfterMs: options.retryAfterSeconds * 1_000 })
  });
  return response;
}

export function apiError(
  code: PublicErrorCode,
  options: RefusalOptions = {}
): Response {
  const headers = new Headers({ "cache-control": "no-store" });
  if (options.retryAfterSeconds !== undefined) {
    headers.set("retry-after", String(options.retryAfterSeconds));
  }
  return withRefusal(
    Response.json(
      safeApiErrorSchema.parse({
        error: { code, message: publicErrorMessages[code] }
      }),
      { status: publicErrorHttpStatus[code], headers }
    ),
    code,
    options
  );
}

export function publicReadAuthorizationResponse(
  result: PublicReadAuthorizationResult
): Response | null {
  if (result.allowed) return null;
  if ("retryAfterSeconds" in result) {
    return apiError("rate_limited", {
      limiter: result.limiter,
      retryAfterSeconds: result.retryAfterSeconds
    });
  }
  return apiError(result.code);
}

/**
 * The character a route names, or the refusal that stops the request. A
 * route that redirects a non-canonical spelling passes `requireCanonical:
 * false` and checks `canonical` itself.
 */
export async function resolveCharacterRoute(
  context: { params: Promise<{ region: string; realm: string; name: string }> },
  options: { requireCanonical: boolean }
): Promise<{ key: CharacterKey; canonical: boolean } | { refusal: Response }> {
  let parsed: ReturnType<typeof parseCharacterRoute>;
  try {
    parsed = parseCharacterRoute(await context.params);
  } catch {
    return { refusal: apiError("invalid_character_url") };
  }
  if (options.requireCanonical && !parsed.canonical) {
    return { refusal: apiError("invalid_character_url") };
  }
  return parsed;
}

/** A response body validated against its public contract, never cached. */
export function jsonNoStore<T>(
  schema: { parse(value: unknown): T },
  value: unknown,
  init: ResponseInit = {}
): Response {
  const headers = new Headers(init.headers);
  headers.set("cache-control", "no-store");
  return Response.json(schema.parse(value), { ...init, headers });
}

/** What `http_request` records of a body, for a route that already knows. */
type BodyFacts = Readonly<{ count: number; bytes: number }>;
const bodyFacts = new WeakMap<Response, BodyFacts>();

/**
 * A dossier's response, never cached. The type proves it passed its contract,
 * so it is not validated again, and its character count and size are noted
 * here, so the body is not read back and parsed for them (#828).
 */
export function dossierResponse(
  dossier: ValidatedApplicantDossier,
  { connectionsPending }: Readonly<{ connectionsPending: boolean }>
): Response {
  // `undefined` leaves the field out of the JSON, for a page too old to know it.
  const body = JSON.stringify(
    connectionsPending ? dossier : { ...dossier, connectionsPending: undefined }
  );
  const response = new Response(body, {
    headers: {
      "cache-control": "no-store",
      "content-type": "application/json"
    }
  });
  bodyFacts.set(response, {
    count: dossier.characters.length,
    bytes: Buffer.byteLength(body, "utf8")
  });
  return response;
}

/**
 * Whether a page of this site is asking, rather than the bot or a script: the
 * browser itself sets `Sec-Fetch-Site`, and only the bot sends a key.
 */
export function askedByPage(headers: Headers): boolean {
  return (
    headers.get("sec-fetch-site") === "same-origin" &&
    headers.get("authorization") === null
  );
}

/** A content hash used as an ETag, quoted as the header requires. */
export function etagOf(value: unknown): string {
  return `"${createHash("sha256").update(JSON.stringify(value)).digest("hex")}"`;
}

/** Whether `If-None-Match` names this entity tag (or accepts any). */
export function ifNoneMatch(request: Request, etag: string): boolean {
  const header = request.headers.get("if-none-match");
  if (header === null) return false;
  return header
    .split(",")
    .map((value) => value.trim())
    .some((value) => value === "*" || value === etag);
}

/** A 304 carrying the tag, with no body. */
export function notModified(etag: string): Response {
  return new Response(null, {
    status: 304,
    headers: { etag, "cache-control": "no-store" }
  });
}

/**
 * The response to a search that did not settle on a character straight away:
 * a pollable job, a throttle, or a refusal. Each route decides for itself what
 * a settled character means.
 */
export function startResultResponse(
  result: Exclude<CreateSearchResult, { kind: "character" }>
): Response {
  if (result.kind === "group_ready")
    return jsonNoStore(dossierStartResponseSchema, { kind: "ready" });
  if (result.kind === "job") {
    return jsonNoStore(
      dossierStartResponseSchema,
      { kind: "job", jobId: result.jobId, status: result.status },
      {
        status: 202,
        headers: { location: `/api/dossiers/jobs/${result.jobId}` }
      }
    );
  }
  if (result.kind === "rate_limited") {
    return apiError("rate_limited", {
      limiter: result.limiter,
      retryAfterSeconds: result.retryAfterSeconds
    });
  }
  return apiError(result.code);
}

/** A failed request is written at warn, every other at info (#869). */
type HttpLogger = Pick<StructuredLogger, "info" | "warn">;

function publicResponseCount(body: string): number | undefined {
  let value: Record<string, unknown> | null;
  try {
    value = JSON.parse(body) as Record<string, unknown> | null;
  } catch {
    return undefined;
  }
  if (typeof value !== "object" || value === null) return undefined;
  const character = value.kind === "character" ? value.character : value;
  if (typeof character === "object" && character !== null) {
    const snapshot = (character as Record<string, unknown>).snapshot;
    if (typeof snapshot === "object" && snapshot !== null) {
      const count = (snapshot as Record<string, unknown>).characterCount;
      if (typeof count === "number") return count;
    }
  }
  if (Array.isArray(value.items)) return value.items.length;
  if (Array.isArray(value.characters)) return value.characters.length;
  return undefined;
}

/**
 * Reads a JSON response's body once and returns a fresh response carrying it,
 * so the count can be taken without `clone()`. Node's bundled undici registers
 * a clone's finaliser against the original's tee branch, so collecting a
 * discarded clone cancels the body the caller has yet to read.
 *
 * `bytes` is the body's uncompressed UTF-8 length (#863): 0 for no body, and
 * left out for a body that is not JSON, which is passed on unread. Every
 * wrapped route answers in JSON or with no body, so in practice every record
 * carries it.
 *
 * A response that came with its own facts is passed on unread.
 */
async function countedResponse(response: Response): Promise<{
  response: Response;
  count: number | undefined;
  bytes: number | undefined;
}> {
  const known = bodyFacts.get(response);
  if (known !== undefined) return { response, ...known };
  if (response.body === null) {
    return { response, count: undefined, bytes: 0 };
  }
  if (!response.headers.get("content-type")?.includes("application/json")) {
    return { response, count: undefined, bytes: undefined };
  }
  const body = await response.text();
  return {
    response: new Response(body, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers
    }),
    count: publicResponseCount(body),
    bytes: Buffer.byteLength(body, "utf8")
  };
}

/**
 * The scope's duration buckets as a `Server-Timing` value, led by the
 * request's own total. A bucket is a `time` prefix (its `${prefix}Ms` has a
 * matching `${prefix}Calls`) or an observed wait; the call names, counts and
 * flags in the same totals are left out, because the header reaches anyone who
 * can load the page and must carry durations alone.
 */
function serverTiming(
  totals: Readonly<Record<string, number | boolean | string>>,
  totalMs: number
): string {
  const entries = [`total;dur=${totalMs}`];
  for (const [field, value] of Object.entries(totals)) {
    if (typeof value !== "number" || !field.endsWith("Ms")) continue;
    const metric = field.slice(0, -2);
    if (`${metric}Calls` in totals || metric.endsWith("Wait")) {
      entries.push(`${metric};dur=${value}`);
    }
  }
  return entries.join(", ");
}

export type HttpRequestOptions = Readonly<{
  /**
   * Whether this response may carry `Server-Timing`. Only the dossier read
   * opts in, and it passes its configured gate: an exact server duration on
   * an account route would tell an active account from none, and on a
   * production read it shows the shared limiter's wait and cache warmth. Read
   * after the action, so a gate that cannot be read counts as off.
   */
  serverTiming?: () => boolean;
  /**
   * Whether the response is one read that must be whole or not sent (#819).
   * Some reads behind a dossier tolerate their own failure (a tier-search
   * listing falls back to none), so a pool checkout that timed out under one
   * of them would otherwise come back as a 200 missing that part. With this
   * set, any acquisition timeout the request counted fails the whole request.
   */
  wholeRead?: boolean;
  /**
   * The requests this one is counted among for `overlappingRequests`;
   * the process-wide tracker by default. Injectable for tests.
   */
  requests?: WorkTracker;
  /**
   * Whether the record carries what the request did to the process's memory
   * (#880). Only the dossier read, the largest one, opts in. On the record
   * only.
   */
  memory?: boolean;
  /**
   * Where the finished request's timings are counted for the hourly totals
   * (#867); the process-wide ones by default. Injectable for tests.
   */
  timings?: Pick<RequestTimings, "record">;
}>;

const sharedRequestsKey = Symbol.for("slashwho.web.httpRequests");

/**
 * Every request `withHttpRequest` wraps, process-wide. Next loads the proxy
 * with its own copy of this module, as it does the container's (#819), so
 * the tracker lives on `globalThis` and both copies count into one.
 */
export function sharedRequestTracker(target: object = globalThis): WorkTracker {
  const holder = target as Record<symbol, WorkTracker | undefined>;
  return (holder[sharedRequestsKey] ??= createWorkTracker());
}

/**
 * The process's CPU time, the main loop's busy share and busy time and its
 * longest hold-up over the request (#878), with the peak of other requests in
 * flight meanwhile. The figures are the process's: at 0 overlapping they are
 * this request's alone, above it an upper bound. On the record only.
 */
function requestUsage(window: WorkWindow) {
  const { overlapping, ...usage } = window.usage();
  return { ...usage, overlappingRequests: overlapping };
}

/**
 * Every database client was in use for the pool's whole acquisition timeout.
 * Transient, like a lock timeout, so the caller is told to retry shortly; the
 * closed code goes to the log, never the public body.
 */
const poolExhausted: ErrorFields = {
  errorName: "DatabasePoolExhaustedError",
  errorCode: "db_pool_exhausted"
};
function poolExhaustedResponse(): Response {
  return apiError("upstream_unavailable", { retryAfterSeconds: 5 });
}

function serverTimingAllowed(options: HttpRequestOptions): boolean {
  try {
    return options.serverTiming?.() === true;
  } catch {
    return false;
  }
}

export function withHttpRequest(
  endpoint: string,
  action: (scope: MeasurementScope, correlationId: string) => Promise<Response>,
  logger: HttpLogger = webLogger,
  clock: () => number = performance.now.bind(performance),
  options: HttpRequestOptions = {}
): Promise<Response> {
  return (options.requests ?? sharedRequestTracker()).track(
    (window) =>
      handleHttpRequest(endpoint, action, logger, clock, options, window),
    { memory: options.memory }
  );
}

async function handleHttpRequest(
  endpoint: string,
  action: (scope: MeasurementScope, correlationId: string) => Promise<Response>,
  logger: HttpLogger,
  clock: () => number,
  options: HttpRequestOptions,
  window: WorkWindow
): Promise<Response> {
  const correlationId = randomUUID();
  // The fast end of Blizzard's successful calls (#696), on the same threshold
  // as the worker's discovery runs, so the two can be compared.
  const scope = createMeasurementScope(clock, {
    fastCallThresholdMs: { blizzard: BLIZZARD_FAST_CALL_MS }
  });
  const startedAt = clock();
  let response: Response;
  let failure: ErrorFields | undefined;
  try {
    response = await attributeThrottlesTo({ correlationId }, () => {
      bindThrottleScope(scope);
      return action(scope, correlationId);
    });
  } catch (error) {
    failure = errorFields(error);
    if (isDatabasePoolExhausted(error)) {
      // A read shared with another request rejects here without this
      // request's own checkout having timed out, so count it at least once.
      if (databasePoolExhaustions(scope) === 0)
        scope.increment(DB_POOL_EXHAUSTED_FIELD);
      failure = poolExhausted;
    }
    const lockTimedOut =
      error !== null &&
      typeof error === "object" &&
      "code" in error &&
      error.code === "55P03";
    response =
      failure === poolExhausted
        ? poolExhaustedResponse()
        : lockTimedOut
          ? apiError("upstream_unavailable", { retryAfterSeconds: 5 })
          : apiError("search_failed");
  }
  if (
    failure === undefined &&
    options.wholeRead === true &&
    databasePoolExhaustions(scope) > 0
  ) {
    failure = poolExhausted;
    response = poolExhaustedResponse();
  }
  // Every response this wraps is private to its caller, so one that names no
  // caching policy gets the safe one rather than whatever a proxy assumes.
  if (!response.headers.has("cache-control")) {
    response.headers.set("cache-control", "no-store");
  }
  response.headers.set("x-request-id", correlationId);
  // Read now: the response is rebuilt once its body has been counted.
  let refusal = refusals.get(response);
  let count: number | undefined;
  let responseBytes: number | undefined;
  try {
    // Reading the body back is the request's own work, so it is timed as
    // part of `respond` (#687) before `Server-Timing` is written.
    const counted = response;
    ({
      response,
      count,
      bytes: responseBytes
    } = await scope.time("respond", () => countedResponse(counted)));
  } catch (error) {
    failure ??= errorFields(error);
    response = apiError("search_failed");
    refusal = refusals.get(response);
    response.headers.set("x-request-id", correlationId);
    // The fixed error body is what was sent instead, so it is what is sized.
    ({ response, bytes: responseBytes } = await countedResponse(response));
  }
  if (serverTimingAllowed(options)) {
    response.headers.set(
      "server-timing",
      serverTiming(scope.totals(), Math.max(0, Math.round(clock() - startedAt)))
    );
  }
  const runId = discoveryRuns.get(scope);
  const line = {
    event: "http_request",
    correlationId,
    endpoint,
    status: response.status,
    durationMs: Math.max(0, Math.round(clock() - startedAt)),
    ...scope.totals(),
    ...(runId === undefined ? {} : { runId }),
    ...refusal,
    ...(count === undefined ? {} : { count }),
    // On the record only: Server-Timing carries durations alone.
    ...(responseBytes === undefined ? {} : { responseBytes }),
    ...requestUsage(window),
    ...window.memory(),
    ...(failure ?? {})
  };
  if (failure === undefined) logger.info(line);
  else logger.warn(line);
  // In memory only: it is stored later, off the request path (#867).
  (options.timings ?? sharedRequestTimings()).record(line);
  return response;
}

/**
 * `withHttpRequest` for an endpoint that may send `Server-Timing` (#646),
 * gated by SERVER_TIMING_ENABLED, and records its memory (#880). Only the
 * dossier read uses it.
 */
export function withTimedHttpRequest(
  endpoint: string,
  action: (scope: MeasurementScope, correlationId: string) => Promise<Response>
): Promise<Response> {
  return withHttpRequest(endpoint, action, webLogger, undefined, {
    serverTiming: () => loadWebConfig().serverTimingEnabled === true,
    wholeRead: true,
    memory: true
  });
}
