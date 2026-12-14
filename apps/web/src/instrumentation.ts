export async function register(): Promise<void> {
  // The logger and process listeners are Node-only; the edge runtime has
  // neither pino's streams nor process events.
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  const [
    { installProcessErrorHandlers },
    { webLogger },
    { logWebStart },
    { startProcessStats }
  ] = await Promise.all([
    import("./server/process-errors"),
    import("./server/logger"),
    import("./server/web-start"),
    import("./server/process-stats")
  ]);
  installProcessErrorHandlers(process, webLogger);
  logWebStart(webLogger, process.uptime());
  // Once a minute, unref'd: it never holds a stopping server open (#877).
  startProcessStats(webLogger);
}
