import { readFileSync } from "node:fs";

import {
  PostgreSqlContainer,
  type StartedPostgreSqlContainer
} from "@testcontainers/postgresql";
import { Client, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { runMigrations } from "../../packages/database/src";

/**
 * PostgreSQL 18, which production runs, not the suites' 16: what
 * `pg_stat_statements` normalises and what an error logs differ by version.
 * The library is preloaded here, so nothing in this file is ever skipped.
 */
const productionPostgresImage = "postgres:18-alpine";

const guide = readFileSync(
  new URL(
    "../../docs/operations/database-query-statistics.md",
    import.meta.url
  ),
  "utf8"
);

/** The statements of the guide's SQL block marked `<!-- tested: name -->`. */
function documented(name: string): string[] {
  const block = new RegExp(
    `<!-- tested: ${name} -->\\s*\`\`\`sql\\n([\\s\\S]*?)\`\`\``
  ).exec(guide)?.[1];
  if (!block) throw new Error(`no_documented_block_${name}`);
  return block
    .replace(/^--.*$/gm, "")
    .split(/;\s*$/m)
    .map((statement) => statement.trim())
    .filter(Boolean);
}

describe("database query statistics", () => {
  let container: StartedPostgreSqlContainer;
  let pool: Pool;
  let log = "";

  /** One statement at a time, as the guide tells the operator to. */
  async function run(name: string) {
    for (const statement of documented(name)) await pool.query(statement);
  }

  /** Runs `work` on a connection opened now, so it has the reloaded settings. */
  async function onNewConnection<T>(work: (client: Client) => Promise<T>) {
    const client = new Client({
      connectionString: container.getConnectionUri()
    });
    await client.connect();
    try {
      return await work(client);
    } finally {
      await client.end();
    }
  }

  async function settings(): Promise<Record<string, string>> {
    return onNewConnection(async (client) => {
      const { rows } = await client.query<{ name: string; value: string }>(
        documented("check")[0]!
      );
      return Object.fromEntries(rows.map(({ name, value }) => [name, value]));
    });
  }

  async function storedStatements(): Promise<string[]> {
    const { rows } = await pool.query<{ query: string }>(
      "SELECT query FROM pg_stat_statements"
    );
    return rows.map(({ query }) => query);
  }

  /**
   * Everything the server has logged so far. A sentinel error is logged last,
   * so once it shows, so does every line before it.
   */
  async function logSoFar(sentinel: string): Promise<string> {
    await expect(pool.query(`SELECT * FROM ${sentinel}`)).rejects.toThrow(
      sentinel
    );
    await expect.poll(() => log, { timeout: 10_000 }).toContain(sentinel);
    return log;
  }

  beforeAll(async () => {
    container = await new PostgreSqlContainer(productionPostgresImage)
      .withCommand([
        "postgres",
        "-c",
        "shared_preload_libraries=pg_stat_statements",
        "-c",
        "fsync=off"
      ])
      .withTmpFs({ "/var/lib/postgresql": "rw" })
      .start();
    const stream = await container.logs();
    stream.on("data", (chunk: Buffer | string) => (log += chunk.toString()));
    pool = new Pool({ connectionString: container.getConnectionUri(), max: 1 });
    await runMigrations(pool);
    await pool.query(
      "CREATE TABLE statistics_probe (name text PRIMARY KEY, amount int CHECK (amount > 0))"
    );
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
    await container?.stop();
  });

  it("counts a statement without its bound value", async () => {
    await pool.query(
      "SELECT count(*) AS probe_bound FROM statistics_probe WHERE name = $1",
      ["marker-bound"]
    );

    const stored = await storedStatements();
    expect(stored).toContain(
      "SELECT count(*) AS probe_bound FROM statistics_probe WHERE name = $1"
    );
    expect(stored.join("\n")).not.toContain("marker-bound");
  });

  // Break caught: without `track_utility = off` a password is kept readable,
  // and without the reset one stored before it stays. The first half shows the
  // danger is real on this version, so the second cannot pass for no reason.
  it("keeps utility statements out once the guide is applied", async () => {
    await pool.query("CREATE ROLE probe_role PASSWORD 'marker-utility-before'");
    expect((await storedStatements()).join("\n")).toContain(
      "marker-utility-before"
    );

    await run("apply");
    await expect
      .poll(async () => (await settings())["track_io_timing"])
      .toBe("on");
    await run("reset");

    await onNewConnection((client) =>
      client.query("ALTER ROLE probe_role PASSWORD 'marker-utility-after'")
    );
    const stored = (await storedStatements()).join("\n");
    expect(stored).toContain("pg_stat_statements_reset");
    expect(stored).not.toContain("marker-utility");
  });

  it("reports the values the guide says to expect", async () => {
    const table = [...guide.matchAll(/^\| `([a-z_.]+)`\s+\| `(\w+)`\s+\|$/gm)];
    expect(table).toHaveLength(9);
    expect(await settings()).toEqual(
      Object.fromEntries(table.map(([, name, value]) => [name, value]))
    );
  });

  it("logs slow statements, temporary files, lock waits and errors without their values", async () => {
    await onNewConnection(async (client) => {
      await client.query("SELECT $1::text AS probe_slow, pg_sleep(0.3)", [
        "marker-log-slow"
      ]);
      await client.query("SET work_mem = '64kB'");
      await client.query(
        "SELECT max(value) AS probe_spill FROM (SELECT $1::text || repeat('x', 100) || n AS value FROM generate_series(1, 200000) n ORDER BY value OFFSET 1) sorted",
        ["marker-log-spill"]
      );

      const insert = "INSERT INTO statistics_probe VALUES ($1, $2)";
      await client.query(insert, ["marker-log-row", 1]);
      await expect(
        client.query(insert, ["marker-log-row", 1])
      ).rejects.toMatchObject({
        // The application still gets the detail; only the log loses it.
        detail: "Key (name)=(marker-log-row) already exists."
      });
      await expect(
        client.query(insert, ["marker-log-row2", -1])
      ).rejects.toThrow("statistics_probe_amount_check");
      await expect(
        client.query("SELECT $1::json AS probe_json", ["{marker-log-json"])
      ).rejects.toThrow("invalid input syntax for type json");

      await client.query("BEGIN");
      const update =
        "UPDATE statistics_probe SET amount = amount + 1 WHERE name = $1";
      await client.query(update, ["marker-log-row"]);
      const waiting = onNewConnection((other) =>
        other.query(update, ["marker-log-row"])
      );
      await expect
        .poll(() => log, { timeout: 10_000 })
        .toContain("still waiting for");
      await client.query("COMMIT");
      await waiting;
    });

    const written = await logSoFar("probe_sentinel_logged");
    expect(written).toMatch(/duration: \d+\.\d+ ms .*probe_slow/);
    expect(written).toMatch(/temporary file: path "[^"]+", size \d+/);
    expect(written).toMatch(
      /still waiting for ShareLock[\s\S]*?STATEMENT:.*UPDATE statistics_probe/
    );
    expect(written).toContain("statistics_probe_pkey");
    expect(written).toContain("statistics_probe_amount_check");
    expect(written).toContain("probe_json");
    expect(written).not.toContain("marker-log");
  });

  // The guide warns the operator of this. If a later PostgreSQL names the right
  // statement, the warning can go.
  it("blames the next statement for a temporary file written in a transaction", async () => {
    await onNewConnection(async (client) => {
      await client.query("SET work_mem = '64kB'");
      await client.query("BEGIN");
      await client.query(
        "SELECT max(value) AS probe_writer FROM (SELECT $1::text || repeat('x', 100) || n AS value FROM generate_series(1, 200000) n ORDER BY value OFFSET 1) sorted",
        ["marker-log-writer"]
      );
      await client.query("SELECT $1::int AS probe_bystander", [1]);
      await client.query("COMMIT");
    });

    const written = await logSoFar("probe_sentinel_blamed");
    expect(written).toMatch(
      /temporary file: [^\n]+\n[^\n]+STATEMENT: [^\n]+probe_bystander/
    );
    expect(written).not.toContain("marker-log");
  });

  it("lists the top statements with the documented query", async () => {
    const { rows } = await onNewConnection((client) =>
      client.query<{ query: string; temp_written: string }>(
        documented("top")[0]!
      )
    );
    const spill = rows.find(({ query }) => query.includes("probe_spill"));
    expect(spill).toBeDefined();
    expect(spill!.temp_written).toMatch(/MB$/);
    expect(JSON.stringify(rows)).not.toContain("marker-");
  });

  it("returns every setting to its default when undone", async () => {
    await run("undo");
    await expect.poll(settings).toEqual({
      log_autovacuum_min_duration: "10min",
      log_error_verbosity: "default",
      log_lock_waits: "off",
      log_min_duration_statement: "-1",
      log_parameter_max_length: "-1",
      log_parameter_max_length_on_error: "0",
      log_temp_files: "-1",
      "pg_stat_statements.track_utility": "on",
      track_io_timing: "off"
    });
  });
});
