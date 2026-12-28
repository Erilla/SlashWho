import {
  PostgreSqlContainer,
  type StartedPostgreSqlContainer
} from "@testcontainers/postgresql";
import { spawn, type ChildProcess } from "node:child_process";
import { createWriteStream, mkdirSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { join } from "node:path";
import process from "node:process";

import { startFakeBlizzard } from "./fake-blizzard";
import { startFakeRaiderIo } from "./fake-raiderio";
import { startFakeWarcraftLogs } from "./fake-warcraftlogs";
import {
  parseRoundTripMs,
  startLatencyProxy,
  throughProxy,
  type LatencyProxy
} from "./latency-proxy";
import { releasePortPair } from "./port-reservation";
import { webBuildFreshness } from "./web-build";
import { postgresImage, tuneForTests } from "../../support/postgres-image";

const webPort = Number(process.env.SLASHWHO_E2E_WEB_PORT);
const workerPort = Number(process.env.SLASHWHO_E2E_WORKER_PORT);
if (!Number.isSafeInteger(webPort) || !Number.isSafeInteger(workerPort)) {
  throw new Error("e2e_port_unavailable");
}
const webBaseUrl = `http://127.0.0.1:${webPort}`;
const workerBaseUrl = `http://127.0.0.1:${workerPort}`;

/**
 * Where the worker's and the web server's whole output is kept for the run.
 * The in-memory tail below surfaces only when a server fails to start, so a
 * test failing against running servers left no record of what they did; CI
 * uploads this directory when a shard fails.
 */
const serverLogDirectory = "e2e-logs";

type ManagedProcess = Readonly<{
  child: ChildProcess;
  output(): string;
}>;

function startPnpm(
  args: string[],
  environment: NodeJS.ProcessEnv,
  /** Keeps the process's whole output in `serverLogDirectory` under this name. */
  logName?: string
): ManagedProcess {
  const windows = process.platform === "win32";
  const child = windows
    ? spawn("cmd.exe", ["/d", "/s", "/c", "corepack", "pnpm", ...args], {
        cwd: process.cwd(),
        env: environment,
        stdio: ["ignore", "pipe", "pipe"]
      })
    : spawn("corepack", ["pnpm", ...args], {
        cwd: process.cwd(),
        env: environment,
        stdio: ["ignore", "pipe", "pipe"]
      });
  let output = "";
  let log: ReturnType<typeof createWriteStream> | undefined;
  if (logName) {
    mkdirSync(serverLogDirectory, { recursive: true });
    log = createWriteStream(join(serverLogDirectory, `${logName}.log`));
    child.once("exit", () => log?.end());
  }
  const collect = (chunk: Buffer) => {
    log?.write(chunk);
    output = `${output}${chunk.toString("utf8")}`.slice(-16_384);
  };
  child.stdout?.on("data", collect);
  child.stderr?.on("data", collect);
  return { child, output: () => output };
}

async function waitForSuccessfulExit(
  processHandle: ManagedProcess
): Promise<void> {
  if (processHandle.child.exitCode !== null) {
    if (processHandle.child.exitCode === 0) return;
    throw new Error(
      `process_exited_with_code:${processHandle.child.exitCode}\n${processHandle.output()}`
    );
  }
  await new Promise<void>((resolve, reject) => {
    processHandle.child.once("error", reject);
    processHandle.child.once("exit", (code) => {
      if (code === 0) resolve();
      else
        reject(
          new Error(
            `process_exited_with_code:${code ?? "signal"}\n${processHandle.output()}`
          )
        );
    });
  });
}

async function waitForReady(
  url: string,
  processHandle: ManagedProcess,
  readyOutput: string
): Promise<void> {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    if (processHandle.child.exitCode !== null) {
      throw new Error(`process_exited_before_ready\n${processHandle.output()}`);
    }
    let response: Response | undefined;
    try {
      response = await fetch(url, { signal: AbortSignal.timeout(2_000) });
    } catch {
      // Startup polling is intentionally quiet; the collected process output is
      // included if the readiness deadline expires.
    }
    if (response?.ok) {
      // Do not accept a stale listener as our service. The spawned process
      // must report that it successfully bound its own port before its
      // endpoint can satisfy readiness.
      if (processHandle.output().includes(readyOutput)) return;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`readiness_timeout:${url}\n${processHandle.output()}`);
}

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve())
  );
  const { port } = server.address() as AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function stopProcess(processHandle: ManagedProcess): Promise<void> {
  const { child } = processHandle;
  if (child.exitCode !== null || child.pid === undefined) return;
  if (process.platform === "win32") {
    await new Promise<void>((resolve) => {
      const killer = spawn(
        "taskkill.exe",
        ["/pid", String(child.pid), "/t", "/f"],
        {
          stdio: "ignore"
        }
      );
      killer.once("exit", () => resolve());
      killer.once("error", () => resolve());
    });
    return;
  }
  child.kill("SIGTERM");
  await Promise.race([
    new Promise<void>((resolve) => child.once("exit", () => resolve())),
    new Promise<void>((resolve) => setTimeout(resolve, 5_000))
  ]);
  if (child.exitCode === null) child.kill("SIGKILL");
}

export default async function globalSetup(): Promise<() => Promise<void>> {
  let postgres: StartedPostgreSqlContainer | undefined;
  let fixture: Awaited<ReturnType<typeof startFakeRaiderIo>> | undefined;
  let blizzard: Awaited<ReturnType<typeof startFakeBlizzard>> | undefined;
  let warcraftLogs:
    Awaited<ReturnType<typeof startFakeWarcraftLogs>> | undefined;
  let databaseProxy: LatencyProxy | undefined;
  const processes: ManagedProcess[] = [];

  try {
    // The browser suite runs the production build rather than `next dev`,
    // which compiles each route on its first request. Build when there is no
    // build, as on every CI runner, or when the sources have moved on, so a
    // bare `test:e2e` still works but never exercises a stale bundle. The
    // build overlaps the container and fixture start-up below.
    const freshness = webBuildFreshness(process.cwd());
    const build =
      freshness === "fresh"
        ? undefined
        : startPnpm(["--filter", "@slashwho/web", "build"], {
            ...process.env,
            NODE_ENV: "production"
          });
    if (build) {
      console.log(`Building the web app for e2e (build ${freshness}).`);
      processes.push(build);
    }

    postgres = await tuneForTests(
      new PostgreSqlContainer(postgresImage)
        .withDatabase("slashwho_e2e")
        .withUsername("slashwho")
        .withPassword("slashwho")
    ).start();
    fixture = await startFakeRaiderIo();
    blizzard = await startFakeBlizzard();
    warcraftLogs = await startFakeWarcraftLogs();
    const databaseUrl = postgres.getConnectionUri();
    process.env.E2E_DATABASE_URL = databaseUrl;
    process.env.E2E_RAIDER_IO_BASE_URL = fixture.baseUrl;
    process.env.E2E_BLIZZARD_BASE_URL = blizzard.baseUrl;
    process.env.E2E_WARCRAFT_LOGS_BASE_URL = warcraftLogs.baseUrl;

    // The load profiler's latency mode (#685). Only the web server goes
    // through the proxy; the worker, migrations and seeds stay direct. The
    // e2e suite and CI never set PROFILE_DB_RTT_MS, so they never start it.
    const databaseRttMs = parseRoundTripMs(process.env.PROFILE_DB_RTT_MS);
    let webDatabaseUrl = databaseUrl;
    if (databaseRttMs !== undefined) {
      databaseProxy = await startLatencyProxy({
        target: { host: postgres.getHost(), port: postgres.getPort() },
        roundTripMs: databaseRttMs
      });
      webDatabaseUrl = throughProxy(databaseUrl, databaseProxy);
      process.env.E2E_DB_RTT_MS = `${databaseRttMs}`;
    }

    const environment: NodeJS.ProcessEnv = {
      ...process.env,
      NODE_ENV: "development",
      DATABASE_URL: databaseUrl,
      BOT_API_KEY: "e2e-bot-key-that-is-longer-than-32-characters",
      RATE_LIMIT_HASH_SECRET:
        "e2e-rate-secret-that-is-longer-than-32-characters",
      OPERATOR_ORIGIN: webBaseUrl,
      OPERATOR_SESSION_HASH_SECRET:
        "e2e-operator-session-secret-that-is-longer-than-32-characters",
      ANONYMOUS_SEARCHES_PER_HOUR: "1000",
      // The load profiler (#646) reads the dossier read's Server-Timing.
      SERVER_TIMING_ENABLED: "true",
      PUBLIC_READS_PER_MINUTE: "1000",
      FRESHNESS_HOURS: "24",
      DISCOVERY_REQUEST_CAP: "12",
      NEGATIVE_CACHE_TTL_MS: "60000",
      RAIDER_IO_BASE_URL: fixture.baseUrl,
      RAIDER_IO_TIMEOUT_MS: "30000",
      DISCOVERY_WEBHOOK_URL: `${fixture.baseUrl}/__webhook/discovery`,
      DATABASE_STARTUP_ATTEMPTS: "10",
      DATABASE_STARTUP_RETRY_MS: "250",
      // These are deliberately inert, non-secret fixtures. The worker validates
      // its Blizzard sweep credentials before it can expose readiness.
      BLIZZARD_CLIENT_ID: "e2e-blizzard-client-id",
      BLIZZARD_CLIENT_SECRET: "e2e-blizzard-client-secret",
      BLIZZARD_SWEEP_REQUEST_CAP: "12",
      BLIZZARD_BASE_URL: blizzard.baseUrl,
      WARCRAFT_LOGS_CLIENT_ID: "e2e-warcraft-logs-client-id",
      WARCRAFT_LOGS_CLIENT_SECRET: "e2e-warcraft-logs-client-secret",
      WARCRAFT_LOGS_BASE_URL: warcraftLogs.baseUrl,
      EVIDENCE_JOB_CREDENTIAL_ENCRYPTION_KEY: "a".repeat(64),
      ACCOUNT_CREDENTIAL_ENCRYPTION_KEY: "b".repeat(64),
      ACCOUNT_EMAIL_FROM: "SlashWho <accounts@example.test>",
      RESEND_API_KEY: "e2e-inert-mail-key"
    };

    // Browser-test seeds access PostgreSQL directly. Establish the schema
    // before either server becomes ready, rather than relying on their startup
    // migrations to win the race with the first seed.
    await waitForSuccessfulExit(
      startPnpm(["tsx", "tests/e2e/support/migrate.ts"], environment)
    );

    if (build) await waitForSuccessfulExit(build);
    await releasePortPair();

    const worker = startPnpm(
      ["--filter", "@slashwho/worker", "dev"],
      {
        ...environment,
        RESEND_API_KEY: undefined,
        ACCOUNT_EMAIL_FROM: undefined,
        PORT: `${workerPort}`
      },
      "worker"
    );
    // NODE_ENV stays "development" because the web config accepts a
    // plain-HTTP loopback operator origin only then; `next start` warns about
    // the pairing and selects its development server runtime, but serves the
    // prebuilt bundle without compiling on request.
    // It listens on 0.0.0.0, as the production image does. Next makes a
    // redirect to its own listening address relative, so on 127.0.0.1 it would
    // rewrite the www redirect (#1013) into one that production never sends.
    const startWeb = (
      port: number,
      settings: Record<string, string>,
      log: string,
      prefix: string[] = []
    ) =>
      startPnpm(
        [
          ...prefix,
          "--filter",
          "@slashwho/web",
          "exec",
          "next",
          "start",
          "--hostname",
          "0.0.0.0",
          "--port",
          `${port}`
        ],
        { ...environment, DATABASE_URL: webDatabaseUrl, ...settings },
        log
      );
    const web = startWeb(webPort, {}, "web");
    // The same build with the server-rendered top on (#1068). The suite's own
    // server leaves it off, as production does by default.
    const serverRenderedPort = await freePort();
    const serverRenderedUrl = `http://127.0.0.1:${serverRenderedPort}`;
    process.env.E2E_SERVER_RENDERED_URL = serverRenderedUrl;
    const serverRendered = startWeb(
      serverRenderedPort,
      {
        OPERATOR_ORIGIN: serverRenderedUrl,
        SERVER_RENDERED_DOSSIER_ENABLED: "true"
      },
      "web-server-rendered"
    );
    processes.push(worker, web, serverRendered);
    const before = ["-C", "/home/user/SlashWho/.claude/worktrees/bench-before"];
    const oldPort = await freePort();
    const oldOnPort = await freePort();
    process.env.BENCH_OLD = `http://127.0.0.1:${oldPort}`;
    process.env.BENCH_OLD_ON = `http://127.0.0.1:${oldOnPort}`;
    const old = startWeb(oldPort, { OPERATOR_ORIGIN: process.env.BENCH_OLD }, "old", before);
    processes.push(old);
    const oldOn = startWeb(oldOnPort, { OPERATOR_ORIGIN: process.env.BENCH_OLD_ON, SERVER_RENDERED_DOSSIER_ENABLED: "true" }, "old-on", before);
    processes.push(oldOn);
    await Promise.all([
      waitForReady(`${process.env.BENCH_OLD}/ready`, old, "Ready in"),
      waitForReady(`${process.env.BENCH_OLD_ON}/ready`, oldOn, "Ready in")
    ]);

    await Promise.all([
      waitForReady(`${workerBaseUrl}/ready`, worker, '"event":"worker_ready"'),
      waitForReady(`${webBaseUrl}/ready`, web, "Ready in"),
      waitForReady(`${serverRenderedUrl}/ready`, serverRendered, "Ready in")
    ]);

    return async () => {
      await Promise.allSettled(processes.map(stopProcess));
      await Promise.allSettled([
        fixture!.close(),
        blizzard!.close(),
        warcraftLogs!.close(),
        ...(databaseProxy ? [databaseProxy.close()] : []),
        postgres!.stop()
      ]);
    };
  } catch (error) {
    await Promise.allSettled([
      releasePortPair(),
      ...processes.map(stopProcess)
    ]);
    await Promise.allSettled([
      ...(fixture ? [fixture.close()] : []),
      ...(blizzard ? [blizzard.close()] : []),
      ...(warcraftLogs ? [warcraftLogs.close()] : []),
      ...(databaseProxy ? [databaseProxy.close()] : []),
      ...(postgres ? [postgres.stop()] : [])
    ]);
    throw error;
  }
}
