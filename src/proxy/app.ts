import { type IncomingMessage, type RequestListener, request, type ServerResponse } from "node:http";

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

/**
 * Sends each request to the next instance in turn, with no memory of who asked before. That is the point: it only
 * works if any instance can answer any request.
 */
export function createProxy(targets: string[]): RequestListener {
  let next = 0;

  /** Resolves to false when no connection came about. Only then is it certain that the request was not handled. */
  const forward = (target: string, req: IncomingMessage, body: Buffer, res: ServerResponse) =>
    new Promise<boolean>((resolve) => {
      const { hostname, port } = new URL(target);
      const headers = Object.fromEntries(Object.entries(req.headers).filter(([name]) => !HOP_BY_HOP.includes(name)));
      let connected = false;
      const upstream = request(
        // The path is passed on as it is. Resolving it against the target would let "//other.host/" pick the target.
        {
          hostname,
          port,
          path: req.url,
          method: req.method,
          headers: { ...headers, "content-length": body.length },
          // A connection of its own for every request. A kept one can turn out to be dead only after the request
          // was written to it, and then nobody can say whether it arrived.
          agent: false,
        },
        (answer) => {
          res.writeHead(answer.statusCode ?? 502, answer.headers);
          answer.pipe(res);
          answer.on("error", () => res.destroy());
          answer.on("end", () => resolve(true));
        },
      );
      upstream.on("socket", (socket) => {
        // The address of a machine that is gone may not refuse. It may just never answer.
        const giveUp = setTimeout(() => upstream.destroy(new Error("No connection in time")), CONNECT_TIMEOUT_MS);
        socket.once("connect", () => {
          connected = true;
          clearTimeout(giveUp);
        });
        socket.once("close", () => clearTimeout(giveUp));
      });
      upstream.on("error", () => {
        if (!connected && !res.destroyed) return resolve(false);
        // The instance took the request and then went away. Sending it again is the client's decision, not the proxy's.
        if (res.headersSent) res.destroy();
        else {
          res.writeHead(502, { "content-type": "application/json" });
          res.end('{"error":"The server stopped while answering"}');
        }
        resolve(true);
      });
      // The client hanging up is how it cancels a request, so it has to reach the instance.
      res.on("close", () => upstream.destroy());
      upstream.end(body);
    });

  return async (req, res) => {
    const body = await readBody(req).catch(() => null);
    if (!body) {
      res.writeHead(413).end();
      return;
    }
    const first = next++;
    for (let i = 0; i < targets.length; i++) {
      if (await forward(targets[(first + i) % targets.length] as string, req, body, res)) return;
    }
    res.writeHead(503, { "content-type": "application/json", "retry-after": "2" });
    res.end('{"error":"No server is available"}');
  };
}
