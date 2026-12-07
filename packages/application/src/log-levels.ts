import { errorFields } from "./error-fields";
import { currentCorrelationId } from "./throttle-attribution";

type LogRecord = Record<string, unknown>;

/**
 * The logger web, worker and application code write through: pino's own
 * levels, narrowed to the three it uses (#869). Which level a record gets:
 *
 * - `error`: the process cannot carry on as it was -- an uncaught exception
 *   or unhandled rejection, a failed start or stop.
 * - `warn`: something failed and the process carried on -- every
 *   `*_failed` and `*_blocked` record, a parser thread that died and was
 *   replaced, and a routine record (a tick, a job, a request) whose work
 *   threw, which is the record that carries `errorName` and `errorCode`.
 * - `info`: everything else, including an outcome the design expects
 *   (`cancelled`, `points_budget_low`, a run left waiting), throttling and
 *   pressure signals, and every routine tick.
 *
 * The level changes nothing about what a record may hold: the allowlist and
 * redaction run in the formatter, whatever the level. A failure record names
 * its cause with `errorFields` (class plus a code-authored identifier, #870),
 * never with the error's message.
 */
export type StructuredLogger = {
  info(value: LogRecord): void;
  warn(value: LogRecord): void;
  error(value: LogRecord): void;
};

/**
 * Writes a failure the process carried on from, at `warn`, with the error's
 * `errorFields`. Fields the record already sets come first, so the cause
 * always describes `error`. Inside a web request the record also carries the
 * request's `correlationId`, so it joins to that request's `http_request`
 * line (#861); a worker run's records are left as they were.
 */
export function logFailure(
  logger: Pick<StructuredLogger, "warn"> | undefined,
  record: LogRecord,
  error: unknown
): void {
  if (!logger) return;
  const correlationId = currentCorrelationId();
  logger.warn({
    ...(correlationId === undefined ? {} : { correlationId }),
    ...record,
    ...errorFields(error)
  });
}
