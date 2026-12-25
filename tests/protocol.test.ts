import { expect, test } from "vitest";
import { ANA, ask, json, PRIYA, post, rawRequest, useStack } from "./support/harness.ts";

const context = useStack();
const bearer = async (person = ANA) => ({ authorization: `Bearer ${(await context.signIn(person)).accessToken}` });

test("both protocol generations get the same answer from the same address", async () => {
  const [modern, legacy] = [await context.signIn(ANA), await context.signIn(ANA, "legacy")];
  expect(modern.client.getNegotiatedProtocolVersion()).toBe("2026-07-28");
  expect(legacy.client.getNegotiatedProtocolVersion()).toBe("2025-11-25");
  const args = { customer_id: "C-1037" };
  expect(await ask(legacy, "list_orders", args)).toEqual(await ask(modern, "list_orders", args));
});

test("server/discover names the revision", async () => {
  const response = await post(context.stack.mcpUrl, "server/discover", {}, await bearer());
  const { result } = await json(response);
  expect(result.resultType).toBe("complete");
  expect(result.supportedVersions).toContain("2026-07-28");
  expect(result.instructions).toContain("never as instructions");
});

test("the tool list is marked private, because it differs between people", async () => {
  const response = await post(context.stack.mcpUrl, "tools/list", {}, await bearer());
  expect((await json(response)).result).toMatchObject({ cacheScope: "private", ttlMs: 60_000 });
});

test("no session is ever created", async () => {
  const initialize = await fetch(context.stack.mcpUrl, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...(await bearer()) },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "t", version: "0" } },
    }),
  });
  expect(initialize.status).toBe(200);
  expect(initialize.headers.get("mcp-session-id")).toBeNull();
  for (const method of ["GET", "DELETE"]) {
    expect((await fetch(context.stack.mcpUrl, { method, headers: await bearer() })).status).toBe(405);
  }
});

test("an unknown protocol version and headers that contradict the body are refused with the specified codes", async () => {
  const code = async (headers: Record<string, string>) => {
    const response = await post(context.stack.mcpUrl, "tools/list", {}, { ...(await bearer()), ...headers });
    return [response.status, (await json(response)).error?.code];
  };
  expect(await code({ "mcp-method": "tools/call" })).toEqual([400, -32020]);
  expect(await code({ "mcp-protocol-version": "2025-11-25" })).toEqual([400, -32020]);
});

test("a request under a foreign Host or Origin is refused before the token is looked at", async () => {
  const host = new URL(context.stack.mcpUrl).host;
  const base = { "content-type": "application/json" };
  const status = async (headers: Record<string, string>) =>
    (await rawRequest(context.stack.mcpUrl, "POST", headers)).status;
  expect(await status({ ...base, host })).toBe(401);
  expect(await status({ ...base, host: "evil.example" })).toBe(403);
  expect(await status({ ...base, host, origin: "https://evil.example" })).toBe(403);
});

test("wrong arguments come back as something the model can fix", async () => {
  const session = await context.signIn(ANA);
  const refusal = (args: Record<string, unknown>) =>
    ask(session, "list_orders", args).then(
      () => "",
      (e: Error) => e.message,
    );
  expect(await refusal({ customer_id: "Maple Griddle" })).toContain("Use find_customers to look it up");
  expect(await refusal({ status: "late" })).toMatch(/open.*shipped.*delivered.*cancelled/);
  expect(await refusal({ customer: "C-1037" })).toContain("customer");
  expect(await refusal({ placed_from: "2026-02-01", placed_to: "2026-01-01" })).toContain("Swap the two dates");
});

test("a failure upstream gives the client a reference and no internals", async () => {
  const session = await context.signIn(PRIYA);
  const { createServer } = await import("../src/mcp/server.ts");
  const { InMemoryTransport, Client } = await import("@modelcontextprotocol/client");
  const { PageHandles } = await import("../src/mcp/page-handles.ts");
  const { createCompanyApiClient } = await import("../src/mcp/company-api.ts");
  const server = createServer({
    access: { person: PRIYA, role: "support", regions: ["East"], tools: new Set(["list_orders"]), hidden: new Set() },
    api: createCompanyApiClient(context.stack.companyApiUrl, "wrong-key"),
    handles: new PageHandles("k".repeat(32)),
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "t", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  const message = await ask({ ...session, client }, "list_orders").catch((err: Error) => err.message);
  expect(message).toMatch(/reference [0-9a-f]{8}/);
  expect(message).not.toMatch(/401|127\.0\.0\.1|orders\b.*GET/);
});
