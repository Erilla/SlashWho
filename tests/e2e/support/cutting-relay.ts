import { createServer, request, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";

/**
 * Stands between the browser and the web server and drops the connection part
 * way through a dossier page's HTML, as a phone losing its signal does
 * (#1068). Everything else passes through.
 */
export type CuttingRelay = Readonly<{
  origin: string;
  close(): Promise<void>;
}>;

export async function startCuttingRelay(
  webOrigin: string,
  /** The HTML is sent up to this text, and the connection dropped there. */
  cutBefore: string
): Promise<CuttingRelay> {
  const web = new URL(webOrigin);
  const server = createServer((incoming, outgoing) => {
    const page = incoming.url?.startsWith("/dossiers/") ?? false;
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
          const cut = held.indexOf(cutBefore);
          if (cut >= 0) {
            dropped = true;
            outgoing.write(held.slice(0, cut), "latin1", () =>
              // Long enough for the browser to be given what was sent.
              setTimeout(() => outgoing.destroy(), 50)
            );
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
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      })
  };
}
