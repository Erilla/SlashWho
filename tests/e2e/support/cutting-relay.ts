import {
  createServer,
  request,
  type IncomingHttpHeaders,
  type ServerResponse
} from "node:http";
import type { AddressInfo } from "node:net";

/**
 * Stands between the browser and the web server and drops the connection part
 * way through a dossier page's HTML, as a phone losing its signal does
 * (#1068). Everything else passes through.
 *
 * The HTML stops at the given text, and the connection stays open until the
 * test calls `cut`. When a connection fails, Chromium throws away whatever it
 * has received but not yet parsed, so a test must first see on the page that
 * the part it is about has arrived. A fixed wait here cannot tell.
 */
export type CuttingRelay = Readonly<{
  origin: string;
  /** Drops the page now, or as soon as its HTML gets to the text. */
  cut(): void;
  /** Lets pages opened from now on through whole. */
  mend(): void;
  close(): Promise<void>;
}>;

export async function startCuttingRelay(
  webOrigin: string,
  /** The HTML is sent up to this text, and no further. */
  cutBefore: string
): Promise<CuttingRelay> {
  const web = new URL(webOrigin);
  const holding = new Set<ServerResponse>();
  let cut = false;
  let mended = false;
  const server = createServer((incoming, outgoing) => {
    const page = !mended && (incoming.url?.startsWith("/dossiers/") ?? false);
    const headers: IncomingHttpHeaders = { ...incoming.headers };
    // Plain, so that the text can be found.
    if (page) delete headers["accept-encoding"];
    const upstream = request(
      {
        host: web.hostname,
        port: web.port,
        method: incoming.method,
        path: incoming.url,
        headers
      },
      (response) => {
        outgoing.writeHead(response.statusCode ?? 502, response.headers);
        if (!page) {
          response.pipe(outgoing);
          return;
        }
        // The end of what has arrived is held back, in case the text starts in
        // one piece of the HTML and ends in the next.
        let held = "";
        let dropped = false;
        response.setEncoding("latin1");
        response.on("data", (chunk: string) => {
          if (dropped) return;
          held += chunk;
          const end = held.indexOf(cutBefore);
          if (end >= 0) {
            dropped = true;
            outgoing.write(held.slice(0, end), "latin1");
            if (cut) outgoing.destroy();
            else holding.add(outgoing);
            response.destroy();
            return;
          }
          const sent = Math.max(0, held.length - cutBefore.length);
          outgoing.write(held.slice(0, sent), "latin1");
          held = held.slice(sent);
        });
        response.on("end", () => {
          if (!dropped) outgoing.end(held, "latin1");
        });
      }
    );
    upstream.on("error", () => outgoing.destroy());
    outgoing.on("close", () => upstream.destroy());
    incoming.pipe(upstream);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const { port } = server.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${port}`,
    cut: () => {
      cut = true;
      for (const page of holding) page.destroy();
      holding.clear();
    },
    mend: () => {
      mended = true;
    },
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      })
  };
}
