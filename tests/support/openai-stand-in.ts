import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { exportJWK, generateKeyPair, type JWK, SignJWT } from "jose";
import type { Endpoints } from "../../src/chat/chatgpt-plan.ts";

// biome-ignore lint/suspicious/noExplicitAny: tests look into requests freely
type Json = any;

/**
 * Plays OpenAI for the tests: the sign-in endpoints of "Sign in with ChatGPT", the model list and the Responses API,
 * as their documentation describes them. Nothing here was copied from a real answer of the service.
 */
export async function openAiStandIn() {
  const { privateKey, publicKey } = await generateKeyPair("RS256");
  const jwk: JWK = { ...(await exportJWK(publicKey)), kid: "key-1", alg: "RS256", use: "sig" };
  const state = {
    /** What the next visit to the authorize page does. */
    authorize: {} as { deny?: boolean; state?: string; client_id?: string | null },
    /** Changes to the next ID token, to try what a forger would. */
    idToken: {} as { nonce?: string; audience?: string; issuer?: string; unsigned?: boolean; otherKey?: boolean },
    scope: "chatgpt.tokens.use.direct email offline_access openid profile resource.invoke",
    expiresIn: 3600,
    authorizeQueries: [] as URLSearchParams[],
    tokenRequests: [] as URLSearchParams[],
    responsesRequests: [] as { authorization: string; body: Json }[],
    /** One entry per request to /v1/responses: events to stream, or a refusal. */
    replies: [] as ({ events: Json[]; cut?: boolean } | { status: number; body: Json })[],
    revoked: [] as string[],
    counter: 0,
  };
  const codes = new Map<string, { challenge: string; nonce: string; client_id: string; redirect_uri: string }>();
  let access = "";
  let refresh = "";
  let url = "";

  async function idToken(clientId: string, nonce: string) {
    const { idToken: change } = state;
    const claims = { email: "person@example.com", name: "A Person", nonce: change.nonce ?? nonce };
    if (change.unsigned) {
      const part = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
      const now = Math.floor(Date.now() / 1000);
      return `${part({ alg: "none" })}.${part({ ...claims, iss: url, aud: clientId, sub: "user-1", iat: now, exp: now + 600 })}.`;
    }
    const key = change.otherKey ? (await generateKeyPair("RS256")).privateKey : privateKey;
    return new SignJWT(claims)
      .setProtectedHeader({ alg: "RS256", kid: "key-1" })
      .setIssuer(change.issuer ?? url)
      .setAudience(change.audience ?? clientId)
      .setSubject("user-1")
      .setIssuedAt()
      .setExpirationTime("10m")
      .sign(key);
  }
  const newTokens = async (clientId: string, nonce?: string) => {
    access = `access-${++state.counter}-${randomBytes(6).toString("hex")}`;
    refresh = `refresh-${state.counter}-${randomBytes(6).toString("hex")}`;
    return {
      access_token: access,
      refresh_token: refresh,
      token_type: "Bearer",
      expires_in: state.expiresIn,
      scope: state.scope,
      ...(nonce !== undefined && { id_token: await idToken(clientId, nonce) }),
    };
  };

  const server = createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    const target = new URL(req.url ?? "/", url);
    const json = (status: number, body: Json) =>
      res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    const bearer = req.headers.authorization ?? "";

    if (target.pathname === "/.well-known/openid-configuration") {
      json(200, {
        issuer: url,
        jwks_uri: `${url}/jwks`,
        revocation_endpoint: `${url}/revoke`,
        id_token_signing_alg_values_supported: ["RS256"],
      });
    } else if (target.pathname === "/jwks") json(200, { keys: [jwk] });
    else if (target.pathname === "/authorize") {
      const query = target.searchParams;
      state.authorizeQueries.push(query);
      const back = new URL(query.get("redirect_uri") as string);
      const { deny, state: other, client_id } = state.authorize;
      state.authorize = {};
      if (deny) back.searchParams.set("error", "access_denied");
      else {
        const asked = query.get("client_id") as string;
        const issued = asked === "dynamic_agent_client" ? `app-${randomBytes(4).toString("hex")}` : asked;
        const code = randomBytes(8).toString("hex");
        codes.set(code, {
          challenge: query.get("code_challenge") as string,
          nonce: query.get("nonce") as string,
          client_id: issued,
          redirect_uri: back.href,
        });
        back.searchParams.set("code", code);
        if (client_id !== null) back.searchParams.set("client_id", client_id ?? issued);
      }
      back.searchParams.set("state", other ?? (query.get("state") as string));
      res.writeHead(302, { location: back.href }).end();
    } else if (target.pathname === "/token") {
      const form = new URLSearchParams(text);
      state.tokenRequests.push(form);
      if (form.get("grant_type") === "authorization_code") {
        const pending = codes.get(form.get("code") ?? "");
        codes.delete(form.get("code") ?? "");
        const challenge = createHash("sha256")
          .update(form.get("code_verifier") ?? "")
          .digest("base64url");
        const ok =
          pending &&
          pending.challenge === challenge &&
          pending.client_id === form.get("client_id") &&
          pending.redirect_uri === form.get("redirect_uri");
        if (!ok || !pending) json(400, { error: "invalid_grant" });
        else json(200, await newTokens(pending.client_id, pending.nonce));
      } else if (form.get("refresh_token") === refresh) json(200, await newTokens(form.get("client_id") ?? ""));
      else json(400, { error: { code: "refresh_token_reused" } });
    } else if (target.pathname === "/revoke") {
      state.revoked.push(new URLSearchParams(text).get("token") ?? "");
      json(200, {});
    } else if (bearer !== `Bearer ${access}`)
      json(401, { error: { code: "invalid_api_key", message: `bad ${bearer}` } });
    else if (target.pathname === "/v1/models") {
      json(200, {
        models: [
          { slug: "gpt-6.3-astra", display_name: "Astra", visibility: "list" },
          { slug: "gpt-6.2-sol", display_name: "Sol", visibility: "list" },
          { slug: "gpt-internal", display_name: "Hidden", visibility: "hide" },
        ],
      });
    } else if (target.pathname === "/v1/responses") {
      state.responsesRequests.push({ authorization: bearer, body: JSON.parse(text) });
      const reply = state.replies.shift() ?? { status: 500, body: {} };
      if ("status" in reply) json(reply.status, reply.body);
      else {
        res.writeHead(200, { "content-type": "text/event-stream" });
        for (const event of reply.events) res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
        // After what was written has left, so that the caller sees a reply that breaks off and not a refused one.
        if (reply.cut) setTimeout(() => res.destroy(), 30);
        else res.end("data: [DONE]\n\n");
      }
    } else json(404, {});
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const endpoints: Endpoints = {
    issuer: url,
    authorize: `${url}/authorize`,
    token: `${url}/token`,
    discovery: `${url}/.well-known/openid-configuration`,
    api: `${url}/v1`,
  };
  return {
    endpoints,
    state,
    /** The person in front of the browser: opens the page, and the browser follows it back to the app. */
    browser: (address: string) => {
      void fetch(address, { redirect: "manual" }).then((page) => fetch(page.headers.get("location") as string));
    },
    /** As if the hour had passed, or the service had taken the token back. */
    expireAccessToken: () => {
      access = `gone-${randomBytes(4).toString("hex")}`;
    },
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}
