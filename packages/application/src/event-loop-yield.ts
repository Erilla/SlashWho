/**
 * Lets the event loop turn once: queued I/O and other requests run before the
 * caller goes on. A resolved promise would not do, because microtasks all run
 * before the loop moves.
 */
export function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}
