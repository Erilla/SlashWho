import type { StructuredLogger } from "../log-levels";

export type LogLevel = keyof StructuredLogger;

const levels = new WeakMap<object, LogLevel>();

/**
 * A logger whose every record, at any level, goes to `push`, so a test's
 * record list reads exactly as before #869. `levelOf` says which level a
 * pushed record was written at.
 */
export function recordingLogger(
  push: (record: Record<string, unknown>) => unknown
): StructuredLogger {
  const at = (level: LogLevel) => (record: Record<string, unknown>) => {
    levels.set(record, level);
    push(record);
  };
  return { info: at("info"), warn: at("warn"), error: at("error") };
}

export function levelOf(record: object | undefined): LogLevel | undefined {
  return record === undefined ? undefined : levels.get(record);
}
