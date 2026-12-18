import { isUpstreamFailure } from "@slashwho/upstream-http";

/**
 * Why a discovery read failed (#882). The upstream kinds are the provider
 * client's own; `timeout` is a transient failure its request deadline ended,
 * and `non_upstream` is anything thrown from outside the upstream path, such
 * as a database write between reads.
 */
export type SweepFailureKind =
  | "transient"
  | "timeout"
  | "not_found"
  | "forbidden"
  | "schema_drift"
  | "non_upstream";

/** An upstream HTTP status reduced to its class; `none` when it had none. */
export type UpstreamStatusClass = "4xx" | "5xx" | "none";

/**
 * A failure's closed cause, carried beside a failure outcome. `cause` holds
 * the thrown value only for `non_upstream`, so the caller can name it with
 * its own bounded error fields. Never logged as is.
 */
export type FailureCause = Readonly<{
  failure: SweepFailureKind;
  status: UpstreamStatusClass;
  cause?: unknown;
}>;

function statusClass(status: number | undefined): UpstreamStatusClass {
  if (status === undefined) return "none";
  if (status >= 400 && status < 500) return "4xx";
  if (status >= 500 && status < 600) return "5xx";
  return "none";
}

/**
 * Names why a read failed, as a closed kind and status class (#882). Never the
 * message, URL or body: a thrown value outside the upstream path is only
 * `non_upstream`, and the caller names it with its own bounded error fields.
 */
export function failureCause(error: unknown): Readonly<{
  failure: SweepFailureKind;
  status: UpstreamStatusClass;
}> {
  if (!isUpstreamFailure(error)) {
    return { failure: "non_upstream", status: "none" };
  }
  switch (error.kind) {
    case "schema_drift":
      return { failure: "schema_drift", status: "none" };
    // A refusal or a missing resource is an HTTP 4xx answer by definition.
    case "not_found":
    case "forbidden":
      return { failure: error.kind, status: "4xx" };
    case "transient":
      return {
        failure: error.failureCode === "timeout" ? "timeout" : "transient",
        status: statusClass(error.status)
      };
  }
}

/** The cause to spread onto a failure outcome, keeping a non-upstream throw. */
export function outcomeCause(error: unknown): FailureCause {
  const cause = failureCause(error);
  return cause.failure === "non_upstream" ? { ...cause, cause: error } : cause;
}
