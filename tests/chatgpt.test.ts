import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import type { Question } from "../src/chat/assistant.ts";
import {
  accessToken,
  chosenModel,
  defaultModel,
  login,
  logout,
  models,
  NotSignedIn,
  PlanError,
  Store,
  signedIn,
} from "../src/chat/chatgpt-plan.ts";
import { assistantFromEnv } from "../src/chat/from-env.ts";
import { responses } from "../src/chat/responses.ts";
import { scripted } from "../src/chat/script.ts";
import { openAiStandIn } from "./support/openai-stand-in.ts";

let openai: Awaited<ReturnType<typeof openAiStandIn>>;
const folders: string[] = [];
const newStore = () => {
  const folder = mkdtempSync(join(tmpdir(), "chatgpt-"));
  folders.push(folder);
  return new Store(folder);
};
const quiet = { say: () => {}, ports: [0], timeoutMs: 5_000 };
const signIn = (store: Store, more: object = {}) =>
  login({ store, endpoints: openai.endpoints, openBrowser: openai.browser, ...quiet, ...more });
const saved = (store: Store) => JSON.parse(readFileSync(store.path, "utf8"));

beforeAll(async () => {
  openai = await openAiStandIn();
});
beforeEach(() => {
  Object.assign(openai.state, { authorize: {}, idToken: {}, replies: [], expiresIn: 3600 });
  openai.state.scope = "chatgpt.tokens.use.direct email offline_access openid profile resource.invoke";
});
afterAll(async () => {
  await openai.close();
  for (const folder of folders) rmSync(folder, { recursive: true, force: true });
});

describe("signing in with ChatGPT", () => {
  test("the first sign-in registers this installation, and the result is kept for the owner only", async () => {
    const store = newStore();
    const result = await signIn(store);
    expect(result).toEqual({ email: "person@example.com", planUsage: true, registered: true });
    const query = openai.state.authorizeQueries.at(-1) as URLSearchParams;
    expect(Object.fromEntries(query)).toMatchObject({
      client_id: "dynamic_agent_client",
      agent_name_hint: "Internal API MCP Server",
      response_type: "code",
      resource: "https://api.openai.com/v1",
      scope: "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct",
      code_challenge_method: "S256",
    });
    // On this machine only, by address, and on the one path that OpenAI accepts.
    expect(query.get("redirect_uri")).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/auth\/callback$/);
    expect(query.get("ext_agent_host_id")).toMatch(/^urn:uuid:/);
    const record = saved(store);
    expect(record.account.client_id).toMatch(/^app-/);
    // The token request names the issued client, never the one that only starts a registration.
    expect(openai.state.tokenRequests.at(-1)?.get("client_id")).toBe(record.account.client_id);
    expect(statSync(store.path).mode & 0o777).toBe(0o600);
    expect(statSync(store.folder).mode & 0o077).toBe(0);
    expect(signedIn(store)).toBe(true);
  });

  test("a later sign-in reuses the registration and the host id", async () => {
    const store = newStore();
    await signIn(store);
    const first = saved(store);
    expect((await signIn(store)).registered).toBe(false);
    const query = openai.state.authorizeQueries.at(-1) as URLSearchParams;
    expect(query.get("client_id")).toBe(first.account.client_id);
    expect(query.get("ext_agent_host_id")).toBe(first.host_id);
    expect(query.has("agent_name_hint")).toBe(false);
    expect(query.get("id_token_hint")).toBe(first.tokens.id_token);
    // Asked to, it registers anew.
    expect((await signIn(store, { fresh: true })).registered).toBe(true);
  });

  test.each([
    ["was declined in the browser", () => ({ authorize: { deny: true } }), /declined/],
    [
      "answers another attempt",
      () => ({ authorize: { state: "somebody-else" } }),
      /does not belong to this sign-in attempt/,
    ],
    ["issues no client", () => ({ authorize: { client_id: null } }), /no client was issued/],
    [
      "hands back the registration client itself",
      () => ({ authorize: { client_id: "dynamic_agent_client" } }),
      /no client was issued/,
    ],
    [
      "carries an identity for another attempt",
      () => ({ idToken: { nonce: "other" } }),
      /does not belong to this sign-in attempt/,
    ],
    ["carries an identity for another app", () => ({ idToken: { audience: "other-app" } }), /could not be verified/],
    [
      "carries an identity from another issuer",
      () => ({ idToken: { issuer: "https://evil.example" } }),
      /could not be verified/,
    ],
    ["carries an identity signed with another key", () => ({ idToken: { otherKey: true } }), /could not be verified/],
    ["carries an identity that is not signed at all", () => ({ idToken: { unsigned: true } }), /could not be verified/],
  ])("a sign-in that %s saves nothing", async (_what, change, message) => {
    const store = newStore();
    Object.assign(openai.state, change());
    await expect(signIn(store)).rejects.toThrow(message);
    expect(signedIn(store)).toBe(false);
    expect(saved(store).tokens).toBeUndefined();
    expect(saved(store).account).toBeUndefined();
  });

  test("a sign-in without plan usage is kept, and is not taken for one that may answer questions", async () => {
    const store = newStore();
    openai.state.scope = "email openid profile";
    expect((await signIn(store)).planUsage).toBe(false);
    expect(signedIn(store)).toBe(false);
    await expect(accessToken(store, openai.endpoints)).rejects.toThrow(NotSignedIn);
  });

  test("nobody answering in time is an error, and the listener is gone afterwards", async () => {
    const store = newStore();
    let address = "";
    const waiting = login({
      store,
      endpoints: openai.endpoints,
      ...quiet,
      timeoutMs: 200,
      openBrowser: (url) => {
        address = new URL(url).searchParams.get("redirect_uri") as string;
      },
    });
    await expect(waiting).rejects.toThrow(/in time/);
    await expect(fetch(address)).rejects.toThrow();
  });

  test("signing out revokes the sign-in at OpenAI and keeps the registration for the next time", async () => {
    const store = newStore();
    await signIn(store);
    const { tokens, account } = saved(store);
    expect(await logout(store, openai.endpoints)).toBe(true);
    expect(openai.state.revoked.at(-1)).toBe(tokens.refresh_token);
    expect(saved(store).tokens).toBeUndefined();
    expect(saved(store).account).toEqual(account);
    await expect(accessToken(store, openai.endpoints)).rejects.toThrow(NotSignedIn);
  });
});

describe("the access token", () => {
  test("is used as long as it is fresh, and renewed once when it is about to end, however many ask", async () => {
    const store = newStore();
    await signIn(store);
    const first = saved(store).tokens;
    const before = openai.state.tokenRequests.length;
    expect(await accessToken(store, openai.endpoints)).toBe(first.access_token);
    expect(openai.state.tokenRequests).toHaveLength(before);

    store.save({ ...store.load(), tokens: { ...first, expires_at: Date.now() + 60_000 } });
    const renewed = await Promise.all([1, 2, 3, 4].map(() => accessToken(store, openai.endpoints)));
    expect(new Set(renewed).size).toBe(1);
    expect(renewed[0]).not.toBe(first.access_token);
    expect(openai.state.tokenRequests).toHaveLength(before + 1);
    // The refresh token is used up by a renewal: the new one is on disk, with the file still closed to others.
    expect(saved(store).tokens.refresh_token).not.toBe(first.refresh_token);
    expect(statSync(store.path).mode & 0o777).toBe(0o600);
  });

  test("a refresh token that OpenAI no longer accepts ends the sign-in, with what to do about it", async () => {
    const store = newStore();
    await signIn(store);
    const { tokens } = saved(store);
    store.save({ ...store.load(), tokens: { ...tokens, refresh_token: "stale", expires_at: 0 } });
    await expect(accessToken(store, openai.endpoints)).rejects.toThrow(/npm run chatgpt -- login/);
    expect(saved(store).tokens).toBeUndefined();
    expect(saved(store).account.client_id).toMatch(/^app-/);
  });

  test("the model is the newest middle tier that the account lists, unless one is named", async () => {
    const store = newStore();
    await signIn(store);
    expect(await models(store, openai.endpoints)).toEqual(["gpt-6.3-astra", "gpt-6.2-sol"]);
    expect(await chosenModel(store, openai.endpoints)).toBe("gpt-6.2-sol");
    expect(saved(store).model).toBe("gpt-6.2-sol");
    expect(await chosenModel(store, openai.endpoints, "gpt-6.3-astra")).toBe("gpt-6.3-astra");
    expect(defaultModel(["gpt-7", "gpt-6.1-terra"])).toBe("gpt-6.1-terra");
    expect(defaultModel(["gpt-7"])).toBe("gpt-7");
    expect(() => defaultModel([])).toThrow(/CHATGPT_MODEL/);
  });
});

describe("a model behind the Responses API", () => {
  const tools = [{ name: "find_customers", description: "Looks up customers", inputSchema: { type: "object" } }];
  const reasoning = { type: "reasoning", id: "rs_1", encrypted_content: "opaque" };
  const callItem = {
    type: "function_call",
    id: "fc_1",
    call_id: "call_1",
    name: "find_customers",
    arguments: '{"search":"Fern"}',
  };
  const message = (text: string) => ({ type: "message", role: "assistant", content: [{ type: "output_text", text }] });
  const done = (...items: object[]) => ({
    events: [
      ...items.map((item) => ({ type: "response.output_item.done", item })),
      { type: "response.completed", response: { output: items } },
    ],
  });
  const question = (memory: unknown[], calls: unknown[] = []): Question => ({
    system: "You are the assistant.",
    tools,
    memory,
    question: "Who is Fern?",
    call: async (name, input) => {
      calls.push([name, input]);
      return { text: '{"total":0}', isError: name !== "find_customers" };
    },
  });
  let store: Store;
  let model: ReturnType<typeof responses>;
  beforeAll(async () => {
    store = newStore();
    await signIn(store);
    model = responses({
      label: "test",
      model: "gpt-6.2-sol",
      api: openai.endpoints.api,
      token: (renewed) => accessToken(store, openai.endpoints, renewed),
    });
  });

  test("tools go out as functions, calls come back, and the whole exchange travels with the next request", async () => {
    openai.state.responsesRequests.length = 0;
    openai.state.replies = [done(reasoning, callItem), done(message("Nobody called Fern."))];
    const memory: unknown[] = [];
    const calls: unknown[] = [];
    expect(await model.answer(question(memory, calls))).toBe("Nobody called Fern.");
    expect(calls).toEqual([["find_customers", { search: "Fern" }]]);
    const [first, second] = openai.state.responsesRequests.map((request) => request.body);
    expect(first).toEqual({
      model: "gpt-6.2-sol",
      instructions: "You are the assistant.",
      input: [{ role: "user", content: "Who is Fern?" }],
      tools: [
        {
          type: "function",
          name: "find_customers",
          description: "Looks up customers",
          parameters: { type: "object" },
          strict: false,
        },
      ],
      store: false,
      stream: true,
      include: ["reasoning.encrypted_content"],
    });
    expect(second.input.slice(1)).toEqual([
      reasoning,
      callItem,
      { type: "function_call_output", call_id: "call_1", output: '{"total":0}' },
    ]);
    expect(memory).toHaveLength(5);
  });

  test("a tool's refusal and arguments that are no JSON are told to the model as errors", async () => {
    openai.state.replies = [
      done({ ...callItem, name: "sales_summary" }, { ...callItem, call_id: "call_2", arguments: "{not json" }),
      done(message("I cannot.")),
    ];
    const calls: unknown[] = [];
    await model.answer(question([], calls));
    const outputs = openai.state.responsesRequests.at(-1)?.body.input.slice(-2);
    expect(outputs[0].output).toBe('ERROR: {"total":0}');
    expect(outputs[1].output).toMatch(/^ERROR: The arguments were not valid JSON/);
    expect(calls).toHaveLength(1);
  });

  test("a token that was taken back is renewed once, and the question is still answered", async () => {
    openai.expireAccessToken();
    openai.state.replies = [done(message("Fine."))];
    const before = openai.state.tokenRequests.length;
    expect(await model.answer(question([]))).toBe("Fine.");
    expect(openai.state.tokenRequests).toHaveLength(before + 1);
  });

  test.each([
    [
      "the plan's limit is reached",
      {
        events: [
          { type: "response.failed", response: { error: { code: "subscription_sharing_usage_limit_exceeded" } } },
        ],
      },
      /usage limit.*chatgpt\.com\/settings\/usage/,
    ],
    [
      "the account may not use its plan here",
      { status: 403, body: { error: { code: "subscription_sharing_user_not_eligible" } } },
      /not available for this account/,
    ],
    [
      "the request is not supported on a plan",
      { status: 400, body: { error: { code: "subscription_sharing_unsupported_capability" } } },
      /does not support this request or model/,
    ],
    [
      "the reply stops half-way",
      { events: [{ type: "response.output_item.done", item: callItem }], cut: true },
      /broke off|cut off/,
    ],
    [
      "the reply ends without being completed",
      { events: [{ type: "response.output_item.done", item: callItem }] },
      /cut off/,
    ],
    ["the model gives up", { events: [{ type: "response.incomplete", response: {} }] }, /did not finish/],
    [
      "the service has an error of its own",
      { status: 500, body: { error: { message: "echo of the request" } } },
      /refused the request \(HTTP 500/,
    ],
  ])("when %s, the person is told in plain words and nothing is remembered", async (_what, reply, message) => {
    openai.state.replies = [reply];
    const memory: unknown[] = [];
    const failure = await model.answer(question(memory)).catch((err) => err);
    expect(failure).toBeInstanceOf(PlanError);
    expect(failure.message).toMatch(message);
    expect(failure.message).not.toMatch(/access-|refresh-|echo/);
    expect(memory).toEqual([]);
  });

  test("a service that asks for patience is tried again", async () => {
    openai.state.replies = [
      { status: 503, body: {} },
      {
        events: [{ type: "response.failed", response: { error: { code: "subscription_sharing_usage_unavailable" } } }],
      },
      done(message("At last.")),
    ];
    expect(await model.answer(question([]))).toBe("At last.");
  }, 15_000);

  test("a model that never stops calling tools is stopped", async () => {
    openai.state.replies = Array.from({ length: 9 }, () => done(callItem));
    await expect(model.answer(question([]))).rejects.toThrow(/8 rounds/);
  });
});

describe("which assistant answers", () => {
  test("is decided by the environment: a key, else a ChatGPT sign-in, else the script", async () => {
    const nobody = newStore();
    expect(await assistantFromEnv({}, nobody)).toBe(scripted);
    expect(await assistantFromEnv({ ANTHROPIC_API_KEY: "sk-test-x", LLM_PROVIDER: "offline" }, nobody)).toBe(scripted);
    const claude = await assistantFromEnv(
      { ANTHROPIC_API_KEY: "sk-test-x", ANTHROPIC_MODEL: "claude-haiku-5-5" },
      nobody,
    );
    expect([claude.scripted, claude.label]).toEqual([false, "claude-haiku-5-5, over Anthropic's API"]);
    const gpt = await assistantFromEnv({ OPENAI_API_KEY: "sk-test-y", OPENAI_MODEL: "gpt-6.2-sol" }, nobody);
    expect(gpt.label).toBe("gpt-6.2-sol, over OpenAI's API");
    await expect(assistantFromEnv({ LLM_PROVIDER: "anthropic" }, nobody)).rejects.toThrow(
      /ANTHROPIC_API_KEY is not set/,
    );
    await expect(assistantFromEnv({ OPENAI_API_KEY: "sk-test-y" }, nobody)).rejects.toThrow(/OPENAI_MODEL/);
    await expect(assistantFromEnv({ LLM_PROVIDER: "chatgpt" }, nobody)).rejects.toThrow(/npm run chatgpt -- login/);
    await expect(assistantFromEnv({ LLM_PROVIDER: "other" }, nobody)).rejects.toThrow(
      /knows "anthropic", "openai", "chatgpt" and "offline"/,
    );

    const somebody = newStore();
    await signIn(somebody);
    const plan = await assistantFromEnv({ CHATGPT_MODEL: "gpt-6.2-sol" }, somebody);
    expect(plan.label).toBe("gpt-6.2-sol, on your ChatGPT plan");
    // No label and no error shows a key or a token.
    for (const label of [claude.label, gpt.label, plan.label]) expect(label).not.toMatch(/sk-test|access-|refresh-/);
  });
});
