import { bossEvidence, captureId, evidenceBosses } from "../../../../capture";

/**
 * One boss's part of the frozen `/demo` capture, written out as a file when
 * the app is built. Any other address is a 404: nothing is read on request.
 *
 * Only this may be cached. A live dossier's evidence is always `no-store`.
 */
export const dynamic = "force-static";
export const dynamicParams = false;

export function generateStaticParams() {
  return evidenceBosses.map((boss) => ({ capture: captureId, ...boss }));
}

export async function GET(
  _request: Request,
  context: {
    params: Promise<{ capture: string; raidId: string; bossId: string }>;
  }
): Promise<Response> {
  const { capture, raidId, bossId } = await context.params;
  const evidence = capture === captureId ? bossEvidence(raidId, bossId) : null;
  if (!evidence) return new Response(null, { status: 404 });
  return Response.json(evidence, {
    headers: { "cache-control": "public, max-age=31536000, immutable" }
  });
}
