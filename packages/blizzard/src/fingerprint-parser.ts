import { Worker } from "node:worker_threads";

import { finiteNumber, record as valueRecord } from "@slashwho/upstream-http";

import type { AchievementFingerprint } from "./types";

export function fingerprintFromResponse(
  value: unknown
): AchievementFingerprint | null {
  const response = valueRecord(value);
  if (!response || !Array.isArray(response.achievements)) return null;

  const fingerprint = new Map<number, number>();
  for (const achievement of response.achievements) {
    const entry = valueRecord(achievement);
    const id = entry && finiteNumber(entry.id);
    const timestamp = entry && finiteNumber(entry.completed_timestamp);
    if (id !== null && timestamp !== null) fingerprint.set(id, timestamp);
  }
  return fingerprint;
}

/**
 * What a body parsed to: the fingerprint, `null` for JSON of another shape,
 * as `fingerprintFromResponse` reports it, or `"malformed"` for a body that
 * is not JSON at all, such as one cut short (#895).
 */
export type ParsedFingerprint = AchievementFingerprint | "malformed" | null;

/** Parses an achievements body on the calling thread. */
export function fingerprintFromBytes(body: ArrayBuffer): ParsedFingerprint {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder().decode(body));
  } catch {
    return "malformed";
  }
  return fingerprintFromResponse(value);
}

/** Parses an achievements body, wherever the work runs. */
export interface FingerprintParser {
  parse(body: ArrayBuffer): Promise<ParsedFingerprint>;
  /** Parses handed to a thread and not yet answered, across every thread. */
  pendingParses?(): number;
}

/**
 * What the pool's threads have done since it was created (#959), summed over
 * every thread it ever had. Each figure only grows, so two readings can be
 * subtracted across a thread's death or `close()`.
 */
export type ParserThreadUsage = {
  /** Milliseconds the threads' event loops were busy, as Node's `active`. */
  active: number;
  /** Milliseconds they waited for work, as Node's `idle`. */
  idle: number;
  /** Parses handed to a thread; one run on the calling thread is not. */
  parses: number;
};

export interface FingerprintParserPool extends FingerprintParser {
  /** Ends the pool's threads. Parsing after this runs on the calling thread. */
  close(): Promise<void>;
  pendingParses(): number;
  /**
   * The threads' cumulative event-loop time. A thread that dies counts up to
   * its last reading, taken at each reply and each call here, so the parse it
   * died in may be missing.
   */
  threadUsage(): ParserThreadUsage;
}

/**
 * The thread's whole program, as source rather than a file. A file would have
 * to survive the web bundler, the worker's `tsx` runtime and the test runner
 * alike; a string is loaded the same way by all of them. It must match
 * `fingerprintFromResponse` and is tested against it. The reply is a flat
 * `[id, timestamp, id, timestamp, ...]` array handed back without a copy, so
 * the 1.9 MB object graph never crosses the thread boundary. `null` is a body
 * that is not the expected shape, and `"malformed"` one that is not JSON.
 */
const WORKER_SOURCE = `
const { parentPort } = require("node:worker_threads");
const decoder = new TextDecoder();
const isRecord = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
parentPort.on("message", ({ id, body }) => {
  let response;
  try {
    response = JSON.parse(decoder.decode(body));
  } catch {
    parentPort.postMessage({ id, pairs: "malformed" });
    return;
  }
  try {
    if (!isRecord(response) || !Array.isArray(response.achievements)) {
      parentPort.postMessage({ id, pairs: null });
      return;
    }
    const source = response.achievements;
    const pairs = new Float64Array(source.length * 2);
    let length = 0;
    for (const entry of source) {
      if (!isRecord(entry)) continue;
      const { id: achievementId, completed_timestamp: timestamp } = entry;
      if (
        typeof achievementId !== "number" || !Number.isFinite(achievementId) ||
        typeof timestamp !== "number" || !Number.isFinite(timestamp)
      ) continue;
      pairs[length++] = achievementId;
      pairs[length++] = timestamp;
    }
    parentPort.postMessage({ id, pairs: pairs.subarray(0, length) }, [pairs.buffer]);
  } catch {
    parentPort.postMessage({ id, pairs: null });
  }
});
`;

const defaultWorker = (source: string): Worker =>
  new Worker(source, { eval: true });

type Pending = {
  body: ArrayBuffer;
  resolve: (value: ParsedFingerprint) => void;
};

type PoolThread = {
  worker: Worker;
  pending: Map<number, Pending>;
  dead: boolean;
  /** The last believable event-loop reading; see `readLoop`. */
  loop: { active: number; idle: number };
};

/**
 * A thread the pool lost while open. `reason` says which event ended it: an
 * uncaught `error` (whose `exitCode` is not known yet, so `null`) or an `exit`
 * with no error before it. `error` is the thread's error, handed over so the
 * owner can classify it; it carries a message that must never be logged.
 * `pendingParses` are this thread's, now redone on the calling thread;
 * `poolThreads` and `poolPendingParses` are what the rest of the pool holds.
 */
export type ParserThreadDeath = {
  reason: "thread_error" | "thread_exit";
  error: unknown;
  exitCode: number | null;
  pendingParses: number;
  poolThreads: number;
  poolPendingParses: number;
};

/**
 * A parse the open pool ran on the calling thread because no thread could
 * take it: one could not be started (`spawn_failed`) or would not accept the
 * body (`post_failed`). `error` is handed over to classify, never to log.
 */
export type ParserFallback = {
  reason: "spawn_failed" | "post_failed";
  error: unknown;
  poolThreads: number;
  poolPendingParses: number;
};

/**
 * Brings `thread.loop` up to date. Node reads a thread that has exited as
 * zeros and one being terminated as idle -1 with its idle time counted as
 * active, so a reading in which either figure fell is not believed.
 */
function readLoop(thread: PoolThread): PoolThread["loop"] {
  if (!thread.dead) {
    const { active, idle } = thread.worker.performance.eventLoopUtilization();
    if (active >= thread.loop.active && idle >= thread.loop.idle)
      thread.loop = { active, idle };
  }
  return thread.loop;
}

/**
 * Parses achievements bodies on `size` worker threads. The main thread only
 * hands a body over and builds the small map from what comes back.
 *
 * A thread that dies leaves its parses to be redone on the calling thread, so
 * a broken pool costs speed and never a verdict. The threads are `unref`ed, and the
 * owner should still `close()` the pool at shutdown rather than rely on that.
 */
export function createFingerprintParserPool(
  size: number,
  options: {
    /**
     * Called once for each thread that dies while the pool is open. Its
     * parses are redone on the calling thread, so without this a pool that
     * cannot run would look like a working one.
     */
    onThreadDeath?: (death: ParserThreadDeath) => void;
    /**
     * Called for each parse the open pool runs on the calling thread instead
     * of a thread. Once per parse: a pool that cannot start threads calls it
     * for every body, so the owner limits what it logs.
     */
    onFallback?: (fallback: ParserFallback) => void;
    /** Starts a thread; replaced only by tests that need to kill one. */
    createWorker?: (source: string) => Worker;
  } = {}
): FingerprintParserPool {
  const threads: PoolThread[] = [];
  // The final loop readings of threads the pool has lost.
  const lost = { active: 0, idle: 0 };
  let threadParses = 0;
  let nextId = 0;
  let closed = false;

  function spawn(): PoolThread {
    const worker = (options.createWorker ?? defaultWorker)(WORKER_SOURCE);
    const thread: PoolThread = {
      worker,
      pending: new Map(),
      dead: false,
      loop: { active: 0, idle: 0 }
    };
    worker.on(
      "message",
      (message: { id: number; pairs: Float64Array | "malformed" | null }) => {
        const pending = thread.pending.get(message.id);
        if (!pending) return;
        thread.pending.delete(message.id);
        readLoop(thread);
        if (thread.pending.size === 0) worker.unref();
        const { pairs } = message;
        if (pairs === null || pairs === "malformed") {
          pending.resolve(pairs);
          return;
        }
        const fingerprint = new Map<number, number>();
        for (let index = 0; index < pairs.length; index += 2) {
          fingerprint.set(pairs[index]!, pairs[index + 1]!);
        }
        pending.resolve(fingerprint);
      }
    );
    // 'error' is followed by 'exit', and a thread is lost once: whichever
    // comes first names the reason.
    const fail = (
      death: Pick<ParserThreadDeath, "reason" | "error" | "exitCode">
    ) => {
      if (thread.dead) return;
      thread.dead = true;
      lost.active += thread.loop.active;
      lost.idle += thread.loop.idle;
      if (!closed)
        report(() =>
          options.onThreadDeath?.({
            ...death,
            pendingParses: thread.pending.size,
            poolThreads: liveThreads(),
            poolPendingParses: pendingParses()
          })
        );
      for (const pending of thread.pending.values()) {
        pending.resolve(fingerprintFromBytes(pending.body));
      }
      thread.pending.clear();
    };
    worker.on("error", (error: unknown) =>
      fail({ reason: "thread_error", error, exitCode: null })
    );
    worker.on("exit", (exitCode: number) =>
      fail({ reason: "thread_exit", error: undefined, exitCode })
    );
    // Last, on purpose: on Node 22 adding a "message" listener refs the thread
    // again, so an earlier unref would be silently undone. `parse` refs it
    // for as long as it has a parse pending.
    worker.unref();
    return thread;
  }

  // A reporter is the owner's logging, and a broken one must cost a record,
  // never a parse: a throw here would leave a dead thread's parses unsettled,
  // or fail the parse that fell back.
  function report(call: () => void): void {
    try {
      call();
    } catch {
      // Dropped on purpose; see above.
    }
  }

  function liveThreads(): number {
    return threads.filter((thread) => !thread.dead).length;
  }

  function pendingParses(): number {
    return threads.reduce(
      (sum, thread) => (thread.dead ? sum : sum + thread.pending.size),
      0
    );
  }

  function fallBack(
    reason: ParserFallback["reason"],
    error: unknown,
    body: ArrayBuffer
  ): ParsedFingerprint {
    report(() =>
      options.onFallback?.({
        reason,
        error,
        poolThreads: liveThreads(),
        poolPendingParses: pendingParses()
      })
    );
    return fingerprintFromBytes(body);
  }

  function pick(): PoolThread | undefined {
    for (let index = threads.length - 1; index >= 0; index -= 1) {
      if (threads[index]!.dead) threads.splice(index, 1);
    }
    if (threads.length < size) {
      const thread = spawn();
      threads.push(thread);
      return thread;
    }
    return threads.reduce((least, thread) =>
      thread.pending.size < least.pending.size ? thread : least
    );
  }

  return {
    parse(body) {
      if (closed) return Promise.resolve(fingerprintFromBytes(body));
      let thread: PoolThread | undefined;
      try {
        thread = pick();
      } catch (error) {
        return Promise.resolve(fallBack("spawn_failed", error, body));
      }
      if (!thread) return Promise.resolve(fingerprintFromBytes(body));

      const id = nextId++;
      return new Promise((resolve) => {
        // Transferring detaches `body`, so the thread that dies mid-parse
        // needs its own copy to redo the work; the copy is only kept until
        // the reply arrives. A 1.9 MB copy is a memcpy, not a parse.
        const retained = body.slice(0);
        // Held open only while it owes a reply: a thread nobody is waiting on
        // must not keep the process alive, and one somebody is waiting on must.
        if (thread.pending.size === 0) thread.worker.ref();
        thread.pending.set(id, { body: retained, resolve });
        try {
          thread.worker.postMessage({ id, body }, [body]);
          threadParses += 1;
        } catch (error) {
          thread.pending.delete(id);
          // Ref'd above for this parse; nothing else owes a reply.
          if (thread.pending.size === 0) thread.worker.unref();
          resolve(fallBack("post_failed", error, retained));
        }
      });
    },
    pendingParses,
    threadUsage() {
      const usage = { ...lost, parses: threadParses };
      for (const thread of threads) {
        // Already in `lost`, though not yet dropped from the list.
        if (thread.dead) continue;
        const { active, idle } = readLoop(thread);
        usage.active += active;
        usage.idle += idle;
      }
      return usage;
    },
    async close() {
      closed = true;
      // The last chance: a thread cannot be read once it is terminating.
      threads.forEach(readLoop);
      await Promise.all(threads.map((thread) => thread.worker.terminate()));
    }
  };
}
