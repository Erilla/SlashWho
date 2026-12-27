/**
 * PROTOTYPE (#1030): one production build, served by three processes that
 * differ only in PROTOTYPE_SERVER_DOSSIER, over one seeded local database and
 * the e2e fakes. No live provider can be reached. Prints `STACK_READY` and
 * stays up until it is stopped.
 *
 *   corepack pnpm exec tsx tests/profile/prototype-1030/stack.mts
 */
import { PostgreSqlContainer } from "@testcontainers/postgresql";
import { spawn, spawnSync } from "node:child_process";
import { createWriteStream, cpSync, mkdirSync } from "node:fs";
import http from "node:http";
import { join } from "node:path";
import { createGzip } from "node:zlib";

import { postgresImage, tuneForTests } from "../../support/postgres-image";
import { startFakeBlizzard } from "../../e2e/support/fake-blizzard";
import { startFakeRaiderIo } from "../../e2e/support/fake-raiderio";
import { startFakeWarcraftLogs } from "../../e2e/support/fake-warcraftlogs";
import {
  startLatencyProxy,
  throughProxy
} from "../../e2e/support/latency-proxy";
import {
  seedCharacterEvidence,
  seedSnapshot,
  seedSyntheticEvidence
} from "../../e2e/support/seed";
import { servers } from "./servers";

const root = process.cwd();
const web = join(root, "apps/web");
const standalone = join(web, ".next/standalone/apps/web");
cpSync(join(web, ".next/static"), join(standalone, ".next/static"), {
  recursive: true
});
cpSync(join(web, "public"), join(standalone, "public"), { recursive: true });
mkdirSync("e2e-logs", { recursive: true });

const postgres = await tuneForTests(
  new PostgreSqlContainer(postgresImage)
    .withDatabase("prototype")
    .withUsername("slashwho")
    .withPassword("slashwho")
).start();
const [raiderio, blizzard, warcraftLogs] = await Promise.all([
  startFakeRaiderIo(),
  startFakeBlizzard(),
  startFakeWarcraftLogs()
]);
const databaseUrl = postgres.getConnectionUri();
process.env.E2E_DATABASE_URL = databaseUrl;

// DB_RTT_MS puts that round trip on every web-server database call, to see
// what a slower read does to the comparison.
const rtt = Number(process.env.DB_RTT_MS ?? 0);
const proxy = rtt
  ? await startLatencyProxy({
      target: { host: postgres.getHost(), port: postgres.getPort() },
      roundTripMs: rtt
    })
  : undefined;

const environment: NodeJS.ProcessEnv = {
  ...process.env,
  NODE_ENV: "production",
  SLASHWHO_MIGRATIONS_FOLDER: join(root, "packages/database/drizzle"),
  DATABASE_URL: databaseUrl,
  BOT_API_KEY: "e2e-bot-key-that-is-longer-than-32-characters",
  RATE_LIMIT_HASH_SECRET: "e2e-rate-secret-that-is-longer-than-32-characters",
  OPERATOR_ORIGIN: "https://prototype.example.test",
  OPERATOR_SESSION_HASH_SECRET:
    "e2e-operator-session-secret-that-is-longer-than-32-characters",
  ANONYMOUS_SEARCHES_PER_HOUR: "100000",
  PUBLIC_READS_PER_MINUTE: "100000",
  SERVER_TIMING_ENABLED: "true",
  FRESHNESS_HOURS: "24",
  DISCOVERY_REQUEST_CAP: "12",
  RAIDER_IO_BASE_URL: raiderio.baseUrl,
  BLIZZARD_CLIENT_ID: "e2e-blizzard-client-id",
  BLIZZARD_CLIENT_SECRET: "e2e-blizzard-client-secret",
  BLIZZARD_SWEEP_REQUEST_CAP: "12",
  BLIZZARD_BASE_URL: blizzard.baseUrl,
  WARCRAFT_LOGS_CLIENT_ID: "e2e-warcraft-logs-client-id",
  WARCRAFT_LOGS_CLIENT_SECRET: "e2e-warcraft-logs-client-secret",
  WARCRAFT_LOGS_BASE_URL: warcraftLogs.baseUrl,
  EVIDENCE_JOB_CREDENTIAL_ENCRYPTION_KEY: "a".repeat(64),
  ACCOUNT_CREDENTIAL_ENCRYPTION_KEY: "b".repeat(64)
};
const migrated = spawnSync(
  "corepack",
  ["pnpm", "exec", "tsx", "tests/e2e/support/migrate.ts"],
  { env: environment, stdio: "inherit" }
);
if (migrated.status !== 0) throw new Error("migrate_failed");

const key = (name: string) =>
  ({ region: "eu", realm: "silvermoon", name }) as const;
async function seed(
  name: string,
  size: number,
  evidence: (character: ReturnType<typeof key>, index: number) => Promise<void>
) {
  const characters = Array.from({ length: size }, (_, index) =>
    key(index === 0 ? name : `${name}alt${String.fromCharCode(96 + index)}`)
  );
  await seedSnapshot({
    key: characters[0]!,
    displayName: name,
    refreshedAt: new Date(),
    characters: characters.map((character) => ({
      key: character,
      displayName: character.name[0]!.toUpperCase() + character.name.slice(1),
      className: "Mage",
      level: 80
    }))
  });
  for (const [index, character] of characters.entries())
    await evidence(character, index);
}
await seed("protosmall", 3, (character) =>
  seedCharacterEvidence(character, { withSecondRaid: true })
);
// 14 characters whose kills reach all 29 catalogued raids, sized to give about
// as much HTML as the large dossier in the comment this answers.
await seed("protolarge", 14, (character) =>
  seedSyntheticEvidence(character, {
    kills: Number(process.env.LARGE_KILLS ?? 32),
    killsPerBoss: 1,
    varied: true,
    bossStride: 7,
    wipes: 161,
    tierBests: 2,
    cuttingEdges: 18,
    raiderIoFirstKills: 8,
    rosterMembers: 96
  })
);
// The largest production volume measured (#787), for the server's sake.
await seed("protohuge", 14, (character, index) =>
  seedSyntheticEvidence(character, {
    varied: true,
    kills: 243 + (index < 4 ? 1 : 0),
    wipes: 1_033 + (index < 2 ? 1 : 0),
    tierBests: 7,
    cuttingEdges: 18,
    raiderIoFirstKills: 24 + (index < 4 ? 1 : 0),
    rosterMembers: 292 + (index < 12 ? 1 : 0)
  })
);

const children = [
  spawn("corepack", ["pnpm", "--filter", "@slashwho/worker", "dev"], {
    env: { ...environment, PORT: "4190" },
    stdio: ["ignore", "pipe", "pipe"]
  }),
  ...servers.map(({ mode, port, probePort }) =>
    spawn(process.execPath, [join(standalone, "server.js")], {
      env: {
        ...environment,
        DATABASE_URL: proxy ? throughProxy(databaseUrl, proxy) : databaseUrl,
        HOSTNAME: "0.0.0.0",
        PORT: `${port + 200}`,
        PROBE_PORT: `${probePort}`,
        PROTOTYPE_SERVER_DOSSIER: mode,
        // The heap cap is Dockerfile.web's.
        NODE_OPTIONS: `--max-old-space-size=1024 --expose-gc --require ${join(root, "tests/profile/prototype-1030/probe.cjs")}`
      },
      stdio: ["ignore", "pipe", "pipe"]
    })
  )
];
children.forEach((child, index) => {
  const log = createWriteStream(
    `e2e-logs/prototype-${index === 0 ? "worker" : servers[index - 1]!.mode}.log`
  );
  child.stdout!.pipe(log);
  child.stderr!.pipe(log);
});
// Production compresses the API's JSON in front of the web service, which
// itself compresses only its pages. This stands in for that, so neither
// version is charged for a transfer no visitor makes.
for (const { port } of servers) {
  http
    .createServer((request, response) => {
      const upstream = http.request(
        {
          host: "127.0.0.1",
          port: port + 200,
          path: request.url,
          method: request.method,
          headers: request.headers
        },
        (answer) => {
          const compress =
            answer.headers["content-type"]?.startsWith("application/json") &&
            !answer.headers["content-encoding"] &&
            /gzip/.test(`${request.headers["accept-encoding"]}`);
          if (!compress) {
            response.writeHead(answer.statusCode!, answer.headers);
            answer.pipe(response);
            return;
          }
          const headers = { ...answer.headers, "content-encoding": "gzip" };
          delete headers["content-length"];
          response.writeHead(answer.statusCode!, headers);
          answer.pipe(createGzip()).pipe(response);
        }
      );
      upstream.on("error", () => response.destroy());
      response.on("close", () => upstream.destroy());
      request.pipe(upstream);
    })
    .listen(port, "127.0.0.1");
}
for (const { port } of servers) {
  for (let attempt = 0; ; attempt += 1) {
    const ready = await fetch(`http://127.0.0.1:${port}/ready`).catch(
      () => null
    );
    if (ready?.ok) break;
    if (attempt > 60) throw new Error(`not_ready_${port}`);
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}
console.log("STACK_READY");

for (const signal of ["SIGTERM", "SIGINT"] as const)
  process.once(signal, () => {
    for (const child of children) child.kill("SIGTERM");
    void postgres.stop().finally(() => process.exit(0));
  });
