import {
  createMcpExpressApp,
  getOAuthProtectedResourceMetadataUrl,
  mcpAuthMetadataRouter,
  requireBearerAuth,
} from "@modelcontextprotocol/express";
import { toNodeHandler } from "@modelcontextprotocol/node";
import { type AuthInfo, createMcpHandler, type OAuthMetadata } from "@modelcontextprotocol/server";
import type { ErrorRequestHandler, Express, Request, RequestHandler } from "express";
import { createRemoteJWKSet } from "jose";
import { READ_SCOPE, WRITE_SCOPE } from "../shared/scopes.ts";
import type { AgentKeys } from "../store/admission.ts";
import { summarizeArguments } from "../store/call-log.ts";
import { type Access, accessFor, type Policy, type ToolName } from "./policy.ts";
import { createServer, type Services } from "./server.ts";
import { createTokenVerifier, type TokenFormat } from "./tokens.ts";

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
  tokenFormat?: TokenFormat;
  agentKeys?: AgentKeys;
  /**
   * The scopes a client is told to ask for when it signs somebody in, and that every token must then have. Default:
   * reading only, and the scope for changes is asked for when the first change is prepared. Some identity systems
   * fix an app's scopes when it registers, so that it can never ask for more: with those, name both here.
   */
  signInScopes?: string[];
}

export async function fetchOAuthMetadata(issuer: string, reachableAt = issuer): Promise<OAuthMetadata> {
  // Identity systems publish this under one of two names. Some have only the second.
  let response = await fetch(`${reachableAt}/.well-known/oauth-authorization-server`, {
    signal: AbortSignal.timeout(5_000),
  });
  if (response.status === 404) {
    response = await fetch(`${reachableAt}/.well-known/openid-configuration`, { signal: AbortSignal.timeout(5_000) });
  }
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
      ...options.tokenFormat,
      agentKeys: options.agentKeys,
      issuer: oauthMetadata.issuer,
      resource: publicUrl,
      // Asks again for an unknown key, but not more than once in 5 seconds. The default of 30 would lock people out for
      // half a minute after the login service restarts with a new key.
      keys: createRemoteJWKSet(new URL(options.jwksUrl ?? String(oauthMetadata.jwks_uri)), { cooldownDuration: 5_000 }),
    }),
    requiredScopes: options.signInScopes ?? [READ_SCOPE],
    resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(resource),
  });

  /** What the app on the other end calls itself. Newer clients say it with every request, older ones when they connect. */
  const clientName = (message: { params?: Record<string, unknown> } | undefined): string | undefined => {
    const meta = message?.params?._meta as Record<string, { name?: unknown }> | undefined;
    const stated =
      meta?.["io.modelcontextprotocol/clientInfo"]?.name ?? (message?.params?.clientInfo as { name?: unknown })?.name;
    return typeof stated === "string" ? stated : undefined;
  };

  /** Writes down the tool calls of a request that are refused before any tool runs. */
  async function recordRefused(req: Request, access: Access, isRefused: (tool: unknown) => boolean, reason: string) {
    for (const message of [req.body].flat()) {
      const { name, arguments: input } = message?.params ?? {};
      if (message?.method !== "tools/call" || !isRefused(name)) continue;
      const tool = typeof name === "string" ? name : "not a name";
      const { person, role } = access;
      const call = {
        person,
        role,
        tool,
        arguments: summarizeArguments(input),
        client: clientName(message) ?? "not stated",
      };
      await services.log.refused(call, "role", reason);
    }
  }

  /**
   * A valid token says who somebody is. What they may do comes from the policy, and whether they or the app in their
   * hands were shut out comes from the database, both on every request.
   */
  const authorize: RequestHandler = async (req, res, next) => {
    const auth = req.auth as AuthInfo;
    const person = String(auth.extra?.person);
    const groups = auth.extra?.groups as string[] | undefined;
    const access = accessFor(policy(), person, { readOnly, groups });
    const deny = (description: string) =>
      res.status(403).json({ error: "access_denied", error_description: description });
    if (!access) return void deny("This account has no access to this server");
    const { admission } = services;
    const admitted = await admission.check(person, auth.clientId);
    if (admitted === "suspended") {
      await recordRefused(req, access, () => true, "the account is suspended");
      return void deny("This account is suspended. An administrator can lift that in the console.");
    }
    if (admitted === "disconnected") {
      await recordRefused(req, access, () => true, "the person disconnected this app");
      return void deny("This app was disconnected. The person can allow it again in the console.");
    }
    if (groups) await admission.remember(person, groups);
    const name = [req.body].flat().map(clientName).find(Boolean);
    if (name || !access.isAgent) admission.seen(person, auth.clientId, name ?? "An app that did not say its name");
    auth.extra = { ...auth.extra, access };
    next();
  };

  /**
   * A tool that the role does not have is unknown to the protocol layer, which answers such a call by itself. The
   * attempt still belongs in the log.
   */
  const recordForbiddenCalls: RequestHandler = async (req, _res, next) => {
    const access = req.auth?.extra?.access as Access;
    const forbidden = (tool: unknown) => !access.tools.has(tool as ToolName);
    await recordRefused(req, access, forbidden, `the role ${access.role} does not have this tool`);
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
