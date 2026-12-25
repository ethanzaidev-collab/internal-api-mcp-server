import { request } from "node:http";
import { afterAll, beforeAll } from "vitest";
import policy from "../../config/policy.json" with { type: "json" };
import { connectAs } from "../../src/client/session.ts";
import { generateDataset } from "../../src/company-api/dataset.ts";
import { type Stack, type StackOptions, startStack } from "../../src/stack.ts";

/** The raw records. Tests work out the expected answers from these, never from the code under test. */
export const data = generateDataset();
export const PEOPLE = Object.entries(policy.people).map(([id, entry]) => ({ id, ...entry }));
export const ANA = "ana@brindlecask.example"; // sales, North
export const SAM = "sam@brindlecask.example"; // support, North
export const PRIYA = "priya@brindlecask.example"; // support, East
export const FIONA = "fiona@brindlecask.example"; // finance, all regions

/** Starts one stack for a test file. */
export function useStack(options?: StackOptions): { stack: Stack; signIn: typeof signIn } {
  const holder = {} as { stack: Stack; signIn: typeof signIn };
  const sessions = new Map<string, ReturnType<typeof connectAs>>();
  function signIn(person: string, protocol: "auto" | "legacy" = "auto") {
    const key = `${person} ${protocol}`;
    let session = sessions.get(key);
    if (!session) {
      session = connectAs({ mcpUrl: holder.stack.mcpUrl, person, password: holder.stack.password, protocol });
      sessions.set(key, session);
    }
    return session;
  }
  beforeAll(async () => {
    holder.stack = await startStack(options);
    holder.signIn = signIn;
  });
  afterAll(async () => {
    for (const session of sessions.values()) await (await session).client.close();
    await holder.stack.close();
  });
  return holder;
}
declare function signIn(person: string, protocol?: "auto" | "legacy"): ReturnType<typeof connectAs>;

type Session = Awaited<ReturnType<typeof connectAs>>;

// biome-ignore lint/suspicious/noExplicitAny: tests look into results freely
export async function ask(session: Session, name: string, args: Record<string, unknown> = {}): Promise<any> {
  const result = await session.client.callTool({ name, arguments: args });
  if (result.isError) throw new Error((result.content as { text: string }[])[0]?.text);
  return result.structuredContent;
}

/** Follows page handles to the end. Returns every page. */
export async function askAllPages(session: Session, name: string, args: Record<string, unknown> = {}) {
  const pages = [await ask(session, name, args)];
  for (let last = pages[0]; last.next_page_handle; last = pages.at(-1)) {
    pages.push(await ask(session, name, { page_handle: last.next_page_handle }));
  }
  return pages;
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
export function post(url: string, method: string, params: object = {}, headers: Record<string, string> = {}) {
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
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });
}
