import { Agent, type IncomingMessage, type RequestListener, request, type ServerResponse } from "node:http";
import type { Socket } from "node:net";

const MAX_BODY = 1_000_000;
const CONNECT_TIMEOUT_MS = 1_000;
/** They describe one connection, not the request. The body is sent on in one piece, whatever way it came in. */
const HOP_BY_HOP = ["connection", "keep-alive", "te", "trailer", "transfer-encoding", "upgrade", "proxy-connection"];

async function readBody(req: IncomingMessage): Promise<Buffer | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export interface ProxyOptions {
  /**
   * How long a connection to an instance may sit unused and still be used again. A kept connection can turn out to
   * be dead only after a request was written to it, and then nobody can say whether the request arrived. Under load
   * connections are reused within milliseconds, and a new one for every request would run out of ports. After a
   * pause, a new connection costs nothing that anybody notices.
   */
  idleMs?: number;
  /** How long an instance that could not be reached is left out, as long as another one can be. */
  restMs?: number;
}

/**
 * Sends each request to the next instance in turn, with no memory of who asked before. That is the point: it only
 * works if any instance can answer any request.
 */
export function createProxy(targets: string[], { idleMs = 1_000, restMs = 3_000 }: ProxyOptions = {}): RequestListener {
  let next = 0;
  const agent = new Agent({ keepAlive: true, maxFreeSockets: 64 });
  const idle = new WeakMap<Socket, NodeJS.Timeout>();
  const resting = new Map<string, number>();

  /**
   * "unreached": no connection came about, so the request was certainly not handled. "stale": the request went into
   * a connection that had been used before, and nothing came back.
   */
  const forward = (target: string, req: IncomingMessage, body: Buffer, res: ServerResponse, fresh = false) =>
    new Promise<"done" | "unreached" | "stale">((resolve) => {
      const { hostname, port } = new URL(target);
      const headers = Object.fromEntries(Object.entries(req.headers).filter(([name]) => !HOP_BY_HOP.includes(name)));
      let connected = false;
      let used: Socket | undefined;
      const upstream = request(
        // The path is passed on as it is. Resolving it against the target would let "//other.host/" pick the target.
        {
          hostname,
          port,
          path: req.url,
          method: req.method,
          headers: { ...headers, "content-length": body.length },
          agent: fresh ? false : agent,
        },
        (answer) => {
          res.writeHead(answer.statusCode ?? 502, answer.headers);
          answer.pipe(res);
          answer.on("error", () => res.destroy());
          answer.on("end", () => {
            if (used) idle.set(used, setTimeout(() => used?.destroy(), idleMs).unref());
            resolve("done");
          });
        },
      );
      upstream.on("socket", (socket) => {
        clearTimeout(idle.get(socket));
        used = socket;
        if (upstream.reusedSocket) {
          connected = true;
          return;
        }
        // The address of a machine that is gone may not refuse. It may just never answer.
        const giveUp = setTimeout(() => upstream.destroy(new Error("No connection in time")), CONNECT_TIMEOUT_MS);
        socket.once("connect", () => {
          connected = true;
          clearTimeout(giveUp);
        });
        socket.once("close", () => clearTimeout(giveUp));
      });
      upstream.on("error", () => {
        if (!connected && !res.destroyed) return resolve("unreached");
        if (upstream.reusedSocket && !res.headersSent && !res.destroyed) return resolve("stale");
        // The instance took the request and then went away. Sending it again is the client's decision, not the proxy's.
        if (res.headersSent) res.destroy();
        else {
          res.writeHead(502, { "content-type": "application/json" });
          res.end('{"error":"The server stopped while answering"}');
        }
        resolve("done");
      });
      // The client hanging up is how it cancels a request, so it has to reach the instance.
      res.on("close", () => {
        if (!res.writableFinished) upstream.destroy();
      });
      upstream.end(body);
    });

  return async (req, res) => {
    // Only what clients need. Health checks and metrics of an instance are for the inside of the network.
    const path = (req.url ?? "").split("?")[0] as string;
    if (path !== "/mcp" && !path.startsWith("/.well-known/")) {
      res.writeHead(404, { "content-type": "application/json" }).end('{"error":"Not found"}');
      return;
    }
    const body = await readBody(req).catch(() => null);
    if (!body) {
      res.writeHead(413).end();
      return;
    }
    const first = next++;
    const inTurn = targets.map((_, i) => targets[(first + i) % targets.length] as string);
    // Instances that did not answer a moment ago come last, so that nobody waits for them while another one works.
    const rested = inTurn.filter((target) => (resting.get(target) ?? 0) <= Date.now());
    for (const target of [...rested, ...inTurn.filter((target) => !rested.includes(target))]) {
      let outcome = await forward(target, req, body, res);
      // A server that shuts down closes its unused connections, and a request can be on its way into one at that
      // moment. It is sent once more, on a new connection: far more likely than not it was never read, and if it
      // was, every request to this server can be repeated without anything happening twice.
      if (outcome === "stale") outcome = await forward(target, req, body, res, true);
      if (outcome === "done") return;
      resting.set(target, Date.now() + restMs);
    }
    res.writeHead(503, { "content-type": "application/json", "retry-after": "2" });
    res.end('{"error":"No server is available"}');
  };
}
