import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { describe, expect, it } from "vitest";

import {
  availableConnections,
  DEPLOYMENT_INSTANCES,
  MIGRATION_CONNECTIONS,
  OPERATOR_CONNECTIONS,
  peakConnections,
  POSTGRES_MAX_CONNECTIONS,
  POSTGRES_SUPERUSER_RESERVED_CONNECTIONS,
  QUEUE_POOL_MAX,
  WEB_POOL_MAX,
  WORKER_POOL_MAX
} from "./connection-budget";

const root = fileURLToPath(new URL("../../../", import.meta.url));

describe("PostgreSQL connection budget (#819)", () => {
  it("fits every pool, through both deployments overlapping, under the server's limit", () => {
    // Break caught: growing any one pool without redoing the sum, so a
    // deploy that overlaps the old instances runs PostgreSQL out of slots
    // and new connections fail with 53300 too_many_connections.
    expect(peakConnections()).toBeLessThanOrEqual(availableConnections());
  });

  it("counts each pool at its stated size", () => {
    // The sum spelled out, so a change to `peakConnections` that drops a
    // term fails here rather than quietly passing the test above.
    const web = WEB_POOL_MAX + QUEUE_POOL_MAX;
    const worker = WORKER_POOL_MAX + QUEUE_POOL_MAX;
    expect(peakConnections()).toBe(
      DEPLOYMENT_INSTANCES * (web + worker + MIGRATION_CONNECTIONS) +
        OPERATOR_CONNECTIONS
    );
    expect(availableConnections()).toBe(
      POSTGRES_MAX_CONNECTIONS - POSTGRES_SUPERUSER_RESERVED_CONNECTIONS
    );
    expect(peakConnections()).toBe(91);
  });

  it("gives the web more clients than pg's default, which a 14-key read outgrew", () => {
    // pg's runtime defaults carry `max`, though its types leave it out.
    const defaultMax = (pg.defaults as { max?: number }).max;
    expect(defaultMax).toBe(10);
    expect(WEB_POOL_MAX).toBeGreaterThan(defaultMax!);
  });

  it("deploys only the web and the worker, one replica each, with an overlap", () => {
    // DEPLOYMENT_INSTANCES assumes one replica overlapped by its successor.
    // A replica count or a third database-using service changes the sum.
    const configs = readdirSync(root)
      .filter((name) => /^railway\..+\.toml$/.test(name))
      .sort();
    expect(configs).toEqual(["railway.web.toml", "railway.worker.toml"]);
    for (const name of configs) {
      const text = readFileSync(join(root, name), "utf8");
      expect(text).not.toMatch(/numReplicas|multiRegionConfig/);
      expect(text).toMatch(/^overlapSeconds = \d+$/m);
    }
  });
});
