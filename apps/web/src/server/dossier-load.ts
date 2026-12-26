import {
  dossierCharacterBuckets,
  dossierLoadCounts,
  dossierLoadFailures,
  dossierLoadFlags,
  dossierLoadStarts,
  dossierLoadTimings,
  dossierSizeBuckets
} from "../lib/dossier-load-fields";
import {
  DOSSIER_LOAD_MAX_COUNT,
  DOSSIER_LOAD_MAX_MS
} from "../lib/dossier-load-limits";

/** The largest body read. A report with every field at its limit fits. */
export const DOSSIER_LOAD_MAX_BODY_BYTES = 2_048;

/** Far beyond any real layout shift score. */
export const DOSSIER_LOAD_MAX_CLS = 100;

type LoggedValue = number | boolean | string;

/** A known field's value as it may be logged, or null to refuse the report. */
type Check = (value: unknown) => LoggedValue | null;

const number =
  (max: number, round: (value: number) => number): Check =>
  (value) =>
    typeof value === "number" && value >= 0 && value <= max
      ? round(value)
      : null;
const literal =
  (known: readonly string[]): Check =>
  (value) =>
    known.find((name) => name === value) ?? null;

const milliseconds = number(DOSSIER_LOAD_MAX_MS, Math.round);
const wholeCount: Check = (value) =>
  Number.isInteger(value)
    ? number(DOSSIER_LOAD_MAX_COUNT, Number)(value)
    : null;
const flag: Check = (value) => (typeof value === "boolean" ? value : null);

const checks: ReadonlyMap<string, Check> = new Map<string, Check>([
  ["viewStart", literal(dossierLoadStarts)],
  ["sizeBucket", literal(dossierSizeBuckets)],
  ["characterBucket", literal(dossierCharacterBuckets)],
  [
    "cls",
    number(DOSSIER_LOAD_MAX_CLS, (value) => Math.round(value * 1_000) / 1_000)
  ],
  ...dossierLoadTimings.map((name) => [name, milliseconds] as const),
  ...dossierLoadFlags.map((name) => [name, flag] as const),
  ...dossierLoadCounts.map((name) => [name, wholeCount] as const),
  ...dossierLoadFailures.map((name) => [name, wholeCount] as const)
]);

/**
 * The loggable fields of an untrusted report, or null. Built by looking up
 * each known name, so a field that is not known is left behind unread. A known
 * field of the wrong type or range refuses the whole report, because nothing
 * the page sends looks like that. An absent field stays absent: not measured
 * is never 0.
 */
export function parseDossierLoad(
  value: unknown
): Readonly<Record<string, LoggedValue>> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return null;
  const sent = value as Record<string, unknown>;
  const load: Record<string, LoggedValue> = {};
  for (const [name, check] of checks) {
    if (!Object.hasOwn(sent, name)) continue;
    const checked = check(sent[name]);
    if (checked === null) return null;
    load[name] = checked;
  }
  if (load.viewStart === undefined) return null;
  load.failures = dossierLoadFailures.reduce(
    (sum, name) => sum + Number(load[name] ?? 0),
    0
  );
  return load;
}

/**
 * A request's body as text, or null once it passes `maxBytes`. Read in pieces
 * and dropped there, so a body that declares no length, or a false one, is
 * never held whole.
 */
export async function readBoundedText(
  request: Request,
  maxBytes: number
): Promise<string | null> {
  if (Number(request.headers.get("content-length") ?? 0) > maxBytes)
    return null;
  const reader = request.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(chunks).toString("utf8");
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  } catch {
    // The caller went away part-way: there is no body, and no fault of ours.
    return "";
  }
}
