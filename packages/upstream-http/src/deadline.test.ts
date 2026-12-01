import { describe, expect, it, vi } from "vitest";

import { reportTimeout, requestDeadline } from "./index";

const never = () => new Promise<never>(() => undefined);

describe("requestDeadline", () => {
  it("ends a pending step that ignores the signal, and says the deadline did it", async () => {
    // Break caught: a fetch implementation, or a body stream, that never
    // honours its abort signal would hold the request open past the deadline.
    const deadline = requestDeadline(10);
    await expect(deadline.race(never())).rejects.toMatchObject({
      name: "TimeoutError"
    });
    expect(deadline.expired()).toBe(true);
    expect(deadline.signal.aborted).toBe(true);
  });

  it("passes a step that settles in time straight through", async () => {
    const deadline = requestDeadline(1_000);
    await expect(deadline.race(Promise.resolve("value"))).resolves.toBe(
      "value"
    );
    await expect(
      deadline.race(Promise.reject(new Error("own")))
    ).rejects.toThrow("own");
    expect(deadline.expired()).toBe(false);
  });

  it("ends on the caller's abort without calling it a timeout", async () => {
    const caller = new AbortController();
    const deadline = requestDeadline(1_000, caller.signal);
    const pending = deadline.race(never());
    caller.abort(new Error("caller_gone"));
    await expect(pending).rejects.toThrow("caller_gone");
    expect(deadline.expired()).toBe(false);
    expect(deadline.signal.aborted).toBe(true);
  });

  it("does not call a caller's own timeout this request's deadline", async () => {
    // A caller's AbortSignal.timeout is the caller's budget, not this
    // request's: the client throws the caller's reason, as it always has.
    const deadline = requestDeadline(1_000, AbortSignal.timeout(5));
    await expect(deadline.race(never())).rejects.toMatchObject({
      name: "TimeoutError"
    });
    expect(deadline.expired()).toBe(false);
  });

  it("rejects a step started after the deadline has already passed", async () => {
    const deadline = requestDeadline(5);
    await new Promise((resolve) => setTimeout(resolve, 20));
    await expect(deadline.race(Promise.resolve(1))).rejects.toMatchObject({
      name: "TimeoutError"
    });
  });

  it("refuses a deadline that is not a positive finite number", () => {
    expect(() => requestDeadline(0)).toThrow("invalid_request_deadline");
    expect(() => requestDeadline(Number.NaN)).toThrow(
      "invalid_request_deadline"
    );
  });
});

describe("reportTimeout", () => {
  it("survives a timeout observer that throws", () => {
    const observer = vi.fn(() => {
      throw new Error("logger down");
    });
    expect(() => reportTimeout(observer)).not.toThrow();
    expect(observer).toHaveBeenCalledOnce();
  });
});
