/**
 * PROTOTYPE (#1030): required into each measured web process. SIGUSR2-free
 * and off the app's port: a tiny server on PROBE_PORT that reports and resets
 * CPU, memory and event-loop figures. It never sees a request to the app.
 */
const http = require("node:http");
const { monitorEventLoopDelay } = require("node:perf_hooks");

const port = Number(process.env.PROBE_PORT);
if (port) {
  const delay = monitorEventLoopDelay({ resolution: 1 });
  delay.enable();
  let cpu = process.cpuUsage();
  let peakRss = 0;
  let peakHeap = 0;
  const sample = () => {
    const { rss, heapUsed } = process.memoryUsage();
    peakRss = Math.max(peakRss, rss);
    peakHeap = Math.max(peakHeap, heapUsed);
  };
  setInterval(sample, 10).unref();
  http
    .createServer((request, response) => {
      sample();
      const used = process.cpuUsage(cpu);
      const body = JSON.stringify({
        cpuMs: (used.user + used.system) / 1000,
        loopMaxMs: delay.max / 1e6,
        loopP99Ms: delay.percentile(99) / 1e6,
        peakRssMb: peakRss / 1048576,
        peakHeapMb: peakHeap / 1048576,
        rssMb: process.memoryUsage().rss / 1048576
      });
      if (request.url === "/gc") globalThis.gc?.();
      if (request.url !== "/read") {
        delay.reset();
        cpu = process.cpuUsage();
        peakRss = peakHeap = 0;
        sample();
      }
      response.end(body);
    })
    .listen(port, "127.0.0.1")
    .unref();
}
