import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { afterEach, describe, expect, test } from "vitest";
import policyFile from "../config/policy.json" with { type: "json" };
import { Approvals } from "../src/actions/approvals.ts";
import { Ledger } from "../src/actions/ledger.ts";
import { connectAs, signInAt } from "../src/client/session.ts";
import { metadataDocumentAllowed, redirectAllowed } from "../src/login/clients.ts";
import type { CompanyApi } from "../src/mcp/company-api.ts";
import { type Policy, parsePolicy } from "../src/mcp/policy.ts";
import { createTokenVerifier } from "../src/mcp/tokens.ts";
import { ANA, ask, FIONA, json, MAYA, OLGA, post, refusal, SAM, useStack } from "./support/harness.ts";

/** Who gets in, apart from what the roles say: suspended people, disconnected apps, programs with keys, groups. */
const GINA = "gina@brindlecask.example";
const GUS = "gus@brindlecask.example";
const NOBODY = "nobody@brindlecask.example";
const BOT = "agent:reporting-bot";
const withAgents = {
  ...policyFile,
  agents: { "reporting-bot": { role: "sales", regions: ["North"], owner: MAYA } },
  // The order matters: somebody in both groups is a manager.
  groups: {
    "/managers": { role: "manager", regions: ["South"] },
    "/sales-north": { role: "sales", regions: ["North"] },
    "/managers-north": { role: "manager", regions: ["North"] },
  },
};
let policy: Policy = parsePolicy(withAgents);
const DOCUMENT = "https://app.example/oauth/client.json";
const documents: Record<string, object> = {
  [DOCUMENT]: {
    client_id: DOCUMENT,
    client_name: "Example App",
    redirect_uris: ["http://127.0.0.1:8279/callback"],
    grant_types: ["authorization_code"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  },
  "https://elsewhere.example/client.json": {
    client_id: "https://elsewhere.example/client.json",
    redirect_uris: ["https://elsewhere.example/callback"],
    token_endpoint_auth_method: "none",
  },
};
const fetched: string[] = [];
const context = useStack({
  policy: () => policy,
  tokenFormat: { groupsClaim: "groups" },
  people: [
    ...["ana", "sam", "maya", "fiona", "olga"].map((name) => ({ id: `${name}@brindlecask.example`, name })),
    { id: GINA, name: "Gina", groups: ["/sales-north", "/unknown"] },
    { id: GUS, name: "Gus", groups: ["/sales-north", "/managers", "/managers-north"] },
    { id: NOBODY, name: "Nobody", groups: ["/visitors"] },
    // Listed by name in the policy as well: the name wins.
    { id: "ben@brindlecask.example", name: "Ben", groups: ["/managers"] },
  ],
  clients: {
    redirects: ["http://127.0.0.1", "http://localhost"],
    metadata_document_hosts: ["app.example", "inside.example"],
  },
  resolveHost: async (host) => (host === "inside.example" ? ["10.0.0.7"] : ["203.0.113.10"]),
  loginFetch: (async (url: string | URL | Request) => {
    fetched.push(String(url));
    const document = documents[String(url)];
    return document ? Response.json(document) : new Response("", { status: 404 });
  }) as typeof fetch,
});
afterEach(() => {
  policy = parsePolicy(withAgents);
});
const db = () => context.stack.db;
const events = (tool: string) =>
  db().query("SELECT * FROM calls WHERE kind = 'admin' AND tool = $1 ORDER BY id", [tool]);
const settle = () => new Promise((resolve) => setTimeout(resolve, 150));

/** Sends a form of a console page, with the token that the page carries. */
async function submit(person: string, path: string, fields: Record<string, string>) {
  const page = await context.console(person);
  const shown = await page.get(path);
  const token = /name="token" value="([^"]+)"/.exec(shown.body)?.[1] ?? "";
  return page.browser.open(new URL(path, context.stack.consoleUrl), { token, ...fields });
}
const callAs = (bearer: string, method: string, params: object = {}, capabilities: object = {}) =>
  post(context.stack.mcpUrl, method, params, { authorization: `Bearer ${bearer}` }, capabilities);

describe("a suspended person", () => {
  test("is shut out from the next request on, with the token they already hold, until it is lifted", async () => {
    const sam = await context.signIn(SAM);
    await ask(sam, "find_customers", { search: "Fern" });
    const page = await context.console(SAM);
    expect((await page.get("/actions")).status).toBe(200);
    expect(
      (await submit(OLGA, "/people", { person: SAM, reason: "Laptop stolen", decision: "suspend" })).body,
    ).toContain("Laptop stolen");
    const refused = await callAs(sam.accessToken(), "tools/call", { name: "find_customers", arguments: {} });
    expect(refused.status).toBe(403);
    expect((await json(refused)).error_description).toContain("suspended");
    expect((await callAs(sam.accessToken(), "tools/list")).status).toBe(403);
    // The console has signed them out, and signing in again leads nowhere.
    expect((await page.get("/actions")).status).toBe(403);
    expect((await (await context.console(SAM)).get("/actions")).body).toContain("This account is suspended");
    const [call] = await db().query("SELECT * FROM calls WHERE person = $1 ORDER BY id DESC LIMIT 1", [SAM]);
    expect(call).toMatchObject({ outcome: "denied", reason: "the account is suspended", tool: "find_customers" });
    // Others are not affected, and the log says who did it without repeating the reason.
    await ask(await context.signIn(ANA), "find_customers", { search: "Fern" });
    expect((await events("person suspended")).at(-1)).toMatchObject({
      person: OLGA,
      arguments: { who: SAM, reason_length: 13 },
    });
    await submit(OLGA, "/people", { person: SAM, decision: "reinstate" });
    await ask(sam, "find_customers", { search: "Fern" });
  });

  test("only administrators suspend, and not themselves", async () => {
    expect((await (await context.console(ANA)).get("/people")).status).toBe(403);
    expect((await submit(ANA, "/people", { person: SAM, reason: "x", decision: "suspend" })).status).toBe(403);
    expect((await submit(OLGA, "/people", { person: OLGA, reason: "x", decision: "suspend" })).status).toBe(400);
    expect((await submit(OLGA, "/people", { person: SAM, reason: "", decision: "suspend" })).status).toBe(400);
    // Without the page's token, as a form on another site would send it.
    const olga = await context.console(OLGA);
    const direct = await olga.browser.open(new URL("/people", context.stack.consoleUrl), {
      person: SAM,
      reason: "x",
      decision: "suspend",
    });
    expect(direct.status).toBe(403);
    expect(await db().query("SELECT * FROM suspensions")).toEqual([]);
  });

  test("cannot decide on anything while suspended", async () => {
    const ana = await context.signIn(ANA, "auto", () => ({ action: "accept", content: { confirm: true } }));
    const { action_id } = await ask(ana, "issue_order_credit", { order_id: "SO-1042", percent: 20, reason: "Late" });
    const maya = await context.console(MAYA);
    const open = await maya.get(`/approvals/${action_id}`);
    const token = /name="token" value="([^"]+)"/.exec(open.body)?.[1] as string;
    await submit(OLGA, "/people", { person: MAYA, reason: "Left the company", decision: "suspend" });
    // She still has the page with its button open.
    const answer = await maya.browser.open(new URL(`/approvals/${action_id}`, context.stack.consoleUrl), {
      token,
      decision: "approve",
    });
    expect(answer.body).not.toContain("Done");
    expect((await db().query("SELECT status FROM actions WHERE id = $1", [action_id]))[0].status).toBe("awaiting");
    await submit(OLGA, "/people", { person: MAYA, decision: "reinstate" });
  });
});

describe("the apps that act for a person", () => {
  test("are listed for that person, and one that is disconnected is refused at once, the others not", async () => {
    const first = await context.signIn(ANA);
    const { mcpUrl, password } = context.stack;
    const second = await connectAs({ mcpUrl, person: ANA, password });
    await ask(first, "find_customers", { search: "Fern" });
    await ask(second, "find_customers", { search: "Fern" });
    await settle();
    const clientOf = (token: string) =>
      JSON.parse(Buffer.from(token.split(".")[1] as string, "base64url").toString()).client_id as string;
    const [target, other] = [clientOf(first.accessToken()), clientOf(second.accessToken())];
    const list = await db().query("SELECT * FROM connections WHERE person = $1", [ANA]);
    expect(list.map((c) => c.client_id)).toEqual(expect.arrayContaining([target, other]));
    expect(list.find((c) => c.client_id === target)).toMatchObject({
      client_name: "scripted-client",
      blocked_at: null,
    });
    const page = await (await context.console(ANA)).get("/connections");
    expect(page.body).toContain(target);
    // Somebody else cannot disconnect it.
    await submit(MAYA, "/connections", { client_id: target, decision: "disconnect" });
    await ask(first, "find_customers", { search: "Fern" });
    await submit(ANA, "/connections", { client_id: target, decision: "disconnect" });
    const tokens = [first.accessToken(), second.accessToken()];
    const statuses = await Promise.all(tokens.map(async (token) => (await callAs(token, "tools/list")).status));
    expect(statuses).toEqual([403, 200]);
    expect(other).not.toBe(target);
    expect((await events("app disconnected")).at(-1)).toMatchObject({ person: ANA, arguments: { client: target } });
    await submit(ANA, "/connections", { client_id: target, decision: "allow" });
    expect(await Promise.all(tokens.map(async (token) => (await callAs(token, "tools/list")).status))).toEqual([
      200, 200,
    ]);
    await second.client.close();
  });
});

describe("a program with a key", () => {
  const makeKey = async () => {
    const page = await submit(OLGA, "/agents", { agent: "reporting-bot", decision: "create" });
    return /<code>(bck_[\w-]+)<\/code>/.exec(page.body)?.[1] as string;
  };
  const tool = async (key: string, name: string, args: object, capabilities: object = {}) =>
    json(await callAs(key, "tools/call", { name, arguments: args }, capabilities));

  test("gets a key that is shown once and kept as a digest only", async () => {
    const key = await makeKey();
    expect(key).toMatch(/^bck_[0-9a-f]{12}_[\w-]{43}$/);
    const stored = JSON.stringify(await db().query("SELECT * FROM agent_keys"));
    // The secret is everything after the id. It can hold an underscore itself, so it is not split off at one.
    expect(stored).not.toContain(key.slice("bck_".length + 13));
    expect((await (await context.console(OLGA)).get("/agents")).body).not.toContain(key);
    expect((await (await context.console(ANA)).get("/agents")).status).toBe(403);
    expect((await submit(ANA, "/agents", { agent: "reporting-bot", decision: "create" })).status).toBe(403);
    expect((await submit(OLGA, "/agents", { agent: "no-such-agent", decision: "create" })).status).toBe(400);
    expect((await events("agent key created")).at(-1)).toMatchObject({
      person: OLGA,
      arguments: { agent: "reporting-bot" },
    });
  });

  test("sees what its role and regions allow, and is logged under its own name", async () => {
    const key = await makeKey();
    const { result } = await json(await callAs(key, "tools/list"));
    expect(result.tools.map((t: { name: string }) => t.name)).toContain("sales_summary");
    const found = (await tool(key, "find_customers", {})).result.structuredContent;
    expect(found.total).toBe(20);
    expect((await tool(key, "get_customer", { customer_id: "C-1002" })).result.isError).toBe(true);
    const [call] = await db().query("SELECT * FROM calls WHERE person = $1 ORDER BY id DESC LIMIT 1", [BOT]);
    expect(call).toMatchObject({ role: "sales", tool: "get_customer", outcome: "denied" });
  });

  test("cannot confirm anything: what it prepares waits for a person, even within its own limit", async () => {
    const key = await makeKey();
    const args = { order_id: "SO-1049", percent: 5, reason: "Late" };
    // It claims to have a person who can answer forms, and answers one that was never asked.
    const forms = { elicitation: { form: {} } };
    const prepared = (await tool(key, "issue_order_credit", args, forms)).result;
    expect(prepared.structuredContent).toMatchObject({ status: "awaiting" });
    const id = prepared.structuredContent.action_id;
    const params = {
      name: "issue_order_credit",
      arguments: args,
      inputResponses: { confirm: { action: "accept", content: { confirm: true } } },
    };
    await callAs(key, "tools/call", params, forms);
    const credits = async () => (await ask(await context.signIn(FIONA), "get_order", { order_id: "SO-1049" })).credits;
    expect(await credits()).toEqual([]);
    // Nor can it approve, its own request or anybody's.
    const untouched = {
      createOrderCredit: () => Promise.reject(new Error("must not be called")),
    } as unknown as CompanyApi;
    const approvals = new Approvals({ ledger: new Ledger(db()), api: untouched, policy: () => policy });
    expect(await approvals.decide(id, BOT, "approve")).toBeNull();
    // A person who may make the change does.
    expect((await (await context.console(MAYA)).decideFor(id, "approve")).body).toContain("Done");
    expect(await credits()).toHaveLength(1);
    expect((await tool(key, "check_action", { action_id: id })).result.structuredContent).toMatchObject({
      status: "done",
      approved_by: MAYA,
    });
  });

  test("is refused with a key that was revoked, has run out or never existed, and when the policy drops it", async () => {
    const key = await makeKey();
    const status = async (bearer = key) => (await callAs(bearer, "tools/list")).status;
    expect(await status()).toBe(200);
    expect(await status(`${key}x`)).toBe(401);
    expect(await status("bck_0123456789ab_made-up")).toBe(401);
    await db().query("UPDATE agent_keys SET expires_at = now() - interval '1 second' WHERE id = $1", [
      key.split("_")[1],
    ]);
    expect(await status()).toBe(401);
    await db().query("UPDATE agent_keys SET expires_at = now() + interval '1 day' WHERE id = $1", [key.split("_")[1]]);
    policy = parsePolicy({ ...withAgents, agents: {} });
    expect(await status()).toBe(403);
    policy = parsePolicy(withAgents);
    await submit(OLGA, "/people", { person: BOT, reason: "Misbehaves", decision: "suspend" });
    expect(await status()).toBe(403);
    await submit(OLGA, "/people", { person: BOT, decision: "reinstate" });
    await submit(OLGA, "/agents", { key_id: key.split("_")[1] as string, decision: "revoke" });
    expect(await status()).toBe(401);
  });
});

describe("people that the identity system places by group", () => {
  test("get the role of the first group that the policy lists, and the regions of the groups with that role", async () => {
    const { mcpUrl, password } = context.stack;
    const gina = await connectAs({ mcpUrl, person: GINA, password });
    expect((await ask(gina, "find_customers", {})).total).toBe(20);
    expect(await refusal(gina, "get_customer", { customer_id: "C-1002" })).toContain("no customer");
    const gus = await connectAs({ mcpUrl, person: GUS, password });
    expect((await ask(gus, "find_customers", {})).total).toBe(40);
    const [call] = await db().query("SELECT role FROM calls WHERE person = $1 ORDER BY id DESC LIMIT 1", [GUS]);
    expect(call.role).toBe("manager");
    // No group that the policy knows, and somebody the policy lists by name whatever their groups say.
    await expect(connectAs({ mcpUrl, person: NOBODY, password })).rejects.toThrow();
    const ben = await connectAs({ mcpUrl, person: "ben@brindlecask.example", password });
    expect(await refusal(ben, "issue_order_credit", { order_id: "SO-9999", percent: 20, reason: "Late" })).toContain(
      "no order",
    );
    const [benCall] = await db().query(
      "SELECT role FROM calls WHERE person = 'ben@brindlecask.example' ORDER BY id DESC LIMIT 1",
    );
    expect(benCall.role).toBe("sales");
    for (const session of [gina, gus, ben]) await session.client.close();
  });

  test("can use the console and approve there, by the groups they signed in with", async () => {
    const { mcpUrl, password } = context.stack;
    const gina = await connectAs({
      mcpUrl,
      person: GINA,
      password,
      onForm: () => ({ action: "accept", content: { confirm: true } }),
    });
    const { action_id, status } = await ask(gina, "issue_order_credit", {
      order_id: "SO-1468",
      percent: 20,
      reason: "Late",
    });
    expect(status).toBe("awaiting");
    expect((await (await context.console(GINA)).get(`/actions/${action_id}`)).body).toContain("Waiting for approval");
    const gus = await context.console(GUS);
    expect((await gus.get("/approvals")).body).toContain(action_id);
    expect((await gus.decideFor(action_id, "approve")).body).toContain("Done");
    await gina.client.close();
  });
});

describe("tokens of another identity system", () => {
  const sign = async (alg: string, typ: string, claims: object) => {
    const { publicKey, privateKey } = await generateKeyPair(alg);
    const token = await new SignJWT({ scope: "orders.read", ...claims })
      .setProtectedHeader({ alg, typ })
      .setIssuer("https://id.example")
      .setAudience("https://mcp.example/mcp")
      .setExpirationTime("5m")
      .sign(privateKey);
    return { token, keys: createLocalJWKSet({ keys: [{ ...(await exportJWK(publicKey)), alg }] }) };
  };
  const rules = { issuer: "https://id.example", resource: "https://mcp.example/mcp" };

  test("are accepted in the configured shape only", async () => {
    const claims = { sub: "f81d4fae-7dec", email: ANA, azp: "some-app", groups: ["/sales-north", 7] };
    const { token, keys } = await sign("RS256", "JWT", claims);
    const format = { algorithms: ["RS256"], types: ["JWT"], personClaim: "email", groupsClaim: "groups" };
    const info = await createTokenVerifier({ ...rules, keys, ...format }).verifyAccessToken(token);
    expect(info).toMatchObject({ clientId: "some-app", extra: { person: ANA, groups: ["/sales-north"] } });
    // The defaults refuse it three times over: the algorithm, the type and the claim.
    for (const strict of [
      {},
      { algorithms: ["RS256"] },
      { algorithms: ["RS256"], types: ["JWT"], personClaim: "upn" },
    ]) {
      await expect(createTokenVerifier({ ...rules, keys, ...strict }).verifyAccessToken(token)).rejects.toThrow(
        /not valid/,
      );
    }
    const noClient = await sign("RS256", "JWT", { sub: "x", email: ANA });
    await expect(
      createTokenVerifier({ ...rules, keys: noClient.keys, ...format }).verifyAccessToken(noClient.token),
    ).rejects.toThrow(/not valid/);
  });

  test("a shared secret or no signature can never be configured", () => {
    const keys = createLocalJWKSet({ keys: [] });
    for (const algorithms of [["HS256"], ["none"], ["ES256", "HS512"], []]) {
      expect(() => createTokenVerifier({ ...rules, keys, algorithms })).toThrow(/signature algorithm/);
    }
  });
});

describe("which apps may sign people in", () => {
  const local = {
    redirects: ["http://127.0.0.1", "http://localhost", "https://app.example/callback"],
    metadata_document_hosts: ["*"],
  };
  test.each([
    ["http://127.0.0.1:53124/callback", true],
    ["http://localhost:8279/oauth/callback", true],
    ["https://app.example/callback", true],
    ["https://app.example/callback/more", true],
    ["https://app.example/callbackx", false],
    ["https://app.example/", false],
    ["https://127.0.0.1/callback", false],
    ["http://127.0.0.1.evil.example/callback", false],
    ["http://evil.example@127.0.0.1/callback", false],
    ["http://evil.example/127.0.0.1", false],
    ["javascript:alert(1)", false],
    ["not a url", false],
  ])("a sign-in may go back to %s: %s", (redirect, expected) => {
    expect(redirectAllowed(local, redirect)).toBe(expected);
  });

  test("a metadata document is fetched from the public internet only", async () => {
    const resolve = async (host: string) =>
      ({
        "public.example": ["203.0.113.10"],
        "inside.example": ["10.0.0.7"],
        "both.example": ["203.0.113.10", "192.168.1.5"],
      })[host] ?? [];
    const allowed = (url: string, hosts = ["*"]) =>
      metadataDocumentAllowed({ redirects: [], metadata_document_hosts: hosts }, url, resolve);
    expect(await allowed("https://public.example/client.json")).toBe(true);
    for (const inside of [
      "https://inside.example/client.json",
      "https://both.example/client.json",
      "https://unknown.example/client.json",
      "https://127.0.0.1/client.json",
      "https://10.1.2.3/client.json",
      "https://169.254.169.254/latest/meta-data",
      "https://[::1]/client.json",
      "https://[::ffff:127.0.0.1]/client.json",
      "https://[fd00::1]/client.json",
      "http://public.example/client.json",
    ]) {
      expect(await allowed(inside), inside).toBe(false);
    }
    expect(await allowed("https://public.example/client.json", ["other.example"])).toBe(false);
    expect(await allowed("https://public.example/client.json", [])).toBe(false);
  });

  test("an app cannot register with an address that is not on the list", async () => {
    const register = async (redirect: string) =>
      fetch(`${context.stack.issuer}/reg`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          redirect_uris: [redirect],
          token_endpoint_auth_method: "none",
        }),
      });
    expect((await register("http://127.0.0.1:41234/callback")).status).toBe(201);
    const refused = await register("https://evil.example/callback");
    expect(refused.status).toBe(400);
    expect(await json(refused)).toMatchObject({
      error: "invalid_redirect_uri",
      error_description: expect.stringContaining("not on the list"),
    });
  });

  test("an app that names a metadata document signs people in without registering", async () => {
    const metadata = await json(await fetch(`${context.stack.issuer}/.well-known/oauth-authorization-server`));
    expect(metadata.client_id_metadata_document_supported).toBe(true);
    const authorize = (client_id: string, redirect_uri = "http://127.0.0.1:8279/callback") => {
      const url = new URL(metadata.authorization_endpoint);
      const params = {
        client_id,
        redirect_uri,
        response_type: "code",
        scope: "orders.read",
        resource: context.stack.mcpUrl,
        code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
        code_challenge_method: "S256",
      };
      for (const [name, value] of Object.entries(params)) url.searchParams.set(name, value);
      return url;
    };
    const answer = await signInAt(authorize(DOCUMENT), { person: ANA, password: context.stack.password });
    const tokens = await json(
      await fetch(metadata.token_endpoint, {
        method: "POST",
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code: String(answer.get("code")),
          client_id: DOCUMENT,
          redirect_uri: "http://127.0.0.1:8279/callback",
          code_verifier: "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk",
          resource: context.stack.mcpUrl,
        }),
      }),
    );
    expect((await callAs(tokens.access_token, "tools/list")).status).toBe(200);
    await settle();
    const [connection] = await db().query("SELECT * FROM connections WHERE client_id = $1", [DOCUMENT]);
    expect(connection.person).toBe(ANA);
    // A document on the inside of the network is never fetched, and a host that is not on the list neither.
    const before = fetched.length;
    for (const refused of ["https://inside.example/client.json", "https://elsewhere.example/client.json"]) {
      const page = await fetch(authorize(refused), { redirect: "manual" });
      expect(page.status, refused).toBe(400);
    }
    expect(fetched).toHaveLength(before);
  });
});
