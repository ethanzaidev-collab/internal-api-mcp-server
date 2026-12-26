import { randomBytes } from "node:crypto";
import express, { type Express, type Response } from "express";
import type { JWK } from "jose";
import Provider, { errors, type Interaction } from "oidc-provider";
import type { Person } from "../shared/config-files.ts";
import { serveFont } from "../shared/look.ts";
import { READ_SCOPE, SCOPE_LABELS, WRITE_SCOPE } from "../shared/scopes.ts";
import { sameSecret } from "../shared/secrets.ts";
import { type ClientRules, LOCAL_CLIENTS, metadataDocumentAllowed, redirectAllowed } from "./clients.ts";
import { consentPage, problemPage, signInPage } from "./pages.ts";

export const ACCESS_TOKEN_SECONDS = 600;
const MAX_FAILURES = 5;
const FAILURE_WINDOW_MS = 60_000;

export interface LoginOptions {
  issuer: string;
  /** The one resource this service issues access tokens for: the public URL of the MCP server. */
  resource: string;
  people: Person[];
  password: string;
  /** Which apps may sign people in. Default: apps on the person's own machine. */
  clients?: ClientRules;
  /** How metadata documents are fetched and their hosts looked up. Tests put their own in. */
  fetch?: typeof fetch;
  resolveHost?: (host: string) => Promise<string[]>;
  signingKey: JWK;
  /** The company's own console: the page for approvals and the call log. */
  console: { secret: string; redirectUri: string };
  /** Host names under which other services reach this one. Their requests are treated as if made to the issuer. */
  internalHosts?: string[];
}

/**
 * Stands in for the company's identity provider. OAuth itself is left to oidc-provider; what is written here is
 * the two pages and the rule that a token is only ever issued for the MCP server.
 */
export const CONSOLE_CLIENT = "console";

export function createLoginService(options: LoginOptions): Express {
  const { issuer, resource, people, password, signingKey, clients = LOCAL_CLIENTS } = options;
  const groupsOf = (id: string) => people.find((p) => p.id === id)?.groups;
  const provider = new Provider(issuer, {
    jwks: { keys: [signingKey] },
    cookies: { keys: [randomBytes(32).toString("base64url")] },
    clients: [
      {
        client_id: CONSOLE_CLIENT,
        client_secret: options.console.secret,
        client_name: "Brindlecask console",
        redirect_uris: [options.console.redirectUri],
        grant_types: ["authorization_code"],
      },
    ],
    // The console belongs to the company, so nobody is asked whether it may know who they are. It learns only that.
    loadExistingGrant: async (ctx) => {
      const { client, session, result } = ctx.oidc;
      if (client?.clientId === CONSOLE_CLIENT) {
        const grant = new ctx.oidc.provider.Grant({ clientId: CONSOLE_CLIENT, accountId: session?.accountId });
        grant.addOIDCScope("openid");
        await grant.save();
        return grant;
      }
      const grantId = result?.consent?.grantId ?? (client && session?.grantIdFor(client.clientId));
      return grantId ? ctx.oidc.provider.Grant.find(grantId) : undefined;
    },
    clientDefaults: { id_token_signed_response_alg: "ES256" },
    clientAuthMethods: ["none", "client_secret_basic", "client_secret_post"],
    pkce: { required: () => true },
    responseTypes: ["code"],
    ttl: {
      AccessToken: ACCESS_TOKEN_SECONDS,
      AuthorizationCode: 60,
      RefreshToken: 86_400,
      IdToken: 600,
      Interaction: 600,
      Session: 3600,
      Grant: 86_400,
    },
    issueRefreshToken: async (_ctx, client) => client.grantTypeAllowed("refresh_token"),
    // Clients put the scopes of their first request into their registration, and oidc-provider would then hold them to
    // it: a client that first asked to read could never ask to write. The consent page decides about scopes, so the
    // registered value is dropped.
    extraClientMetadata: {
      properties: ["scope"],
      validator: (_ctx, _key, _value, metadata) => {
        metadata.scope = undefined;
        // The company's own console is configured above, not registered.
        if (metadata.client_id === CONSOLE_CLIENT) return;
        const foreign = (metadata.redirect_uris ?? []).filter((uri) => !redirectAllowed(clients, uri));
        if (foreign.length > 0) {
          throw new errors.InvalidClientMetadata("redirect_uris: this address is not on the list of allowed apps");
        }
      },
    },
    // What a company's identity system would say about the person: who they are, and the groups they are in.
    findAccount: (_ctx, sub) =>
      people.some((p) => p.id === sub)
        ? {
            accountId: sub,
            claims: () => ({
              sub,
              name: people.find((p) => p.id === sub)?.name,
              ...(groupsOf(sub) && { groups: groupsOf(sub) }),
            }),
          }
        : undefined,
    // An app that asks for "openid" learns who signed in from the ID token. The access token is not the app's to read.
    claims: { openid: ["sub", "name", "groups"] },
    conformIdTokenClaims: false,
    extraTokenClaims: (_ctx, token) => {
      const groups = "accountId" in token && token.accountId ? groupsOf(token.accountId) : undefined;
      return groups ? { groups } : undefined;
    },
    ...(options.fetch && { fetch: options.fetch as never }),
    interactions: { url: (_ctx, interaction) => `/interaction/${interaction.uid}` },
    features: {
      devInteractions: { enabled: false },
      userinfo: { enabled: false },
      rpInitiatedLogout: { enabled: false },
      revocation: { enabled: true },
      // MCP clients that have never met this server register themselves here.
      registration: { enabled: true },
      // Or they name a document on their own site that says who they are. Nothing is stored for them.
      clientIdMetadataDocument: {
        enabled: clients.metadata_document_hosts.length > 0,
        ack: "draft-03",
        allowFetch: (_ctx, clientId) => metadataDocumentAllowed(clients, clientId, options.resolveHost),
        allowClient: (_ctx, client) => (client.redirectUris ?? []).every((uri) => redirectAllowed(clients, uri)),
      },
      resourceIndicators: {
        enabled: true,
        defaultResource: (_ctx, client, oneOf) => oneOf ?? (client.clientId === CONSOLE_CLIENT ? [] : resource),
        useGrantedResource: () => true,
        getResourceServerInfo: (_ctx, indicator, client) => {
          if (indicator !== resource || client.clientId === CONSOLE_CLIENT) throw new errors.InvalidTarget();
          return {
            scope: `${READ_SCOPE} ${WRITE_SCOPE}`,
            accessTokenTTL: ACCESS_TOKEN_SECONDS,
            accessTokenFormat: "jwt",
            jwt: { sign: { alg: "ES256" } },
          };
        },
      },
    },
    renderError: (ctx, out) => {
      ctx.type = "html";
      ctx.body = problemPage(out.error_description ?? out.error);
    },
  });

  // oidc-provider lists only its own scopes in the metadata. Some clients ask for what is listed there and never for
  // more, so without the MCP server's scopes they could read and not change anything.
  provider.use(async (ctx, next) => {
    await next();
    if (ctx.oidc?.route === "discovery") {
      const body = ctx.body as { scopes_supported: string[] };
      body.scopes_supported.push(READ_SCOPE, WRITE_SCOPE);
    }
  });

  const failures = new Map<string, number[]>();
  const recentFailures = (login: string) =>
    (failures.get(login) ?? []).filter((at) => at > Date.now() - FAILURE_WINDOW_MS);

  const send = (res: Response, status: number, body: string, redirectUri?: unknown) => {
    // Chromium applies form-action to the redirect that follows a form, so the client's address has to be listed.
    const target = typeof redirectUri === "string" ? ` ${new URL(redirectUri).origin}` : "";
    res
      .status(status)
      .set("Cache-Control", "no-store")
      .set("Referrer-Policy", "no-referrer")
      .set(
        "Content-Security-Policy",
        `default-src 'none'; style-src 'unsafe-inline'; font-src 'self'; form-action 'self'${target}; frame-ancestors 'none'; base-uri 'none'`,
      )
      .type("html")
      .send(body);
  };

  const showConsent = async (res: Response, { uid, params, session, prompt }: Interaction) => {
    const client = await provider.Client.find(String(params.client_id));
    const missing = prompt.details.missingResourceScopes as Record<string, string[]> | undefined;
    send(
      res,
      200,
      consentPage({
        uid,
        person: people.find((p) => p.id === session?.accountId)?.name ?? "",
        clientName: client?.clientName ?? "An app without a name",
        redirectUri: String(params.redirect_uri),
        scopes: missing?.[resource] ?? [],
        optional: (scope) => scope !== READ_SCOPE,
      }),
      params.redirect_uri,
    );
  };

  const app = express();
  app.disable("x-powered-by");
  // The provider builds its endpoint URLs from the Host header, so a request under any other name stops here.
  const { host } = new URL(issuer);
  app.use((req, res, next) => {
    if (options.internalHosts?.includes(String(req.headers.host))) req.headers.host = host;
    if (req.headers.host === host) next();
    else res.status(403).json({ error: "Unknown host" });
  });
  serveFont(app);

  // A client may leave the scope out, or ask for one that does not exist here. OAuth then wants a default, and without
  // one oidc-provider turns the person away right after they signed in. The default is the smallest scope.
  app.get("/auth", (req, _res, next) => {
    const url = new URL(req.originalUrl, issuer);
    const asked = (url.searchParams.get("scope") ?? "").split(" ");
    if (
      url.searchParams.get("client_id") !== CONSOLE_CLIENT &&
      !asked.some((scope) => Object.hasOwn(SCOPE_LABELS, scope))
    ) {
      url.searchParams.set("scope", [...asked, READ_SCOPE].join(" ").trim());
      req.url = url.pathname + url.search;
    }
    next();
  });

  app.get("/interaction/:uid", async (req, res) => {
    const interaction = await provider.interactionDetails(req, res);
    if (interaction.prompt.name === "login")
      send(res, 200, signInPage(interaction.uid, people), interaction.params.redirect_uri);
    else await showConsent(res, interaction);
  });

  const form = express.urlencoded({ extended: false, limit: "10kb" });

  app.post("/interaction/:uid/login", form, async (req, res) => {
    const { uid, prompt, params } = await provider.interactionDetails(req, res);
    if (prompt.name !== "login") throw new errors.InvalidRequest("This step is already done");
    const login = String(req.body?.login ?? "").toLowerCase();
    const recent = recentFailures(login);
    if (recent.length >= MAX_FAILURES) {
      const wait = "Too many failed attempts for this account. Wait a minute, then try again.";
      send(res, 429, signInPage(uid, people, wait), params.redirect_uri);
      return;
    }
    const known = people.some((p) => p.id === login);
    const correct = sameSecret(String(req.body?.password ?? ""), password);
    if (!known || !correct) {
      if (known) failures.set(login, [...recent, Date.now()]);
      const wrong = "That email and password do not match an account.";
      send(res, 401, signInPage(uid, people, wrong), params.redirect_uri);
      return;
    }
    failures.delete(login);
    await provider.interactionFinished(req, res, { login: { accountId: login } }, { mergeWithLastSubmission: false });
  });

  app.post("/interaction/:uid/consent", form, async (req, res) => {
    const { prompt, params, session, grantId } = await provider.interactionDetails(req, res);
    if (prompt.name !== "consent" || !session) throw new errors.InvalidRequest("This step is already done");
    if (req.body?.decision !== "allow") {
      const result = { error: "access_denied", error_description: "The person chose Cancel" };
      await provider.interactionFinished(req, res, result, { mergeWithLastSubmission: false });
      return;
    }
    const grant =
      (grantId && (await provider.Grant.find(grantId))) ||
      new provider.Grant({ accountId: session.accountId, clientId: String(params.client_id) });
    const allowed = new Set([req.body.scope].flat());
    const details = prompt.details as { missingOIDCScope?: string[]; missingResourceScopes?: Record<string, string[]> };
    if (details.missingOIDCScope) grant.addOIDCScope(details.missingOIDCScope.join(" "));
    for (const scope of details.missingResourceScopes?.[resource] ?? []) {
      if (allowed.has(scope)) grant.addResourceScope(resource, scope);
      else grant.rejectResourceScope(resource, scope);
    }
    const consent = { grantId: await grant.save() };
    await provider.interactionFinished(req, res, { consent }, { mergeWithLastSubmission: true });
  });

  app.use(provider.callback());

  app.use(((err, _req, res, _next) => {
    const expected = err instanceof errors.OIDCProviderError;
    if (!expected) console.error("login service:", err);
    const message = expected
      ? "This sign-in has expired or was already used. Go back to your app and start again."
      : "";
    send(res, expected ? 400 : 500, problemPage(message || "Something went wrong here. Try again in a moment."));
  }) satisfies express.ErrorRequestHandler);
  return app;
}
