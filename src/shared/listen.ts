import { createServer, type RequestListener, type Server } from "node:http";
import type { AddressInfo } from "node:net";

const GRACE_MS = 3_000;

export interface Listening {
  port: number;
  /** Set once the application is ready. Needed because some applications must know their own URL to be built. */
  serve(handler: RequestListener): void;
  close(): Promise<void>;
}

/** Port 0 picks a free port. Anything but loopback is only for containers, whose ports are published on loopback. */
export async function listen(port: number, host = "127.0.0.1"): Promise<Listening> {
  let handler: RequestListener = (_req, res) => res.writeHead(503).end();
  const server: Server = createServer((req, res) => handler(req, res));
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, resolve);
  });
  return {
    port: (server.address() as AddressInfo).port,
    serve: (next) => {
      handler = next;
    },
    /** Takes no new requests, lets the running ones finish, and does not wait for them for ever. */
    close: () =>
      new Promise((resolve, reject) => {
        const giveUp = setTimeout(() => server.closeAllConnections(), GRACE_MS);
        server.close((err) => {
          clearTimeout(giveUp);
          if (err) reject(err);
          else resolve();
        });
        server.closeIdleConnections();
      }),
  };
}
