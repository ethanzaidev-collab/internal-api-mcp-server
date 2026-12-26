import { createHash, randomBytes } from "node:crypto";
import { expect, test } from "vitest";
import { ScriptedBrowser, signInAt } from "../src/client/session.ts";
import { ANA, FIONA, json, PRIYA, rawRequest, SAM, useStack } from "./support/harness.ts";

const context = useStack();
const CALLBACK = "http://127.0.0.1:8279/callback";
const password = () => context.stack.password;

async function register(metadata: Record<string, unknown> = {}) {
  const response = await fetch(`${context.stack.issuer}/reg`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: "Test app",
      redirect_uris: [CALLBACK],
      application_type: "native",
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      ...metadata,
    }),
  });
  return { status: response.status, body: await json(response) };
}

/** Starts a sign-in by hand, so that single parameters can be left out or changed. */
async function begin(changes: Record<string, string | undefined> = {}, metadata = {}) {
  const { client_id } = (await register(metadata)).body;
  const verifier = randomBytes(32).toString("base64url");
  const url = new URL("/auth", context.stack.issuer);
  const params = {
    client_id,
    response_type: "code",
    redirect_uri: CALLBACK,
    scope: "orders.read orders.write",
    resource: context.stack.mcpUrl,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
    ...changes,
  };
  for (const [name, value] of Object.entries(params)) if (value !== undefined) url.searchParams.set(name, value);
  const redeem = async (code: string | null, with_verifier = verifier) => {
    const response = await fetch(`${context.stack.issuer}/token`, {
      method: "POST",
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: String(code),
        client_id,
        redirect_uri: CALLBACK,
        code_verifier: with_verifier,
        resource: context.stack.mcpUrl,
      }),
    });
    return json(response);
  };
  return { url, redeem };
}
const claims = (token: string) => JSON.parse(Buffer.from(token.split(".")[1] as string, "base64url").toString());

test("the token carries the person and the audience, and nothing about roles or regions", async () => {
  const { url, redeem } = await begin();
  const answer = await signInAt(url, { person: ANA, password: password() });
  expect(answer.get("iss")).toBe(context.stack.issuer);
  const tokens = await redeem(answer.get("code"));
  const { iat, exp, jti, client_id, ...rest } = claims(tokens.access_token);
  expect(rest).toEqual({
    iss: context.stack.issuer,
    sub: ANA,
    aud: context.stack.mcpUrl,
    scope: "orders.read orders.write",
  });
  expect(exp - iat).toBe(600);
});

test("a scope that the person unticked is not in the token", async () => {
  const { url, redeem } = await begin();
  const answer = await signInAt(url, { person: SAM, password: password(), allow: ["orders.read"] });
  expect(claims((await redeem(answer.get("code"))).access_token).scope).toBe("orders.read");
});

test.each([undefined, "", "toString", "openid nothing.here"])(
  "a client that asks for no scope that exists (%s) may read, and nothing more",
  async (scope) => {
    const { url, redeem } = await begin({ scope });
    const answer = await signInAt(url, { person: ANA, password: password() });
    const { access_token } = await redeem(answer.get("code"));
    expect(claims(access_token).scope.split(" ")).not.toContain("orders.write");
    expect(claims(access_token).scope.split(" ")).toContain("orders.read");
  },
);

test("a client that registered for reading can ask to write later", async () => {
  const { url } = await begin({}, { scope: "orders.read" });
  const page = await new ScriptedBrowser().open(url);
  expect(page.status).toBe(200);
  expect(page.body).toContain("Sign in");
});

// Codex asks for exactly the scopes that this document lists, and does not ask for more later when a tool needs it.
test.each(["oauth-authorization-server", "openid-configuration"])(
  "a client that asks for every scope in %s can read and prepare changes",
  async (document) => {
    const metadata = await json(await fetch(`${context.stack.issuer}/.well-known/${document}`));
    expect(metadata.scopes_supported).toEqual(["openid", "offline_access", "orders.read", "orders.write"]);
    const { url, redeem } = await begin({ scope: metadata.scopes_supported.join(" ") });
    const answer = await signInAt(url, { person: ANA, password: password() });
    const granted = claims((await redeem(answer.get("code"))).access_token).scope.split(" ");
    expect(granted).toEqual(expect.arrayContaining(["orders.read", "orders.write"]));
  },
);

test("a code works once, and only with its verifier", async () => {
  const wrong = await begin();
  const first = await signInAt(wrong.url, { person: ANA, password: password() });
  expect(await wrong.redeem(first.get("code"), "x".repeat(43))).toMatchObject({ error: "invalid_grant" });
  const twice = await begin();
  const second = await signInAt(twice.url, { person: ANA, password: password() });
  expect(await twice.redeem(second.get("code"))).toHaveProperty("access_token");
  expect(await twice.redeem(second.get("code"))).toMatchObject({ error: "invalid_grant" });
});

test("sign-in without PKCE, or for another server, does not start", async () => {
  const outcome = async (changes: Record<string, string | undefined>) =>
    (await new ScriptedBrowser().open((await begin(changes)).url)).url.searchParams.get("error");
  expect(await outcome({ code_challenge: undefined, code_challenge_method: undefined })).toBe("invalid_request");
  expect(await outcome({ code_challenge_method: "plain" })).toBe("invalid_request");
  expect(await outcome({ resource: "https://other.example/mcp" })).toBe("invalid_target");
});

test("the console learns who somebody is and cannot get a token for the MCP server", async () => {
  const { url } = await begin({ client_id: "console", redirect_uri: `${context.stack.consoleUrl}/callback` });
  const response = await fetch(url, { redirect: "manual" });
  expect(new URL(response.headers.get("location") as string).searchParams.get("error")).toBe("invalid_target");
});

test("an address that the client did not register is never redirected to", async () => {
  const { url } = await begin({ redirect_uri: "http://127.0.0.1:9999/steal" });
  const page = await new ScriptedBrowser().open(url);
  expect(page.url.host).toBe(new URL(context.stack.issuer).host);
  expect(page.status).toBe(400);
});

test("a hostile client name is shown as text, next to where the person will be sent", async () => {
  const name = `<img src=x onerror=alert(1)>"'& Official Brindlecask`;
  const { url } = await begin({}, { client_name: name });
  const browser = new ScriptedBrowser();
  const signIn = await browser.open(url);
  const path = /action="([^"]+)"/.exec(signIn.body)?.[1] as string;
  const consent = await browser.open(new URL(path, signIn.url), { login: ANA, password: password() });
  expect(consent.body).toContain("&lt;img src=x onerror=alert(1)&gt;&quot;&#39;&amp; Official");
  expect(consent.body).not.toContain("<img");
  expect(consent.body).toContain("<code>http://127.0.0.1:8279</code>");
});

test("the pages allow no scripts and no framing", async () => {
  const response = await fetch((await begin()).url, { redirect: "manual" });
  const page = await fetch(new URL(response.headers.get("location") as string, context.stack.issuer), {
    headers: {
      cookie: response.headers
        .getSetCookie()
        .map((c) => c.split(";")[0])
        .join("; "),
    },
  });
  const policy = page.headers.get("content-security-policy");
  expect(policy).toContain("default-src 'none'");
  expect(policy).toContain("frame-ancestors 'none'");
  expect(page.headers.get("cache-control")).toBe("no-store");
});

test("a foreign Host header cannot make the service advertise somebody else's endpoints", async () => {
  const url = `${context.stack.issuer}/.well-known/oauth-authorization-server`;
  expect((await rawRequest(url, "GET", { host: new URL(url).host })).status).toBe(200);
  const forged = await rawRequest(url, "GET", { host: "evil.example" });
  expect(forged.status).toBe(403);
  expect(forged.body).not.toContain("evil.example");
});

test("Cancel sends the client away empty-handed", async () => {
  const { url } = await begin();
  const browser = new ScriptedBrowser();
  const submit = async (page: Awaited<ReturnType<ScriptedBrowser["open"]>>, form: Record<string, string>) =>
    browser.open(new URL(/action="([^"]+)"/.exec(page.body)?.[1] as string, page.url), form);
  const consent = await submit(await browser.open(url), { login: ANA, password: password() });
  const answer = await submit(consent, { decision: "cancel", scope: "orders.read" });
  expect(answer.url.searchParams.get("error")).toBe("access_denied");
  expect(answer.url.searchParams.get("code")).toBeNull();
});

test("an unknown account and a wrong password look the same, and guessing is slowed down", async () => {
  const attempt = async (login: string, guess: string) => {
    const browser = new ScriptedBrowser();
    const page = await browser.open((await begin()).url);
    const path = /action="([^"]+)"/.exec(page.body)?.[1] as string;
    const { status, body } = await browser.open(new URL(path, page.url), { login, password: guess });
    return { status, message: /role="alert">([^<]+)/.exec(body)?.[1] };
  };
  expect(await attempt("nobody@brindlecask.example", password())).toEqual(await attempt(PRIYA, "wrong"));
  for (let i = 0; i < 4; i++) expect((await attempt(PRIYA, "wrong")).status).toBe(401);
  expect((await attempt(PRIYA, password())).status).toBe(429);
  // Locking one account must not lock out the others.
  await expect(signInAt((await begin()).url, { person: FIONA, password: password() })).resolves.toBeDefined();
});
