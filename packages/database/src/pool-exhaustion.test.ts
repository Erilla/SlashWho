import { AsyncLocalStorage } from "node:async_hooks";
import { Pool, type PoolClient } from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  createExhaustionAwarePool,
  DatabasePoolExhaustedError,
  isDatabasePoolExhausted,
  isPoolAcquisitionTimeout,
  POOL_ACQUISITION_TIMEOUT_MESSAGE
} from "./pool-exhaustion";

describe("pool exhaustion classification", () => {
  it("recognises pg-pool's queued-checkout timeout and nothing else", () => {
    expect(
      isPoolAcquisitionTimeout(new Error(POOL_ACQUISITION_TIMEOUT_MESSAGE))
    ).toBe(true);
    // A connection slow to open is an unreachable database, not a full pool.
    expect(
      isPoolAcquisitionTimeout(
        new Error("Connection terminated due to connection timeout")
      )
    ).toBe(false);
    expect(isPoolAcquisitionTimeout(POOL_ACQUISITION_TIMEOUT_MESSAGE)).toBe(
      false
    );
  });

  it("carries a closed code and no driver text", () => {
    const error = new DatabasePoolExhaustedError();
    expect(error.name).toBe("DatabasePoolExhaustedError");
    expect(error.code).toBe("db_pool_exhausted");
    expect(error.message).toBe("db_pool_exhausted");
  });

  it("finds the typed error through a cause chain", () => {
    const wrapped = new Error("outer", {
      cause: new Error("middle", { cause: new DatabasePoolExhaustedError() })
    });
    expect(isDatabasePoolExhausted(wrapped)).toBe(true);
    expect(isDatabasePoolExhausted(new Error("other"))).toBe(false);
    expect(isDatabasePoolExhausted(undefined)).toBe(false);
  });
});

describe("pool exhaustion across copies of this module (#819)", () => {
  it("recognises an error thrown by another copy's class", async () => {
    // Break caught: with `instanceof`, a container built by the proxy's copy
    // threw an error the routes' copy did not know, so the reader got a 500
    // and the timeout went uncounted.
    vi.resetModules();
    const proxy = await import("./pool-exhaustion");
    vi.resetModules();
    const routes = await import("./pool-exhaustion");
    expect(proxy.DatabasePoolExhaustedError).not.toBe(
      routes.DatabasePoolExhaustedError
    );
    const error = new proxy.DatabasePoolExhaustedError();
    expect(error).not.toBeInstanceOf(routes.DatabasePoolExhaustedError);
    expect(routes.isDatabasePoolExhausted(error)).toBe(true);
    expect(
      routes.isDatabasePoolExhausted(new Error("outer", { cause: error }))
    ).toBe(true);
  });

  it("does not take a lookalike name without the closed code", () => {
    const lookalike = Object.assign(new Error("x"), {
      name: "DatabasePoolExhaustedError"
    });
    expect(isDatabasePoolExhausted(lookalike)).toBe(false);
  });
});

describe("pool checkout wait (#879)", () => {
  afterEach(() => vi.restoreAllMocks());

  /**
   * A pool whose checkouts resolve after `delayMs` on a clock the test turns,
   * without a database: `super.connect` is pg-pool's own, replaced here.
   */
  function fakePool(outcome: "client" | "timeout") {
    let now = 1_000;
    const fakeClient = { release: () => undefined } as unknown as PoolClient;
    vi.spyOn(Pool.prototype, "connect").mockImplementation(function (
      this: Pool,
      callback?: (
        error: Error | undefined,
        client: PoolClient | undefined,
        done: () => void
      ) => void
    ) {
      const settle = new Promise<PoolClient>((resolve, reject) =>
        setTimeout(() => {
          now += 250;
          if (outcome === "client") resolve(fakeClient);
          else reject(new Error(POOL_ACQUISITION_TIMEOUT_MESSAGE));
        }, 0)
      );
      if (!callback) return settle;
      settle.then(
        (client) => callback(undefined, client, () => undefined),
        (error: Error) => callback(error, undefined, () => undefined)
      );
      return undefined as never;
    } as never);
    const checkouts: unknown[] = [];
    const onExhausted = vi.fn();
    const pool = createExhaustionAwarePool(
      { max: 1 },
      {
        onError: () => undefined,
        onExhausted,
        onCheckout: (checkout) => void checkouts.push(checkout),
        monotonic: () => now
      }
    );
    return { pool, checkouts, onExhausted, fakeClient };
  }

  it("reports how long a promise checkout waited, and the pool it found", async () => {
    // Break caught: without a checkout hook the wait for a free client is
    // only ever seen inside dbMs, indistinguishable from statement time.
    const { pool, checkouts, fakeClient } = fakePool("client");
    await expect(pool.connect()).resolves.toBe(fakeClient);
    expect(checkouts).toEqual([
      { waitMs: 250, waitingCount: 0, totalCount: 0 }
    ]);
  });

  it("reports a callback checkout, which is how Pool.query gets its client", async () => {
    // Break caught: timing only the promise form would miss every direct
    // repository query, which checks out through the callback.
    const { pool, checkouts } = fakePool("client");
    await new Promise<void>((resolve) =>
      pool.connect(() => {
        resolve();
      })
    );
    expect(checkouts).toEqual([
      { waitMs: 250, waitingCount: 0, totalCount: 0 }
    ]);
  });

  it("reports the wait of a checkout that timed out, then counts it as exhausted", async () => {
    // Break caught: the slowest wait of all, a whole acquisition timeout,
    // would otherwise be the one checkout missing from dbPoolWaitMs.
    const { pool, checkouts, onExhausted } = fakePool("timeout");
    await expect(pool.connect()).rejects.toBeInstanceOf(
      DatabasePoolExhaustedError
    );
    expect(checkouts).toEqual([
      { waitMs: 250, waitingCount: 0, totalCount: 0 }
    ]);
    expect(onExhausted).toHaveBeenCalledOnce();
  });

  it("still counts exhaustion when given only the exhaustion observer", async () => {
    const { pool } = fakePool("timeout");
    void pool;
    const onExhausted = vi.fn();
    const bare = createExhaustionAwarePool(
      { max: 1 },
      { onError: () => undefined, onExhausted }
    );
    await expect(bare.connect()).rejects.toBeInstanceOf(
      DatabasePoolExhaustedError
    );
    expect(onExhausted).toHaveBeenCalledOnce();
  });
});

describe("checkout attribution across a release (#879)", () => {
  afterEach(() => vi.restoreAllMocks());

  it("reports a queued callback checkout in the context that asked, not the one that released", async () => {
    // Break caught: pg-pool hands a queued client over inside the releasing
    // request's callback, so the waiter's wait was charged to the holder and
    // the waiter's record carried no wait at all (CI on #943).
    const context = new AsyncLocalStorage<string>();
    let release: (() => void) | undefined;
    vi.spyOn(Pool.prototype, "connect").mockImplementation(function (
      this: Pool,
      callback?: (
        error: Error | undefined,
        client: PoolClient | undefined,
        done: () => void
      ) => void
    ) {
      // The client comes back from whoever releases it, in their context.
      release = () =>
        context.run("holder", () =>
          callback!(undefined, {} as PoolClient, () => undefined)
        );
      return undefined as never;
    } as never);
    const seen: Array<string | undefined> = [];
    const pool = createExhaustionAwarePool(
      { max: 1 },
      {
        onError: () => undefined,
        onCheckout: () => void seen.push(context.getStore())
      }
    );
    const continued = new Promise<string | undefined>((resolve) =>
      context.run("waiter", () =>
        pool.connect(() => resolve(context.getStore()))
      )
    );
    release!();
    await expect(continued).resolves.toBe("waiter");
    expect(seen).toEqual(["waiter"]);
  });
});
