import { createServer, request } from "node:http";
import type { AddressInfo } from "node:net";

/**
 * A second address for the web server, standing in for `www` (#1013). The
 * suite's origin is a loopback IP, and `www.127.0.0.1` is not a URL a browser
 * will open, so the browser visits `www.slashwho.localhost` and the relay
 * names the `www` host to the server once `namesWww` is set. Until then it
 * passes for the bare domain, which leaves a page open on the second address
 * as one was before the redirect existed.
 */
export type WwwRelay = {
  readonly origin: string;
  namesWww: boolean;
  close(): Promise<void>;
};

export async function startWwwRelay(webOrigin: string): Promise<WwwRelay> {
  const web = new URL(webOrigin);
  const server = createServer((incoming, outgoing) => {
    const upstream = request(
      {
        host: web.hostname,
        port: web.port,
        method: incoming.method,
        path: incoming.url,
        headers: {
          ...incoming.headers,
          host: relay.namesWww ? `www.${web.host}` : web.host
        }
      },
      (response) => {
        outgoing.writeHead(response.statusCode ?? 502, response.headers);
        response.pipe(outgoing);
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
  const relay: WwwRelay = {
    origin: `http://www.slashwho.localhost:${port}`,
    namesWww: false,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      })
  };
  return relay;
}
