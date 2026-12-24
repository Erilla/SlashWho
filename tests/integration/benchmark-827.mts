// Copied into tests/integration of each tree. Invented rows only, no provider.
import { gzipSync } from "node:zlib";
import { PerformanceObserver } from "node:perf_hooks";
import pg from "pg";
import {
  applicationConfigSchema,
  createApplicantDossierService
} from "../../packages/application/src";
import { applicantDossierSchema } from "../../packages/contracts/src";
import { syntheticEvidence } from "../e2e/support/synthetic-evidence";
import { observation, startRepositoryDatabase } from "./repository-fixtures";

let queries = 0;
const query = pg.Client.prototype.query as (...args: unknown[]) => unknown;
pg.Client.prototype.query = function (this: unknown, ...args: unknown[]) {
  queries++;
  return query.apply(this, args);
} as never;

let collections = 0;
const observer = new PerformanceObserver((list) => { collections += list.getEntries().length; });
observer.observe({ entryTypes: ["gc"] });
const gc = (globalThis as unknown as { gc: () => void }).gc;
const median = (v: number[]) => v.toSorted((a, b) => a - b)[Math.floor(v.length / 2)]!;
const round = (v: number) => Math.round(v * 10) / 10;
const mb = (v: number) => round(v / 1048576);
const key = (name: string) => ({ region: "eu" as const, realm: "silvermoon", name });
const names = [..."abcdefghijklmn"].map((letter) => `bench${letter}`);
const { pool, stop, repositories } = await startRepositoryDatabase();
try {
  const root = key(names[0]!);
  const run = await repositories.runs.createOrReuse(root, "anonymous");
  await repositories.runs.markRunning(run.id);
  await repositories.snapshots.create({
    runId: run.id, rootKey: root, state: "complete", limitationCode: null, refreshedAt: new Date(),
    characters: names.map((name, i) => observation(key(name), name, ...(i ? ["claimed" as const] : [])))
  });
  const written = await repositories.characterConnections!.writeObservations({
    runId: run.id, observerKey: root,
    families: [{ family: "raiderio", decision: "replaced", reason: "raiderio_complete", sweepReservationId: null,
      observed: names.slice(1).map((name) => ({ key: key(name), source: "claimed" as const })) }]
  });
  await repositories.characterConnections!.recomputeGroupsOf(written.changedCharacterIds);
  for (const [index, name] of names.entries()) {
    const now = new Date();
    const reserved = await repositories.evidence.reserve({ origin: "dossier_read", key: key(name), at: now, freshnessCutoff: new Date(now.valueOf() - 60_000) });
    if (reserved.kind !== "reserved") throw new Error("not_reserved");
    const phase = { id: "blizzard_achievements", limitationCode: null } as const;
    await repositories.evidence.seedPhases!(reserved.run.id, [{ ...phase, ordinal: 0 }]);
    await repositories.evidence.recordPhaseTransitions!(reserved.run.id, [
      { ...phase, state: "active", startedAt: now, completedAt: null },
      { ...phase, state: "completed", startedAt: now, completedAt: now }
    ]);
    const { raiderIoLoggedEncounters, ...rows } = syntheticEvidence(name, {
      kills: 243 + (index < 4 ? 1 : 0), wipes: 1_033 + (index < 2 ? 1 : 0), tierBests: 7, cuttingEdges: 18,
      raiderIoFirstKills: 24 + (index < 4 ? 1 : 0), rosterMembers: 292 + (index < 12 ? 1 : 0)
    });
    await repositories.evidence.saveRaiderIoLoggedEncounters!(raiderIoLoggedEncounters!, now);
    await repositories.evidence.publish(reserved.run.id, { state: "complete", limitationCode: null, parseLimitationCode: null, completedAt: now, ...rows });
  }
  await pool.query("ANALYZE");
  const refuse = (): never => { throw new Error("unexpected_provider_call"); };
  const service = createApplicantDossierService({
    repositories,
    search: { create: refuse, scheduleConnectedCharacterSweep: () => Promise.resolve() } as never,
    queue: { enqueueCharacterEvidence: refuse, promoteCharacterEvidence: refuse, enqueueGroupRejoinNotice: () => Promise.resolve() } as never,
    blizzard: { getCompletedAchievements: refuse } as never,
    raiderio: { getCharacter: refuse, getMythicBossRankings: refuse } as never,
    config: applicationConfigSchema.parse({ BOT_API_KEY: "b".repeat(32), RATE_LIMIT_HASH_SECRET: "r".repeat(32) }),
    evidenceJobCredentialEncryptionKey: Buffer.alloc(32, "a")
  });
  const readBody = async () => {
    const result = await service.read(root);
    if (result.kind !== "ready") throw new Error(`read_${result.kind}`);
    return { dossier: result.dossier, body: JSON.stringify(result.dossier) };
  };
  for (let i = 0; i < 5; i++) await readBody();
  const ms: number[] = [], allocated: number[] = [], held: number[] = [], client: number[] = [];
  let body = "", mainQueries = 0;
  for (let i = 0; i < 15; i++) {
    gc();
    await new Promise((resolve) => setTimeout(resolve, 5));
    const seen = collections;
    const before = process.memoryUsage().heapUsed;
    queries = 0;
    await new Promise((resolve) => setImmediate(resolve));
    observer.takeRecords();
    const started = performance.now();
    const answer = await readBody();
    ms.push(performance.now() - started);
    mainQueries = queries;
    await new Promise((resolve) => setImmediate(resolve));
    collections += observer.takeRecords().length;
    // The young generation is set larger than a read, so nothing is collected
    // during it and this is what it allocated.
    if (collections !== seen) console.log("collected during read", i);
    allocated.push(process.memoryUsage().heapUsed - before);
    gc();
    held.push(process.memoryUsage().heapUsed - before);
    body = answer.body;
    if (answer.dossier.characters.length !== names.length) throw new Error("characters_missing");
  }
  for (let i = 0; i < 20; i++) {
    const started = performance.now();
    applicantDossierSchema.parse(JSON.parse(body));
    if (i >= 5) client.push(performance.now() - started);
  }
  const report: Record<string, unknown> = {
    bodyBytes: Buffer.byteLength(body), gzipBytes: gzipSync(body).length, mainQueries,
    readMs: round(median(ms)), allocatedMB: mb(median(allocated)), heldMB: mb(median(held)), clientParseMs: round(median(client))
  };
  if ("readBossEvidence" in service) {
    const dossier = JSON.parse(body) as { publishedVersion: string; raids: { raidId: string; bosses: { bossId: string; state: string }[] }[] };
    const bosses = dossier.raids.flatMap((raid) => raid.bosses.filter(({ state }) => state === "kill" || state === "wipe").map(({ bossId }) => ({ raidId: raid.raidId, bossId })));
    const read = (service as unknown as { readBossEvidence: (...a: unknown[]) => Promise<{ kind: string; evidence: unknown }> }).readBossEvidence;
    const detail: { ms: number; bytes: number; queries: number; allocated: number }[] = [];
    for (let pass = 0; pass < 2; pass++)
      for (const boss of bosses) {
        gc();
        const before = process.memoryUsage().heapUsed;
        queries = 0;
        const started = performance.now();
        const result = await read(root, boss, dossier.publishedVersion);
        const text = JSON.stringify(result.evidence);
        const took = performance.now() - started;
        if (result.kind !== "ready") throw new Error(`detail_${result.kind}`);
        if (pass) detail.push({ ms: took, bytes: Buffer.byteLength(text), queries, allocated: process.memoryUsage().heapUsed - before });
      }
    const of = (field: keyof (typeof detail)[number]) => detail.map((entry) => entry[field]);
    report.detail = { bosses: detail.length, medianMs: round(median(of("ms"))), maxMs: round(Math.max(...of("ms"))),
      medianBytes: median(of("bytes")), maxBytes: Math.max(...of("bytes")), queries: [Math.min(...of("queries")), Math.max(...of("queries"))], medianAllocatedMB: mb(median(of("allocated"))) };
  }
  console.log(JSON.stringify(report, null, 2));
} finally {
  await stop();
}
