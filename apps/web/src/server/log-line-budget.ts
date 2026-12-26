export type LogLineBudget = {
  /**
   * Whether a line of this kind may still be written in this interval, and if
   * so how many were not since the last one. `kind` must come from a closed
   * set: each is remembered.
   */
  take(kind: string, limit: number): Readonly<{ suppressed: number }> | null;
};

/**
 * Bounds how many lines a public endpoint can put in the log, whoever calls it
 * and however often (#795). For lines whose requests are counted elsewhere:
 * `web_request_timings` still counts every one.
 */
export function createLogLineBudget(
  options: { intervalMs?: number; now?: () => number } = {}
): LogLineBudget {
  const intervalMs = options.intervalMs ?? 60_000;
  const now = options.now ?? (() => Date.now());
  const kinds = new Map<
    string,
    { since: number; written: number; suppressed: number }
  >();
  return {
    take(kind, limit) {
      const at = now();
      const known = kinds.get(kind) ?? { since: at, written: 0, suppressed: 0 };
      kinds.set(kind, known);
      if (at - known.since >= intervalMs) {
        known.since = at;
        known.written = 0;
      }
      if (known.written >= limit) {
        known.suppressed += 1;
        return null;
      }
      known.written += 1;
      const { suppressed } = known;
      known.suppressed = 0;
      return { suppressed };
    }
  };
}
