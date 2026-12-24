import {
  applicantDossierSchema,
  dossierBossEvidenceSchema,
  type ApplicantDossier,
  type DossierBossEvidence
} from "@slashwho/contracts";
import { dirname } from "node:path";

const emailAddress = /^[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}$/i;

export function redactDemoUploaderEmails(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactDemoUploaderEmails);
  if (typeof value !== "object" || value === null) return value;

  return Object.fromEntries(
    Object.entries(value).map(([key, nested]) => [
      key,
      key === "uploader" &&
      typeof nested === "string" &&
      emailAddress.test(nested.trim())
        ? null
        : redactDemoUploaderEmails(nested)
    ])
  );
}

type CaptureDependencies = Readonly<{
  fetch: typeof fetch;
  mkdir: typeof import("node:fs/promises").mkdir;
  writeFile: typeof import("node:fs/promises").writeFile;
}>;

/** Evidence published mid-capture makes the dossier stale, so it starts again. */
const ATTEMPTS = 3;

/** A response held to its contract, or null when it answers for an old version. */
async function read<T>(
  source: URL,
  schema: {
    safeParse(
      value: unknown
    ): { success: true; data: T } | { success: false; data?: undefined };
  },
  fetchSource: typeof fetch
): Promise<T | null> {
  const response = await fetchSource(source, { cache: "no-store" });
  const body = (await response.json().catch(() => null)) as {
    error?: { code?: unknown };
  } | null;
  if (response.status === 409 && body?.error?.code === "dossier_version_stale")
    return null;
  if (!response.ok) {
    throw new Error(`demo_dossier_request_failed_${response.status}`);
  }
  const parsed = schema.safeParse(redactDemoUploaderEmails(body));
  if (!parsed.success) {
    throw new Error("demo_dossier_response_unexpected");
  }
  return parsed.data;
}

type DemoBossEvidence = Record<string, Record<string, DossierBossEvidence>>;

/** Every boss's evidence panel by raid and then boss, one request at a time. */
async function readBossEvidence(
  source: URL,
  dossier: ApplicantDossier,
  fetchSource: typeof fetch
): Promise<DemoBossEvidence | null> {
  const evidence: DemoBossEvidence = {};
  for (const { raidId, bosses } of dossier.raids)
    for (const { bossId, state } of bosses) {
      if (state !== "kill" && state !== "wipe") continue;
      const url = new URL(
        `${source.pathname}/raids/${encodeURIComponent(raidId)}/bosses/${encodeURIComponent(bossId)}`,
        source
      );
      url.searchParams.set("version", dossier.publishedVersion);
      const detail = await read(url, dossierBossEvidenceSchema, fetchSource);
      if (!detail) return null;
      (evidence[raidId] ??= {})[bossId] = detail;
    }
  return evidence;
}

export async function captureDemoDossier(
  source: URL,
  outputs: Readonly<{ dossier: string; evidence: string }>,
  dependencies: CaptureDependencies
): Promise<ApplicantDossier> {
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    const dossier = await read(
      source,
      applicantDossierSchema,
      dependencies.fetch
    );
    if (!dossier) continue;
    const evidence = await readBossEvidence(
      source,
      dossier,
      dependencies.fetch
    );
    if (!evidence) continue;
    // Minified: `/demo` serialises the whole capture into every page load.
    for (const [output, value] of [
      [outputs.dossier, dossier],
      [outputs.evidence, evidence]
    ] as const) {
      await dependencies.mkdir(dirname(output), { recursive: true });
      await dependencies.writeFile(
        output,
        `${JSON.stringify(value)}\n`,
        "utf8"
      );
    }
    return dossier;
  }
  throw new Error("demo_dossier_kept_changing");
}
