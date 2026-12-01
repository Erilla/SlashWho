/**
 * One upstream request's own deadline (#893). The caller's signal says when
 * the caller has given up; this says when the request has taken too long,
 * whoever is waiting. The two are kept apart so a client can throw the
 * caller's reason for the first and report a `timeout` failure for the
 * second, which a caller then retries or keeps as a limitation like any other
 * transient failure.
 */
export type RequestDeadline = Readonly<{
  /** Aborts on the caller's signal or on the deadline, whichever is first. */
  signal: AbortSignal;
  /**
   * Whether this request's own deadline ended it. False when the caller's
   * signal aborted first, even if the caller's reason was itself a timeout.
   */
  expired(): boolean;
  /**
   * Settles with `step`, or rejects with the signal's reason as soon as the
   * signal aborts. A fetch implementation or body stream that ignores its
   * signal therefore cannot hold the request past the deadline. `step` is
   * still awaited in the background, so its late failure is never unhandled.
   */
  race<T>(step: Promise<T>): Promise<T>;
}>;

/** Observes a request that its own deadline ended. */
export type TimeoutObserver = () => void;

export function requestDeadline(
  deadlineMs: number,
  caller?: AbortSignal
): RequestDeadline {
  if (!Number.isFinite(deadlineMs) || deadlineMs <= 0) {
    throw new Error("invalid_request_deadline");
  }
  const own = AbortSignal.timeout(deadlineMs);
  const signal = caller ? AbortSignal.any([caller, own]) : own;
  return {
    signal,
    expired: () => own.aborted && !caller?.aborted,
    race<T>(step: Promise<T>): Promise<T> {
      return new Promise<T>((resolve, reject) => {
        const abort = () => reject(signal.reason);
        if (signal.aborted) {
          step.catch(() => undefined);
          abort();
          return;
        }
        signal.addEventListener("abort", abort, { once: true });
        step.then(resolve, reject).finally(() => {
          signal.removeEventListener("abort", abort);
        });
      });
    }
  };
}

/**
 * Like `reportThrottle`: a counter must never change what a client returns,
 * so an observer that throws is swallowed.
 */
export function reportTimeout(onTimeout: TimeoutObserver | undefined): void {
  try {
    onTimeout?.();
  } catch {
    // Intentionally ignored; see above.
  }
}
