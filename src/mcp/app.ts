import {
  createMcpExpressApp,
  getOAuthProtectedResourceMetadataUrl,
  mcpAuthMetadataRouter,
  requireBearerAuth,
} from "@modelcontextprotocol/express";
import { toNodeHandler } from "@modelcontextprotocol/node";
import { type AuthInfo, createMcpHandler, type OAuthMetadata } from "@modelcontextprotocol/server";
import type { Express, RequestHandler } from "express";
import { createRemoteJWKSet } from "jose";
import { READ_SCOPE, WRITE_SCOPE } from "../shared/scopes.ts";
import type { CompanyApi } from "./company-api.ts";
import type { PageHandles } from "./page-handles.ts";
import { type Access, accessFor, type Policy } from "./policy.ts";
import { createServer } from "./server.ts";
import { createTokenVerifier } from "./tokens.ts";

export interface McpAppOptions {
  /** The URL clients connect to. It is also the audience that tokens must carry. */
  publicUrl: string;
  /** The login service's own metadata document. */
  oauthMetadata: OAuthMetadata;
  policy: () => Policy;
  api: CompanyApi;
  handles: PageHandles;
}

export async function fetchOAuthMetadata(issuer: string): Promise<OAuthMetadata> {
  const response = await fetch(`${issuer}/.well-known/oauth-authorization-server`, {
    signal: AbortSignal.timeout(5_000),
  });
  if (!response.ok) throw new Error(`The login service answered ${response.status} for its metadata`);
  const metadata = (await response.json()) as OAuthMetadata;
  if (metadata.issuer !== issuer) throw new Error(`Expected issuer ${issuer}, got ${metadata.issuer}`);
  return metadata;
}

export function createMcpApp({ publicUrl, oauthMetadata, policy, api, handles }: McpAppOptions): Express {
  const resource = new URL(publicUrl);
  const authenticate = requireBearerAuth({
    // The verifier checks the audience. The gate has no audience check of its own to configure.
    verifier: createTokenVerifier({
      issuer: oauthMetadata.issuer,
      resource: publicUrl,
      keys: createRemoteJWKSet(new URL(String(oauthMetadata.jwks_uri))),
    }),
    requiredScopes: [READ_SCOPE],
    resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(resource),
  });

  /** A valid token says who somebody is. What they may do comes from the policy, on every request. */
  const authorize: RequestHandler = (req, res, next) => {
    const access = accessFor(policy(), String(req.auth?.extra?.person));
    if (!access) {
      res.status(403).json({ error: "access_denied", error_description: "This account has no access to this server" });
      return;
    }
    (req.auth as AuthInfo).extra = { ...req.auth?.extra, access };
    next();
  };

  const handler = createMcpHandler(
    ({ authInfo }) => createServer({ access: authInfo?.extra?.access as Access, api, handles }),
    { onerror: (err) => console.error("mcp:", err.message) },
  );
  const node = toNodeHandler(handler);

  // Refuses foreign Host and Origin headers before the body is read.
  const app = createMcpExpressApp({ host: "127.0.0.1" });
  app.disable("x-powered-by");
  app.get("/healthz", (_req, res) => {
    res.json({ status: "ok" });
  });
  app.use(
    mcpAuthMetadataRouter({
      oauthMetadata,
      resourceServerUrl: resource,
      scopesSupported: [READ_SCOPE, WRITE_SCOPE],
      resourceName: "Brindlecask Supply",
    }),
  );
  app.all(resource.pathname, authenticate, authorize, (req, res) => void node(req, res, req.body));
  return app;
}
