import { describe, expect, it, vi } from "vitest";

import {
  createHealthFailureRecorder,
  HEALTH_FAILURE_RECORD_INTERVAL_MS,
  startHealthServer
} from "./health-server";

describe("worker health server", () => {
  it("exposes only readiness, successful-run age, and queue depth", async () => {
    // Break caught: the public operational probe could omit the worker signal
    // or leak character, run, credential, or fingerprint material.
    const server = await startHealthServer({
      port: 0,
      health: async () => ({ live: true, ready: true }),
      probe: async () => ({
        ready: true,
        lastSuccessfulRunAgeMs: 12_345,
        queueDepth: 2
      })
    });
    try {
      const response = await fetch(`http://127.0.0.1:${server.port}/probe`);

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({
        status: "ready",
        lastSuccessfulRunAgeMs: 12_345,
        queueDepth: 2
      });
    } finally {
      await server.stop();
    }
  });

  it("keeps liveness healthy while readiness follows initialization", async () => {
    // Break caught: an uninitialized worker could receive traffic as ready.
    let ready = false;
    const server = await startHealthServer({
      port: 0,
      health: async () => ({ live: true, ready }),
      probe: async () => ({
        ready,
        lastSuccessfulRunAgeMs: null,
        queueDepth: 0
      })
    });
    try {
      const baseUrl = `http://127.0.0.1:${server.port}`;
      const liveness = await fetch(`${baseUrl}/health`);
      const notReady = await fetch(`${baseUrl}/ready`);
      ready = true;
      const initialized = await fetch(`${baseUrl}/ready`);

      expect(liveness.status).toBe(200);
      await expect(liveness.json()).resolves.toEqual({ status: "ok" });
      expect(notReady.status).toBe(503);
      await expect(notReady.json()).resolves.toEqual({ status: "not_ready" });
      expect(initialized.status).toBe(200);
      await expect(initialized.json()).resolves.toEqual({ status: "ready" });
    } finally {
      await server.stop();
    }
  });

  it("does not expose application routes from the worker", async () => {
    // Break caught: the operational server could accidentally become a data surface.
    const server = await startHealthServer({
      port: 0,
      health: async () => ({ live: true, ready: true }),
      probe: async () => ({
        ready: true,
        lastSuccessfulRunAgeMs: null,
        queueDepth: 0
      })
    });
    try {
      const response = await fetch(
        `http://127.0.0.1:${server.port}/characters/eu/silvermoon/private`
      );
      expect(response.status).toBe(404);
    } finally {
      await server.stop();
    }
  });

  it("answers 503 and reports which check threw (#874)", async () => {
    // Break caught: /ready and /probe turned an exception into 503 with no
    // record of it.
    const onFailure = vi.fn();
    const readyError = new Error("ready failed");
    const probeError = new Error("probe failed");
    const server = await startHealthServer({
      port: 0,
      health: async () => {
        throw readyError;
      },
      probe: async () => {
        throw probeError;
      },
      onFailure
    });
    try {
      const baseUrl = `http://127.0.0.1:${server.port}`;
      const ready = await fetch(`${baseUrl}/ready`);
      const probe = await fetch(`${baseUrl}/probe`);

      expect(ready.status).toBe(503);
      await expect(ready.json()).resolves.toEqual({ status: "not_ready" });
      expect(probe.status).toBe(503);
      await expect(probe.json()).resolves.toEqual({ status: "not_ready" });
      expect(onFailure.mock.calls).toEqual([
        ["ready", readyError],
        ["probe", probeError]
      ]);
    } finally {
      await server.stop();
    }
  });

  it("records a check's failures at warn, closed and at most once a minute (#874)", () => {
    // Break caught: a platform probing a broken worker every few seconds
    // would flood the log, and a message could carry a database URL.
    const warn = vi.fn();
    let now = 0;
    const record = createHealthFailureRecorder({ warn }, () => now);
    const error = Object.assign(
      new Error("connect postgres://user:secret@db failed"),
      { code: "57P03" }
    );

    record("ready", error);
    now += 1_000;
    record("ready", error);
    record("probe", error);
    now += 1_000;
    record("ready", error);
    now = HEALTH_FAILURE_RECORD_INTERVAL_MS;
    record("ready", error);

    expect(warn.mock.calls).toEqual([
      [
        {
          event: "health_check_failed",
          phase: "ready",
          suppressed: 0,
          errorName: "Error",
          errorCode: "57P03"
        }
      ],
      // Each check is limited on its own.
      [
        {
          event: "health_check_failed",
          phase: "probe",
          suppressed: 0,
          errorName: "Error",
          errorCode: "57P03"
        }
      ],
      // The two held back since the last record.
      [
        {
          event: "health_check_failed",
          phase: "ready",
          suppressed: 2,
          errorName: "Error",
          errorCode: "57P03"
        }
      ]
    ]);
    expect(JSON.stringify(warn.mock.calls)).not.toContain("secret");
  });
});
