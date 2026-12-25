import { generateKeyPair, importJWK, type JWTPayload, SignJWT, UnsecuredJWT } from "jose";
import { beforeAll, expect, test } from "vitest";
import { createTokenVerifier } from "../src/mcp/tokens.ts";
import { ANA, json, post, useStack } from "./support/harness.ts";

const context = useStack();
type Key = Parameters<SignJWT["sign"]>[0];
let key: Key;
beforeAll(async () => {
  key = (await importJWK(context.stack.signingKey, "ES256")) as Key;
});

const now = () => Math.floor(Date.now() / 1000);
/** A token the server accepts, signed with the login service's real key. Each case below breaks one thing in it. */
async function mint(changes: JWTPayload = {}, header: object = {}, signer: Key = key) {
  const { mcpUrl, issuer } = context.stack;
  const claims = {
    iss: issuer,
    aud: mcpUrl,
    sub: ANA,
    client_id: "c",
    scope: "orders.read",
    iat: now(),
    exp: now() + 60,
  };
  const payload = Object.fromEntries(Object.entries({ ...claims, ...changes }).filter(([, v]) => v !== undefined));
  return new SignJWT(payload)
    .setProtectedHeader({ alg: "ES256", typ: "at+jwt", kid: context.stack.signingKey.kid, ...header })
    .sign(signer);
}
const list = (token?: string) =>
  post(context.stack.mcpUrl, "tools/list", {}, token === undefined ? {} : { authorization: `Bearer ${token}` });

test("the unbroken token is accepted, so the refusals below mean something", async () => {
  expect((await list(await mint())).status).toBe(200);
});

test("without a token, the answer says where to sign in and which scope to ask for", async () => {
  const response = await list();
  expect(response.status).toBe(401);
  const challenge = response.headers.get("www-authenticate") ?? "";
  expect(challenge).toContain('scope="orders.read"');
  const metadataUrl = /resource_metadata="([^"]+)"/.exec(challenge)?.[1] as string;
  const metadata = await json(await fetch(metadataUrl));
  expect(metadata).toMatchObject({
    resource: context.stack.mcpUrl,
    authorization_servers: [context.stack.issuer],
    scopes_supported: ["orders.read", "orders.write"],
  });
});

test.each<[string, () => Promise<string>]>([
  ["issued for another server", () => mint({ aud: "https://other.example/mcp" })],
  ["issued for the origin instead of the endpoint", () => mint({ aud: new URL(context.stack.mcpUrl).origin })],
  ["without an audience", () => mint({ aud: undefined })],
  ["from another issuer", () => mint({ iss: "https://login.example" })],
  ["expired", () => mint({ exp: now() - 5 })],
  ["that never expires", () => mint({ exp: undefined })],
  ["that is not valid yet", () => mint({ nbf: now() + 600 })],
  ["without a person", () => mint({ sub: undefined })],
  ["without a scope", () => mint({ scope: undefined })],
  ["that is an ID token, not an access token", () => mint({}, { typ: "JWT" })],
  ["signed by a different key", async () => mint({}, {}, (await generateKeyPair("ES256")).privateKey)],
  ["naming a key that does not exist", () => mint({}, { kid: "login-2" })],
  ["with no signature", async () => new UnsecuredJWT({ sub: ANA, scope: "orders.read" }).encode()],
  [
    "signed with the public key as if it were a shared secret",
    async () => {
      const { d: _, ...publicKey } = context.stack.signingKey;
      return mint({}, { alg: "HS256" }, new TextEncoder().encode(JSON.stringify(publicKey)));
    },
  ],
  [
    "with its payload changed",
    async () => {
      const [header, , signature] = (await mint()).split(".");
      const other = (await mint({ sub: "fiona@brindlecask.example" })).split(".")[1];
      return `${header}.${other}.${signature}`;
    },
  ],
  ["that is not a token", async () => "nonsense"],
])("refuses a token %s", async (_, forge) => {
  const response = await list(await forge());
  expect(response.status).toBe(401);
  expect(response.headers.get("www-authenticate")).toContain('error="invalid_token"');
});

test("a token without the read scope is told which scope it lacks", async () => {
  const response = await list(await mint({ scope: "orders.write" }));
  expect(response.status).toBe(403);
  expect(response.headers.get("www-authenticate")).toMatch(/insufficient_scope.*orders\.read/);
});

test("a valid token for somebody the policy does not know gets nothing", async () => {
  expect((await list(await mint({ sub: "ex-colleague@brindlecask.example" }))).status).toBe(403);
});

test("a token in the URL is ignored", async () => {
  const response = await post(`${context.stack.mcpUrl}?access_token=${await mint()}`, "tools/list");
  expect(response.status).toBe(401);
});

test("when the login service's keys cannot be fetched, the token is not blamed", async () => {
  const verifier = createTokenVerifier({
    issuer: context.stack.issuer,
    resource: context.stack.mcpUrl,
    keys: async () => {
      throw new TypeError("fetch failed");
    },
  });
  await expect(verifier.verifyAccessToken(await mint())).rejects.toThrow("fetch failed");
});

test("the published key set holds no private key", async () => {
  const { keys } = await json(await fetch(`${context.stack.issuer}/jwks`));
  expect(keys).toHaveLength(1);
  expect(keys[0]).not.toHaveProperty("d");
  expect(keys[0].x).toBe(context.stack.signingKey.x);
});
