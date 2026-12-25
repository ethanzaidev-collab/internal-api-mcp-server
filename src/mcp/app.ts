import {
  createMcpExpressApp,
  getOAuthProtectedResourceMetadataUrl,
  mcpAuthMetadataRouter,
  requireBearerAuth,
} from "@modelcontextprotocol/express";
import { toNodeHandler } from "@modelcontextprotocol/node";
import { type AuthInfo, createMcpHandler, type OAuthMetadata } from "@modelcontextprotocol/server";
import type { ErrorRequestHandler, Express, RequestHandler } from "express";
import { createRemoteJWKSet } from "jose";
import { READ_SCOPE, WRITE_SCOPE } from "../shared/scopes.ts";
import { summarizeArguments } from "../store/call-log.ts";
import { type Access, accessFor, type Policy, type ToolName } from "./policy.ts";
import { createServer, type Services } from "./server.ts";
import { createTokenVerifier } from "./tokens.ts";

export interface McpAppOptions {
  /** The URL clients connect to. It is also the audience that tokens must carry. */
  publicUrl: string;
  /** The login service's own metadata document. */
  oauthMetadata: OAuthMetadata;
  /** Where to fetch the login service's keys, when that differs from the address people use. */
  jwksUrl?: string;
  policy: () => Policy;
  services: Services;
  /** Takes away every tool that changes something, whatever the roles say. */
  readOnly?: boolean;
}

export async function fetchOAuthMetadata(issuer: string, reachableAt = issuer): Promise<OAuthMetadata> {
  const response = await fetch(`${reachableAt}/.well-known/oauth-authorization-server`, {
    signal: AbortSignal.timeout(5_000),
  });
  if (!response.ok) throw new Error(`The login service answered ${response.status} for its metadata`);
  const metadata = (await response.json()) as OAuthMetadata;
  if (metadata.issuer !== issuer) throw new Error(`Expected issuer ${issuer}, got ${metadata.issuer}`);
  return metadata;
}

export function createMcpApp(options: McpAppOptions): Express {
  const { publicUrl, oauthMetadata, policy, services, readOnly } = options;
  const resource = new URL(publicUrl);
  const authenticate = requireBearerAuth({
    // The verifier checks the audience. The gate has no audience check of its own to configure.
    verifier: createTokenVerifier({
      issuer: oauthMetadata.issuer,
      resource: publicUrl,
      // Asks again for an unknown key, but not more than once in 5 seconds. The default of 30 would lock people out for
      // half a minute after the login service restarts with a new key.
      keys: createRemoteJWKSet(new URL(options.jwksUrl ?? String(oauthMetadata.jwks_uri)), { cooldownDuration: 5_000 }),
    }),
    requiredScopes: [READ_SCOPE],
    resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(resource),
  });

  /** A valid token says who somebody is. What they may do comes from the policy, on every request. */
  const authorize: RequestHandler = (req, res, next) => {
    const access = accessFor(policy(), String(req.auth?.extra?.person), { readOnly });
    if (!access) {
      res.status(403).json({ error: "access_denied", error_description: "This account has no access to this server" });
      return;
    }
    (req.auth as AuthInfo).extra = { ...req.auth?.extra, access };
    next();
  };

  /**
   * A tool that the role does not have is unknown to the protocol layer, which answers such a call by itself. The
   * attempt still belongs in the log.
   */
  const recordForbiddenCalls: RequestHandler = async (req, _res, next) => {
    const access = req.auth?.extra?.access as Access;
    for (const message of [req.body].flat()) {
      const { name, arguments: input, _meta: meta } = message?.params ?? {};
      if (message?.method !== "tools/call" || access.tools.has(name as ToolName)) continue;
      const tool = typeof name === "string" ? name : "not a name";
      const stated = meta?.["io.modelcontextprotocol/clientInfo"]?.name;
      const client = typeof stated === "string" ? stated : "not stated";
      const { person, role } = access;
      const call = { person, role, tool, arguments: summarizeArguments(input), client };
      await services.log.refused(call, "role", `the role ${access.role} does not have this tool`);
    }
    next();
  };

  const handler = createMcpHandler(
    ({ authInfo }) => createServer(authInfo?.extra?.access as Access, services, authInfo?.scopes),
    { onerror: (err) => console.error("mcp:", err.message) },
  );
  const node = toNodeHandler(handler);

  // Refuses foreign Host and Origin headers before the body is read.
  const app = createMcpExpressApp({ host: "127.0.0.1" });
  app.disable("x-powered-by");
  app.get("/healthz", (_req, res) => {
    res.json({ status: "ok" });
  });
  // For the monitoring system inside the network. The proxy does not pass this path on.
  app.get("/metrics", async (_req, res) => {
    const { registry } = services.metrics;
    res.type(registry.contentType).send(await registry.metrics());
  });
  app.use(
    mcpAuthMetadataRouter({
      oauthMetadata,
      resourceServerUrl: resource,
      scopesSupported: [READ_SCOPE, WRITE_SCOPE],
      resourceName: "Brindlecask Supply",
    }),
  );
  app.all(
    resource.pathname,
    authenticate,
    authorize,
    recordForbiddenCalls,
    (req, res) => void services.tracer.continueFrom(req.headers.traceparent, () => node(req, res, req.body)),
  );
  // Express would answer with the stack trace, which names files and versions.
  app.use(((err, _req, res, next) => {
    if (res.headersSent) return next(err);
    const status = err.status >= 400 && err.status < 500 ? err.status : 500;
    if (status === 500) console.error("mcp:", err);
    const message = status === 500 ? "The server could not handle this request" : "The request body cannot be read";
    res.status(status).json({ jsonrpc: "2.0", id: null, error: { code: status === 500 ? -32603 : -32700, message } });
  }) satisfies ErrorRequestHandler);
  return app;
}
