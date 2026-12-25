import { randomBytes } from "node:crypto";
import { request } from "node:http";
import pg from "pg";
import { afterAll, beforeAll } from "vitest";
import policy from "../../config/policy.json" with { type: "json" };
import {
  connectAs,
  type FormFiller,
  formAction,
  ScriptedBrowser,
  type Session,
  signInAt,
} from "../../src/client/session.ts";
import { generateDataset } from "../../src/company-api/dataset.ts";
import type { Region } from "../../src/company-api/types.ts";
import { type Stack, type StackOptions, startStack } from "../../src/stack.ts";

/** The raw records. Tests work out the expected answers from these, never from the code under test. */
export const data = generateDataset();
export const PEOPLE = Object.entries(policy.people)
  .map(([id, entry]) => ({ id, role: entry.role as keyof typeof policy.roles, regions: entry.regions as Region[] }))
  .filter((person) => person.role !== "it");
export const ANA = "ana@brindlecask.example"; // sales, North, credits up to 10%
export const BEN = "ben@brindlecask.example"; // sales, South
export const SAM = "sam@brindlecask.example"; // support, North
export const PRIYA = "priya@brindlecask.example"; // support, East
export const MAYA = "maya@brindlecask.example"; // manager, North and South, up to 25%
export const MARCUS = "marcus@brindlecask.example"; // manager, West
export const FIONA = "fiona@brindlecask.example"; // finance, all regions, up to 100%
export const FELIX = "felix@brindlecask.example"; // finance too
export const OLGA = "olga@brindlecask.example"; // IT, no tools, sees the call log

/**
 * TEST_DATABASE_URL runs everything against a PostgreSQL server instead of the embedded one. Every stack gets a
 * database of its own there, because test files run side by side.
 */
export async function testDatabase(): Promise<{ url: string | undefined; drop(): Promise<void> }> {
  const server = process.env.TEST_DATABASE_URL;
  if (!server) return { url: undefined, drop: async () => {} };
  const name = `mcp_test_${randomBytes(6).toString("hex")}`;
  const admin = async (sql: string) => {
    const client = new pg.Client({ connectionString: server });
    await client.connect();
    await client.query(sql).finally(() => client.end());
  };
  await admin(`CREATE DATABASE ${name}`);
  const url = new URL(server);
  url.pathname = `/${name}`;
  return { url: url.href, drop: () => admin(`DROP DATABASE ${name} WITH (FORCE)`) };
}

export class TestStack {
  stack!: Stack;
  readonly #sessions = new Map<string, Promise<Session>>();

  /** One session per person, protocol and way of confirming, reused within a test file. */
  signIn(person: string, protocol: "auto" | "legacy" = "auto", onForm?: FormFiller): Promise<Session> {
    const { mcpUrl, password } = this.stack;
    // Sessions with a form filler belong to one test, so they are not shared.
    const key = onForm ? randomBytes(8).toString("hex") : `${person} ${protocol}`;
    const session = this.#sessions.get(key) ?? connectAs({ mcpUrl, person, password, protocol, onForm });
    this.#sessions.set(key, session);
    return session;
  }

  /** A browser that is signed in to the console. */
  async console(person: string) {
    const browser = new ScriptedBrowser();
    const { consoleUrl, password } = this.stack;
    await signInAt(new URL(`${consoleUrl}/login`), { person, password }, browser);
    return {
      browser,
      get: (path: string) => browser.open(new URL(path, consoleUrl)),
      decide: async (actionId: string, decision: "approve" | "reject") => {
        const page = await browser.open(new URL(`/actions/${actionId}`, consoleUrl));
        const token = /name="token" value="([^"]+)"/.exec(page.body)?.[1] ?? "";
        return browser.open(formAction(page), { token, decision });
      },
      /** Decides on what somebody else sent for approval. */
      decideFor: async (actionId: string, decision: "approve" | "reject") => {
        const page = await browser.open(new URL(`/approvals/${actionId}`, consoleUrl));
        const token = /name="token" value="([^"]+)"/.exec(page.body)?.[1] ?? "";
        return browser.open(new URL(`/approvals/${actionId}`, consoleUrl), { token, decision });
      },
    };
  }

  async close() {
    for (const session of this.#sessions.values()) await (await session).client.close();
    await this.stack.close();
  }
}

/** Starts one stack for a test file. The rate limit is out of the way unless a test sets one. */
export function useStack(options: StackOptions = {}): TestStack {
  const context = new TestStack();
  let database: Awaited<ReturnType<typeof testDatabase>>;
  beforeAll(async () => {
    database = await testDatabase();
    const rateLimit = { perMinute: 1_000_000, burst: 1_000_000 };
    context.stack = await startStack({ rateLimit, databaseUrl: database.url, ...options });
  });
  afterAll(async () => {
    await context.close();
    await database.drop();
  });
  return context;
}

// biome-ignore lint/suspicious/noExplicitAny: tests look into results freely
type Result = any;

export async function ask(
  session: Pick<Session, "call">,
  name: string,
  args: Record<string, unknown> = {},
): Promise<Result> {
  const result = await session.call(name, args);
  if (result.isError) throw new Error((result.content as { text: string }[])[0]?.text);
  return result.structuredContent;
}
/** The text of the refusal, or "" when there was none. */
export const refusal = (session: Session, name: string, args: Record<string, unknown> = {}) =>
  ask(session, name, args).then(
    () => "",
    (err: Error) => err.message,
  );

/** Follows page handles to the end. Returns every page. */
export async function askAllPages(session: Session, name: string, args: Record<string, unknown> = {}) {
  const pages = [await ask(session, name, args)];
  for (let last = pages[0]; last.next_page_handle; last = pages.at(-1)) {
    pages.push(await ask(session, name, { page_handle: last.next_page_handle }));
  }
  return pages;
}

/** Runs a check for every item, a few at a time. */
export async function forEach<T>(items: T[], check: (item: T) => Promise<void>, atOnce = 24) {
  for (let i = 0; i < items.length; i += atOnce) await Promise.all(items.slice(i, i + atOnce).map(check));
}

/** Sends a request under any Host header, which fetch() does not allow. Returns the status and the body. */
export function rawRequest(url: string, method: string, headers: Record<string, string>) {
  return new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = request(url, { method, headers }, async (res) => {
      let body = "";
      for await (const chunk of res) body += chunk;
      resolve({ status: res.statusCode ?? 0, body });
    });
    req.on("error", reject).end(method === "POST" ? "{}" : undefined);
  });
}

// biome-ignore lint/suspicious/noExplicitAny: tests look into answers freely
export const json = async (response: Response): Promise<any> => response.json();

/** Sends one hand-written MCP request, for what a well-behaved client would never send. */
export function post(
  url: string,
  method: string,
  params: object = {},
  headers: Record<string, string> = {},
  capabilities: object = {},
) {
  const name = (params as { name?: string }).name;
  return fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2026-07-28",
      "mcp-method": method,
      ...(name && { "mcp-name": name }),
      ...headers,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientInfo": { name: "test", version: "0" },
          "io.modelcontextprotocol/clientCapabilities": capabilities,
        },
      },
    }),
  });
}
