import type { Instrumentation } from "next";

export async function register(): Promise<void> {
  // The logger and process listeners are Node-only; the edge runtime has
  // neither pino's streams nor process events.
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  const [
    { installProcessErrorHandlers },
    { webLogger },
    { logWebStart },
    { startProcessStats },
    { startRequestTimings }
  ] = await Promise.all([
    import("./server/process-errors"),
    import("./server/logger"),
    import("./server/web-start"),
    import("./server/process-stats"),
    import("./server/request-timings")
  ]);
  installProcessErrorHandlers(process, webLogger);
  logWebStart(webLogger, process.uptime());
  // Once a minute, unref'd: it never holds a stopping server open (#877).
  startProcessStats(webLogger);
  // Likewise, and once more when the process is told to stop (#867).
  startRequestTimings(webLogger);
}

/**
 * One `web_request_error` record for each error Next catches in a page
 * render, route handler, server action or the proxy (#860). The request
 * argument is never read: its path names a character and its headers carry
 * cookies and client addresses.
 */
export const onRequestError: Instrumentation.onRequestError = async (
  error,
  _request,
  context
) => {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  const [{ logRequestError }, { webLogger }] = await Promise.all([
    import("./server/request-errors"),
    import("./server/logger")
  ]);
  logRequestError(webLogger, error, context);
};
