import { EventEmitter } from "node:events";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

import type {
  WebRequestTimingRepository,
  WebRequestTimings
} from "@slashwho/database";
import { webRequestDurationBoundsMs } from "@slashwho/database";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { withHttpRequest } from "./http";
import { createWebLogger } from "./logger";
import {
  createRequestTimings,
  REQUEST_TIMINGS_INTERVAL_MS,
  REQUEST_TIMINGS_STOP_TIMEOUT_MS,
  sharedRequestTimings,
  startRequestTimings,
  webRequestEndpoints,
  type RequestTimings
} from "./request-timings";

const hour = Date.UTC(2026, 11, 26, 14);
const writerId = "00000000-0000-4000-8000-000000000001";

function fakeStore() {
  const record = vi.fn<WebRequestTimingRepository["record"]>(async () => {});
  const written = () => record.mock.calls.map(([rows]) => rows);
  return { store: { record, clearExpired: async () => 0 }, record, written };
}

function setup(options: { maxRows?: number } = {}) {
  const clock = { now: hour + 60_000 };
  const timings = createRequestTimings({
    now: () => clock.now,
    writerId,
    ...options
  });
  const fake = fakeStore();
  timings.storeIn(fake.store);
  return { clock, timings, logger: { warn: vi.fn() }, ...fake };
}

const read = { endpoint: "dossier", status: 200, readKind: "full" };

describe("request timings (#867)", () => {
  it("adds up an hour's requests by endpoint, status and kind of read", async () => {
    const { timings, logger, written } = setup();
    timings.record({ ...read, durationMs: 100, dbMs: 40, responseBytes: 900 });
    timings.record({ ...read, durationMs: 101, dbMs: 60, responseBytes: 100 });
    timings.record({ ...read, readKind: "initial", durationMs: 7 });
    timings.record({ ...read, status: 429, durationMs: 0 });
    timings.record({ endpoint: "page_view", status: 204, durationMs: 1 });
    await timings.flush(logger);

    expect(written()).toHaveLength(1);
    const rows = written()[0]!;
    expect(
      rows.map((row) => [
        row.endpoint,
        row.status,
        row.readKind,
        row.requestCount
      ])
    ).toEqual([
      ["dossier", 200, "full", 2],
      ["dossier", 200, "initial", 1],
      ["dossier", 429, "full", 1],
      ["page_view", 204, null, 1]
    ]);
    const counts = new Array<number>(47).fill(0);
    counts[webRequestDurationBoundsMs.indexOf(100)] = 1;
    counts[webRequestDurationBoundsMs.indexOf(125)] = 1;
    expect(rows[0]).toEqual({
      bucketStart: new Date(hour),
      endpoint: "dossier",
      status: 200,
      readKind: "full",
      writerId,
      requestCount: 2,
      durationMsSum: 201,
      durationMsMax: 101,
      durationCounts: counts,
      measures: {
        dbMs: { sum: 100, requests: 2 },
        responseBytes: { sum: 1_000, requests: 2 }
      }
    });
  });

  it("puts each duration in the bucket whose bound it does not pass", async () => {
    const { timings, logger, written } = setup();
    for (const durationMs of [0, 1, 2, 63_000, 63_001])
      timings.record({ ...read, durationMs });
    await timings.flush(logger);
    const { durationCounts } = written()[0]![0]!;
    expect(durationCounts).toHaveLength(webRequestDurationBoundsMs.length + 1);
    expect(durationCounts.slice(0, 2)).toEqual([2, 1]);
    expect(durationCounts.slice(-2)).toEqual([1, 1]);
  });

  it("leaves out what a request did not measure, and keeps a measured zero", async () => {
    // Break caught: an absent figure read as 0 would lower the mean of the
    // requests that did measure it.
    const { timings, logger, written } = setup();
    timings.record({ ...read, durationMs: 5, blizzardMs: 0 });
    timings.record({ ...read, durationMs: 5, assembleMs: 30 });
    await timings.flush(logger);
    expect(written()[0]![0]!.measures).toEqual({
      blizzardMs: { sum: 0, requests: 1 },
      assembleMs: { sum: 30, requests: 1 }
    });
  });

  it("stores nothing a request could have supplied", async () => {
    const { timings, logger, written } = setup();
    timings.record({
      endpoint: "/api/dossiers/eu/silvermoon/inventedname",
      status: 200,
      durationMs: 5,
      readKind: "inventedkind",
      runId: "inventedrun",
      correlationId: "inventedcorrelation",
      dbMaxCallName: "inventedcall"
    });
    await timings.flush(logger);
    const rows = written()[0]!;
    expect(rows).toMatchObject([{ endpoint: "other", readKind: null }]);
    expect(JSON.stringify(rows)).not.toMatch(/invented|\//);
  });

  it("writes nothing when there has been no traffic since the last write", async () => {
    // Break caught: an idle web that commits every minute (#1029).
    const { clock, timings, logger, record } = setup();
    await timings.flush(logger);
    expect(record).not.toHaveBeenCalled();

    timings.record({ ...read, durationMs: 5 });
    await timings.flush(logger);
    clock.now += 5 * 60 * 60_000;
    await timings.flush(logger);
    await timings.flush(logger);
    expect(record).toHaveBeenCalledOnce();
  });

  it("writes only the rows that changed, as totals so far", async () => {
    const { clock, timings, logger, written } = setup();
    timings.record({ ...read, durationMs: 5 });
    timings.record({ endpoint: "page_view", status: 204, durationMs: 1 });
    await timings.flush(logger);
    timings.record({ ...read, durationMs: 7 });
    await timings.flush(logger);
    clock.now = hour + 60 * 60_000;
    timings.record({ ...read, durationMs: 9 });
    await timings.flush(logger);

    const summary = (rows: readonly WebRequestTimings[]) =>
      rows.map((row) => [
        row.bucketStart.getTime() - hour,
        row.endpoint,
        row.requestCount,
        row.durationMsSum
      ]);
    expect(written().slice(1).map(summary)).toEqual([
      [[0, "dossier", 2, 12]],
      [[3_600_000, "dossier", 1, 9]]
    ]);
  });

  it("keeps a failed write's rows and stores them once the database is back", async () => {
    const { clock, timings, logger, record, written } = setup();
    record.mockRejectedValueOnce(new Error("private-value"));
    timings.record({ ...read, durationMs: 5 });
    await expect(timings.flush(logger)).resolves.toBeUndefined();
    expect(logger.warn).toHaveBeenCalledExactlyOnceWith({
      event: "web_request_timings_write_failed",
      count: 1,
      errorName: "Error",
      errorCode: null
    });

    clock.now += 3 * 60 * 60_000;
    timings.record({ ...read, durationMs: 6 });
    await timings.flush(logger);
    expect(
      written()[1]!.map((row) => [row.bucketStart, row.requestCount])
    ).toEqual([
      [new Date(hour), 1],
      [new Date(hour + 3 * 60 * 60_000), 1]
    ]);
  });

  it("counts a request that finishes during a write in the next one", async () => {
    const { timings, logger, record, written } = setup();
    let finish!: () => void;
    record.mockImplementationOnce(
      () => new Promise<void>((done) => (finish = done))
    );
    timings.record({ ...read, durationMs: 5 });
    const first = timings.flush(logger);
    await vi.waitFor(() => expect(record).toHaveBeenCalledOnce());
    timings.record({ ...read, durationMs: 7 });
    finish();
    await first;
    await timings.flush(logger);
    expect(written().map((rows) => rows[0]!.requestCount)).toEqual([1, 2]);
  });

  it("holds a bounded number of rows and says how many requests it left out", async () => {
    const { timings, logger, record, written } = setup({ maxRows: 2 });
    record.mockRejectedValueOnce(new Error("down"));
    for (const status of [200, 304, 404, 500])
      timings.record({ ...read, status, durationMs: 5 });
    timings.record({ ...read, status: 200, durationMs: 5 });
    await timings.flush(logger);
    await timings.flush(logger);
    expect(written()[1]!.map((row) => [row.status, row.requestCount])).toEqual([
      [200, 2],
      [304, 1]
    ]);
    expect(logger.warn).toHaveBeenLastCalledWith({
      event: "web_request_timings_left_out",
      count: 2
    });
  });

  it("frees a stored hour's rows", async () => {
    const { clock, timings, logger, written } = setup({ maxRows: 1 });
    timings.record({ ...read, durationMs: 5 });
    await timings.flush(logger);
    clock.now += 2 * 60 * 60_000;
    await timings.flush(logger);
    timings.record({ ...read, durationMs: 6 });
    await timings.flush(logger);
    expect(written()).toHaveLength(2);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("waits in memory until there is somewhere to store", async () => {
    const timings = createRequestTimings();
    const logger = { warn: vi.fn() };
    timings.record({ ...read, durationMs: 5 });
    await timings.flush(logger);
    const { store, record } = fakeStore();
    timings.storeIn(store);
    await timings.flush(logger);
    expect(record).toHaveBeenCalledOnce();
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("shares one set between the copies Next loads", () => {
    const target = {};
    expect(sharedRequestTimings(target)).toBe(sharedRequestTimings(target));
  });

  it("logs its two events with every field allowed", () => {
    const lines: string[] = [];
    const logger = createWebLogger({ write: (line) => void lines.push(line) });
    logger.warn({
      event: "web_request_timings_write_failed",
      count: 1,
      errorName: "Error",
      errorCode: null
    });
    expect(JSON.parse(lines[0]!)).toMatchObject({
      count: 1,
      errorName: "Error"
    });
    expect(lines[0]).not.toContain("droppedFields");
  });
});

describe("the closed set of endpoints", () => {
  it("names every endpoint a route or the proxy uses", () => {
    // Break caught: a new route's timings counted as `other`. Add its name to
    // `webRequestEndpoints`.
    const root = resolve(import.meta.dirname, "..");
    const used = readdirSync(root, { recursive: true, encoding: "utf8" })
      .filter((name) => /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name))
      .map((name) => readFileSync(join(root, name), "utf8"))
      .flatMap((text) => [
        ...text.matchAll(/with(?:Timed)?HttpRequest\(([^(]*?),\s*async/g)
      ])
      .flatMap(([, name]) => [
        ...name!.replace(/===\s*"\w+"/g, "").matchAll(/"([^"]+)"/g)
      ])
      .map(([, name]) => name!);
    expect([...new Set(used)].sort()).toEqual([...webRequestEndpoints].sort());
  });

  it("holds plain names, which the table's CHECK accepts", () => {
    for (const name of [...webRequestEndpoints, "other"])
      expect(name).toMatch(/^[a-z]+(_[a-z]+)*$/);
  });
});

describe("withHttpRequest", () => {
  const respond = async () =>
    Response.json({ items: [] }, { headers: { "cache-control": "no-store" } });

  it("counts the request with the figures its record carries", async () => {
    const logger = { info: vi.fn(), warn: vi.fn() };
    const timings = { record: vi.fn<RequestTimings["record"]>() };
    const response = await withHttpRequest(
      "dossier_recent_searches",
      respond,
      logger,
      undefined,
      { timings }
    );
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(timings.record).toHaveBeenCalledExactlyOnceWith(
      logger.info.mock.calls[0]![0]
    );
  });

  it("answers the same while the database refuses every write", async () => {
    const { timings, logger, record } = setup();
    record.mockRejectedValue(new Error("down"));
    const ask = () =>
      withHttpRequest(
        "dossier_recent_searches",
        respond,
        { info: vi.fn(), warn: vi.fn() },
        undefined,
        { timings }
      );
    await ask();
    await timings.flush(logger);
    const response = await ask();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ items: [] });
  });

  it("does not wait for a write that is stuck", async () => {
    const { timings, logger, record } = setup();
    record.mockReturnValue(new Promise(() => {}));
    timings.record({ ...read, durationMs: 5 });
    void timings.flush(logger);
    await vi.waitFor(() => expect(record).toHaveBeenCalledOnce());
    const response = await withHttpRequest(
      "dossier_recent_searches",
      respond,
      { info: vi.fn(), warn: vi.fn() },
      undefined,
      { timings }
    );
    expect(response.status).toBe(200);
  });
});

describe("startRequestTimings", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  function started(nextListener = true) {
    const signals = new EventEmitter();
    const stopServer = vi.fn();
    if (nextListener) signals.on("SIGTERM", stopServer);
    const context = setup();
    const stop = startRequestTimings(context.logger, {
      timings: context.timings,
      signals
    });
    return { ...context, signals, stopServer, stop };
  }

  it("stores once a minute, and only when there was traffic", async () => {
    const { timings, record, stop } = started();
    await vi.advanceTimersByTimeAsync(REQUEST_TIMINGS_INTERVAL_MS);
    expect(record).not.toHaveBeenCalled();
    timings.record({ ...read, durationMs: 5 });
    await vi.advanceTimersByTimeAsync(REQUEST_TIMINGS_INTERVAL_MS - 1);
    expect(record).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(record).toHaveBeenCalledOnce();
    stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("stores what is left before the server stops", async () => {
    // Break caught: Next's own listener exits within milliseconds, before a
    // write started beside it can land.
    const { timings, record, signals, stopServer } = started();
    let finish!: () => void;
    record.mockReturnValueOnce(new Promise<void>((done) => (finish = done)));
    timings.record({ ...read, durationMs: 5 });
    signals.emit("SIGTERM", "SIGTERM");
    signals.emit("SIGTERM", "SIGTERM");
    await vi.advanceTimersByTimeAsync(10);
    expect(record).toHaveBeenCalledOnce();
    expect(stopServer).not.toHaveBeenCalled();
    finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(stopServer).toHaveBeenCalledExactlyOnceWith("SIGTERM");
  });

  it("stops the server when the last write fails or never answers", async () => {
    for (const outcome of [
      Promise.reject(new Error("down")),
      new Promise<void>(() => {})
    ]) {
      outcome.catch(() => undefined);
      const { timings, record, signals, stopServer } = started();
      record.mockReturnValue(outcome);
      timings.record({ ...read, durationMs: 5 });
      signals.emit("SIGTERM", "SIGTERM");
      await vi.advanceTimersByTimeAsync(REQUEST_TIMINGS_STOP_TIMEOUT_MS);
      expect(stopServer).toHaveBeenCalledOnce();
    }
  });

  it("leaves the signal alone when nothing else listens for it", () => {
    // Break caught: a listener of ours alone would keep the process running.
    expect(started(false).signals.listenerCount("SIGTERM")).toBe(0);
  });
});
