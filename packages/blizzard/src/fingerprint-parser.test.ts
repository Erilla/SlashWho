import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";

import { afterEach, describe, expect, it } from "vitest";

import { createBlizzardClient } from "./index";
import {
  createFingerprintParserPool,
  fingerprintFromBytes,
  type FingerprintParserPool,
  type ParserFallback,
  type ParserThreadDeath
} from "./fingerprint-parser";
import { fixtureResponse } from "./test-fixtures";

const encode = (value: unknown): ArrayBuffer => {
  const bytes = new TextEncoder().encode(
    typeof value === "string" ? value : JSON.stringify(value)
  );
  return bytes.buffer.slice(0);
};

// Break caught: a thread that reads an entry differently from the calling
// thread would change which characters match, and only under load.
const bodies: Record<string, unknown> = {
  "valid entries": {
    achievements: [
      { id: 1, completed_timestamp: 1_700_000_000_000 },
      { id: 2, completed_timestamp: 0 },
      { id: 3, completed_timestamp: -5 }
    ]
  },
  "entries missing a field or of the wrong type": {
    achievements: [
      { id: 1, completed_timestamp: 10 },
      { id: 2 },
      { completed_timestamp: 5 },
      { id: "3", completed_timestamp: 5 },
      { id: 4, completed_timestamp: null },
      null,
      7,
      [],
      { id: 5, completed_timestamp: 6 }
    ]
  },
  "a repeated id keeps the last": {
    achievements: [
      { id: 1, completed_timestamp: 10 },
      { id: 1, completed_timestamp: 20 }
    ]
  },
  "an empty list": { achievements: [] },
  "no achievements key": { other: [] },
  "achievements that is not a list": { achievements: {} },
  "a list at the top": [],
  "a scalar": 4,
  "a JSON null": null,
  "malformed JSON": "{ not json",
  "empty body": ""
};

describe("fingerprint parser pool", () => {
  let pool: FingerprintParserPool | undefined;
  afterEach(async () => {
    await pool?.close();
    pool = undefined;
  });

  it.each(Object.entries(bodies))(
    "reads %s exactly as the calling thread does",
    async (_name, body) => {
      pool = createFingerprintParserPool(2);
      await expect(pool.parse(encode(body))).resolves.toEqual(
        fingerprintFromBytes(encode(body))
      );
    }
  );

  it.each(["{ not json", "", '{"achievements":['])(
    "tells a body that is not JSON (%j) from another shape, on a thread and off it (#895)",
    async (body) => {
      pool = createFingerprintParserPool(1);
      await expect(pool.parse(encode(body))).resolves.toBe("malformed");
      await expect(pool.parse(encode({ other: 1 }))).resolves.toBeNull();
      const fallbacks: ParserFallback[] = [];
      const threadless = createFingerprintParserPool(1, {
        onFallback: (fallback) => fallbacks.push(fallback),
        createWorker: () => {
          throw new Error("no threads");
        }
      });
      await expect(threadless.parse(encode(body))).resolves.toBe("malformed");
      await expect(threadless.parse(encode({ other: 1 }))).resolves.toBeNull();
      expect(fallbacks).toHaveLength(2);
    }
  );

  it("keeps an available numeric zero distinct from a missing entry", async () => {
    pool = createFingerprintParserPool(1);
    const parsed = await pool.parse(
      encode({ achievements: [{ id: 2, completed_timestamp: 0 }] })
    );
    // The whole map: 2 is a measured zero, and nothing stands in for a miss.
    expect(parsed).toEqual(new Map([[2, 0]]));
  });

  it("answers many concurrent parses each with its own body", async () => {
    pool = createFingerprintParserPool(3);
    const parses = Array.from({ length: 40 }, (_, index) =>
      pool!.parse(
        encode({
          achievements: [{ id: index, completed_timestamp: index * 2 }]
        })
      )
    );
    const results = await Promise.all(parses);
    results.forEach((result, index) =>
      expect(result).toEqual(new Map([[index, index * 2]]))
    );
  });

  it("counts the parses its threads still owe (#877)", async () => {
    // The worker's process record reports this next to its loop delay, so a
    // backed-up pool can be told from a busy main thread.
    pool = createFingerprintParserPool(2);
    expect(pool.pendingParses()).toBe(0);
    const parses = Array.from({ length: 5 }, (_, index) =>
      pool!.parse(
        encode({ achievements: [{ id: index, completed_timestamp: 1 }] })
      )
    );
    expect(pool.pendingParses()).toBe(5);
    await Promise.all(parses);
    expect(pool.pendingParses()).toBe(0);
  });

  it("parses on the calling thread once closed", async () => {
    pool = createFingerprintParserPool(1);
    await pool.close();
    await expect(
      pool.parse(encode({ achievements: [{ id: 1, completed_timestamp: 2 }] }))
    ).resolves.toEqual(new Map([[1, 2]]));
  });

  it("gives a client the same fingerprint through the pool as without it", async () => {
    // Break caught: the pooled client path reading the body or the failure
    // classes differently from the default path.
    pool = createFingerprintParserPool(2);
    const key = {
      region: "eu",
      realm: "silvermoon",
      name: "sentinel"
    } as const;
    const make = (fingerprintParser?: typeof pool) =>
      createBlizzardClient({
        fetch: async (input: RequestInfo | URL) =>
          String(input).endsWith("/token")
            ? fixtureResponse("token-valid")
            : fixtureResponse("achievements-empty"),
        clientId: "id",
        clientSecret: "secret",
        baseUrl: "http://127.0.0.1:43101",
        ...(fingerprintParser ? { fingerprintParser } : {})
      });
    await expect(make(pool).getAchievementFingerprint(key)).resolves.toEqual(
      await make().getAchievementFingerprint(key)
    );

    const drifted = createBlizzardClient({
      fetch: async (input: RequestInfo | URL) =>
        String(input).endsWith("/token")
          ? fixtureResponse("token-valid")
          : new Response("{ not json"),
      clientId: "id",
      clientSecret: "secret",
      baseUrl: "http://127.0.0.1:43101",
      fingerprintParser: pool
    });
    await expect(drifted.getAchievementFingerprint(key)).rejects.toMatchObject({
      kind: "schema_drift"
    });
  });
});

describe("fingerprint parser pool thread death", () => {
  it("redoes a parse whose thread dies, and reports the death", async () => {
    // Break caught: a dead thread resolving null reads as schema drift, and a
    // handler that never resolves hangs the sweep.
    const deaths: ParserThreadDeath[] = [];
    const workers: Worker[] = [];
    const pool = createFingerprintParserPool(1, {
      onThreadDeath: (death) => deaths.push(death),
      createWorker: (source) => {
        const worker = new Worker(source, { eval: true });
        workers.push(worker);
        return worker;
      }
    });
    const large = {
      achievements: Array.from({ length: 200_000 }, (_, id) => ({
        id,
        completed_timestamp: id + 1
      }))
    };
    const expected = fingerprintFromBytes(encode(large));
    const pending = pool.parse(encode(large));
    await workers[0]!.terminate();
    await expect(pending).resolves.toEqual(expected);
    expect(deaths).toEqual([
      {
        reason: "thread_exit",
        error: undefined,
        // terminate()'s exit code is not the same on every platform.
        exitCode: expect.any(Number),
        pendingParses: 1,
        poolThreads: 0,
        poolPendingParses: 0
      }
    ]);
    await pool.close();
  });

  it("reports a thread error once, with the error and no exit code, and still parses", async () => {
    // Break caught: 'error' is followed by 'exit', so a listener per event
    // would log one loss twice; and the error class was discarded (#871).
    const deaths: ParserThreadDeath[] = [];
    const fakes: FakeWorker[] = [];
    const pool = createFingerprintParserPool(2, {
      onThreadDeath: (death) => deaths.push(death),
      createWorker: () => {
        const fake = new FakeWorker();
        fakes.push(fake);
        return asWorker(fake);
      }
    });
    const first = pool.parse(encode(small));
    const second = pool.parse(encode(small));
    const failure = new RangeError("out of memory in /srv/app/report.json");
    fakes[0]!.emit("error", failure);
    fakes[0]!.emit("exit", 1);
    await expect(first).resolves.toEqual(new Map([[7, 70]]));
    expect(deaths).toEqual([
      {
        reason: "thread_error",
        error: failure,
        exitCode: null,
        pendingParses: 1,
        poolThreads: 1,
        poolPendingParses: 1
      }
    ]);

    fakes[1]!.emit("exit", 134);
    await expect(second).resolves.toEqual(new Map([[7, 70]]));
    expect(deaths).toHaveLength(2);
    expect(deaths[1]).toEqual({
      reason: "thread_exit",
      error: undefined,
      exitCode: 134,
      pendingParses: 1,
      poolThreads: 0,
      poolPendingParses: 0
    });
    await pool.close();
  });

  it("still redoes a dead thread's parses when the death reporter throws", async () => {
    // Break caught: a reporter that throws after the thread is marked dead
    // left its parses unsettled forever, hanging the sweep, and escaped the
    // worker's listener as an uncaught exception (#957 review).
    const fakes: FakeWorker[] = [];
    const pool = createFingerprintParserPool(1, {
      onThreadDeath: () => {
        throw new Error("logger broke");
      },
      createWorker: () => {
        const fake = new FakeWorker();
        fakes.push(fake);
        return asWorker(fake);
      }
    });
    const pending = pool.parse(encode(small));
    expect(() => fakes[0]!.emit("exit", 1)).not.toThrow();
    await expect(pending).resolves.toEqual(new Map([[7, 70]]));
    await pool.close();
  });

  it("reports nothing for the threads close() ends", async () => {
    const deaths: ParserThreadDeath[] = [];
    const pool = createFingerprintParserPool(1, {
      onThreadDeath: (death) => deaths.push(death),
      createWorker: () => asWorker(new FakeWorker())
    });
    const pending = pool.parse(encode(small));
    await pool.close();
    await expect(pending).resolves.toEqual(new Map([[7, 70]]));
    expect(deaths).toEqual([]);
  });
});

describe("fingerprint parser pool fallback", () => {
  it("reports each parse a thread could not start for, and parses it here", async () => {
    // Break caught: a pool that can never start a thread parsed every body on
    // the main thread and said nothing, like the pre-#754 worker (#871).
    const fallbacks: ParserFallback[] = [];
    const failure = new Error("ERR_WORKER_INIT_FAILED");
    const pool = createFingerprintParserPool(2, {
      onFallback: (fallback) => fallbacks.push(fallback),
      createWorker: () => {
        throw failure;
      }
    });
    await expect(pool.parse(encode(small))).resolves.toEqual(
      new Map([[7, 70]])
    );
    await expect(pool.parse(encode(small))).resolves.toEqual(
      new Map([[7, 70]])
    );
    const expected: ParserFallback = {
      reason: "spawn_failed",
      error: failure,
      poolThreads: 0,
      poolPendingParses: 0
    };
    expect(fallbacks).toEqual([expected, expected]);
    await pool.close();
  });

  it("reports a body that could not be handed to its thread, and parses it here", async () => {
    const fallbacks: ParserFallback[] = [];
    const failure = new TypeError("could not clone");
    const pool = createFingerprintParserPool(1, {
      onFallback: (fallback) => fallbacks.push(fallback),
      createWorker: () =>
        asWorker(
          new FakeWorker(() => {
            throw failure;
          })
        )
    });
    await expect(pool.parse(encode(small))).resolves.toEqual(
      new Map([[7, 70]])
    );
    expect(fallbacks).toEqual([
      {
        reason: "post_failed",
        error: failure,
        poolThreads: 1,
        poolPendingParses: 0
      }
    ]);
    await pool.close();
  });

  it("still parses when the fallback reporter throws", async () => {
    // Break caught: a throwing reporter made parse() throw synchronously on
    // spawn_failed and reject on post_failed (#957 review).
    const broken = () => {
      throw new Error("logger broke");
    };
    const cannotStart = createFingerprintParserPool(1, {
      onFallback: broken,
      createWorker: () => {
        throw new Error("ERR_WORKER_INIT_FAILED");
      }
    });
    await expect(cannotStart.parse(encode(small))).resolves.toEqual(
      new Map([[7, 70]])
    );
    await cannotStart.close();

    const refuses = createFingerprintParserPool(1, {
      onFallback: broken,
      createWorker: () =>
        asWorker(
          new FakeWorker(() => {
            throw new TypeError("could not clone");
          })
        )
    });
    await expect(refuses.parse(encode(small))).resolves.toEqual(
      new Map([[7, 70]])
    );
    await refuses.close();
  });

  it("reports nothing for a parse after close()", async () => {
    const fallbacks: ParserFallback[] = [];
    const pool = createFingerprintParserPool(1, {
      onFallback: (fallback) => fallbacks.push(fallback)
    });
    await pool.close();
    await expect(pool.parse(encode(small))).resolves.toEqual(
      new Map([[7, 70]])
    );
    expect(fallbacks).toEqual([]);
  });
});

describe("fingerprint parser pool thread usage (#959)", () => {
  /** A pool of scripted threads, in the order they start. */
  function scriptedPool(size: number) {
    const fakes: FakeWorker[] = [];
    const pool = createFingerprintParserPool(size, {
      createWorker: () => {
        const fake = new FakeWorker();
        fakes.push(fake);
        return asWorker(fake);
      }
    });
    return { pool, fakes };
  }

  it("reads nothing before a thread starts, and a real thread's busy time after", async () => {
    const pool = createFingerprintParserPool(1);
    expect(pool.threadUsage()).toEqual({ active: 0, idle: 0, parses: 0 });
    const large = {
      achievements: Array.from({ length: 50_000 }, (_, id) => ({
        id,
        completed_timestamp: id + 1
      }))
    };
    await pool.parse(encode(large));
    const usage = pool.threadUsage();
    expect(usage.active).toBeGreaterThan(0);
    expect(usage.parses).toBe(1);
    await pool.close();
  });

  it("sums every thread and counts the parses they were given", () => {
    const { pool, fakes } = scriptedPool(2);
    void pool.parse(encode(small));
    void pool.parse(encode(small));
    void pool.parse(encode(small));
    fakes[0]!.loop = { active: 30, idle: 70 };
    fakes[1]!.loop = { active: 5, idle: 45 };
    expect(pool.threadUsage()).toEqual({ active: 35, idle: 115, parses: 3 });
  });

  it("keeps a dead thread's time when another replaces it", async () => {
    // Break caught: an exited thread reads as zeros, so summing live threads
    // alone makes the total fall and a delivery's delta come out negative.
    const { pool, fakes } = scriptedPool(1);
    const first = pool.parse(encode(small));
    fakes[0]!.loop = { active: 30, idle: 70 };
    // Its reply is the last time the pool sees the thread alive.
    fakes[0]!.emit("message", { id: 0, pairs: null });
    await first;
    fakes[0]!.loop = { active: 0, idle: 0 };
    fakes[0]!.emit("error", new Error("died"));
    fakes[0]!.emit("exit", 1);
    expect(pool.threadUsage()).toEqual({ active: 30, idle: 70, parses: 1 });

    void pool.parse(encode(small));
    fakes[1]!.loop = { active: 4, idle: 6 };
    expect(pool.threadUsage()).toEqual({ active: 34, idle: 76, parses: 2 });
  });

  it("ignores the reading of a thread that is being terminated", async () => {
    // Break caught: Node 22 reads a terminating thread as idle -1 with all of
    // its idle time counted as active.
    const { pool, fakes } = scriptedPool(1);
    void pool.parse(encode(small));
    fakes[0]!.loop = { active: 30, idle: 70 };
    pool.threadUsage();
    fakes[0]!.loop = { active: 101, idle: -1 };
    expect(pool.threadUsage()).toMatchObject({ active: 30, idle: 70 });
  });

  it("keeps the total after close(), counting no parse run here", async () => {
    const { pool, fakes } = scriptedPool(1);
    void pool.parse(encode(small));
    fakes[0]!.loop = { active: 30, idle: 70 };
    const closing = pool.close();
    fakes[0]!.loop = { active: 0, idle: 0 };
    await closing;
    await pool.parse(encode(small));
    expect(pool.threadUsage()).toEqual({ active: 30, idle: 70, parses: 1 });
  });

  it("does not count a parse its thread would not accept", async () => {
    const pool = createFingerprintParserPool(1, {
      createWorker: () =>
        asWorker(
          new FakeWorker(() => {
            throw new TypeError("could not clone");
          })
        )
    });
    await pool.parse(encode(small));
    expect(pool.threadUsage().parses).toBe(0);
    await pool.close();
  });
});

/** A stand-in thread that never answers, so a test decides how it ends. */
class FakeWorker extends EventEmitter {
  loop = { active: 0, idle: 0 };
  readonly performance = {
    eventLoopUtilization: () => ({ ...this.loop, utilization: 0 })
  };
  constructor(private readonly onPost?: () => void) {
    super();
  }
  postMessage() {
    this.onPost?.();
  }
  ref() {}
  unref() {}
  async terminate() {
    this.emit("exit", 1);
    return 1;
  }
}

const asWorker = (fake: FakeWorker) => fake as unknown as Worker;

const small = { achievements: [{ id: 7, completed_timestamp: 70 }] };

describe("fingerprint parser pool shutdown", () => {
  it("lets a process exit without close()", () => {
    // Break caught: a message listener added after unref() re-refs the thread
    // on Node 22, so a worker that swept once never finishes shutting down.
    const script = `
      import { createFingerprintParserPool } from ${JSON.stringify(new URL("./fingerprint-parser.ts", import.meta.url).href)};
      const pool = createFingerprintParserPool(2);
      const body = new TextEncoder().encode('{"achievements":[]}').buffer;
      console.log((await pool.parse(body)).size);
    `;
    const scriptPath = join(mkdtempSync(join(tmpdir(), "parser-")), "exit.mjs");
    writeFileSync(scriptPath, script);
    const result = spawnSync(
      process.execPath,
      ["--import", "tsx", scriptPath],
      {
        cwd: fileURLToPath(new URL("..", import.meta.url)),
        encoding: "utf8",
        timeout: 20_000
      }
    );
    expect(result.error ?? result.stderr).toBeFalsy();
    expect(result.stdout.trim()).toBe("0");
    expect(result.status).toBe(0);
  });
});
