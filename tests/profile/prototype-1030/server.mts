/**
 * PROTOTYPE (#1030): what one page view costs the web process in each
 * version, and what it does to another visitor's request meanwhile. Needs
 * stack.mts. A view of today's page is its HTML and the browser's API read;
 * a server-rendered view is its HTML alone.
 */
import http from "node:http";

import { dossierReadHeaders } from "../../../apps/web/src/lib/dossier-read-trigger";
import { dossiers, opening, servers, visitor } from "./servers";

const views = Number(process.env.VIEWS ?? 15);
const together = Number(process.env.TOGETHER ?? 8);
const names = (process.env.DOSSIERS ?? "small,large,huge").split(
  ","
) as (keyof typeof dossiers)[];
const measured = servers.filter(({ mode }) =>
  (process.env.MODES ?? mode).split(",").includes(mode)
);
const agent = new http.Agent({ keepAlive: true, maxSockets: 64 });

function get(
  port: number,
  path: string,
  headers: Record<string, string> = {}
): Promise<number> {
  const startedAt = performance.now();
  return new Promise((resolve, reject) => {
    http
      .get(
        {
          host: "127.0.0.1",
          port: port + 200,
          path,
          agent,
          headers: { "accept-encoding": "gzip", ...headers }
        },
        (response) => {
          if (response.statusCode !== 200)
            reject(new Error(`${path} ${response.statusCode}`));
          response.resume();
          response.on("end", () => resolve(performance.now() - startedAt));
        }
      )
      .on("error", reject);
  });
}
async function view(mode: string, port: number, path: string) {
  let ms = await get(port, path, opening);
  if (mode === "off")
    ms += await get(port, `/api${path}`, {
      ...visitor,
      ...dossierReadHeaders("first")
    });
  return ms;
}
const probe = async (port: number, path: string) =>
  (await (await fetch(`http://127.0.0.1:${port}${path}`)).json()) as Record<
    string,
    number
  >;
const at = (values: number[], share: number) =>
  [...values].sort((a, b) => a - b)[
    Math.min(values.length - 1, Math.floor(values.length * share))
  ]!;
const range = (values: number[]) =>
  `${at(values, 0.5).toFixed(0)} (${at(values, 0).toFixed(0)}-${at(values, 1).toFixed(0)})`;

/** Another visitor's cheapest request, asked for every 5 ms. */
function neighbour(port: number) {
  const waits: number[] = [];
  const pending: Promise<unknown>[] = [];
  const timer = setInterval(
    () => pending.push(get(port, "/health").then((ms) => waits.push(ms))),
    5
  );
  return async () => {
    clearInterval(timer);
    await Promise.all(pending);
    return waits;
  };
}

for (const name of names) {
  const path = dossiers[name];
  for (const { mode, port } of measured)
    for (let index = 0; index < 8; index += 1) await view(mode, port, path);
  const figures: Record<string, Record<string, number[]>> = {};
  for (let index = 0; index < views; index += 1)
    for (const { mode, port, probePort } of measured) {
      const figure = (figures[mode] ??= { ms: [], cpu: [], loop: [] });
      await probe(probePort, "/reset");
      figure.ms!.push(await view(mode, port, path));
      const used = await probe(probePort, "/read");
      figure.cpu!.push(used.cpuMs!);
      figure.loop!.push(used.loopMaxMs!);
    }
  for (const { mode, port, probePort } of measured) {
    const { ms, cpu, loop } = figures[mode]!;
    await probe(probePort, "/gc");
    const { rssMb, peakHeapMb: idleHeap } = await probe(
      probePort,
      "/reset"
    ).then(() => probe(probePort, "/read"));
    const stop = neighbour(port);
    const startedAt = performance.now();
    const waits = await Promise.all(
      Array.from({ length: together }, () => view(mode, port, path))
    );
    const elapsed = performance.now() - startedAt;
    const others = await stop();
    const busy = await probe(probePort, "/read");
    console.log(
      `${name} ${mode}`.padEnd(12),
      `| one view: ms ${range(ms!)}, cpu ms ${range(cpu!)}, longest loop delay ms ${range(loop!)}`,
      `| ${together} at once: all done ${elapsed.toFixed(0)} ms, slowest ${at(waits, 1).toFixed(0)},`,
      `/health p50 ${at(others, 0.5).toFixed(0)} p95 ${at(others, 0.95).toFixed(0)} max ${at(others, 1).toFixed(0)} ms,`,
      `loop max ${busy.loopMaxMs!.toFixed(0)} ms, heap ${idleHeap!.toFixed(0)}->${busy.peakHeapMb!.toFixed(0)} MB, rss ${rssMb!.toFixed(0)}->${busy.peakRssMb!.toFixed(0)} MB`
    );
  }
}
agent.destroy();
