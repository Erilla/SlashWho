import { describe, expect, it, vi } from "vitest";

import {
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
