import { readFileSync } from "node:fs";
import { createServer, type RequestListener, type Server } from "node:http";
import { createServer as createSecureServer } from "node:https";
import type { AddressInfo } from "node:net";

const GRACE_MS = 3_000;

export interface Listening {
  port: number;
  /** Set once the application is ready. Needed because some applications must know their own URL to be built. */
  serve(handler: RequestListener): void;
  close(): Promise<void>;
}

/** A certificate and its key, as PEM text. */
export interface Tls {
  cert: string;
  key: string;
}

/** Reads the two files that TLS_CERT_FILE and TLS_KEY_FILE name. Undefined when they are not set: plain HTTP. */
export function tlsFromFiles(certFile?: string, keyFile?: string): Tls | undefined {
  if (!certFile && !keyFile) return undefined;
  if (!certFile || !keyFile) throw new Error("Set both TLS_CERT_FILE and TLS_KEY_FILE, or neither");
  return { cert: readFileSync(certFile, "utf8"), key: readFileSync(keyFile, "utf8") };
}

/**
 * Port 0 picks a free port. Anything but loopback is only for containers, whose ports are published on loopback.
 * With a certificate, the port speaks HTTPS and nothing else.
 */
export async function listen(port: number, host = "127.0.0.1", tls?: Tls): Promise<Listening> {
  let handler: RequestListener = (_req, res) => res.writeHead(503).end();
  const answer: RequestListener = (req, res) => handler(req, res);
  const server: Server = tls ? createSecureServer(tls, answer) : createServer(answer);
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
