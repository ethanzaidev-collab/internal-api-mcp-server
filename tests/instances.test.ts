import { createServer } from "node:http";
import { createServer as createTcpServer } from "node:net";
import { expect, test } from "vitest";
import { createProxy } from "../src/proxy/app.ts";
import { listen } from "../src/shared/listen.ts";
import { ANA, ask, askAllPages, json, post, rawRequest, refusal, useStack } from "./support/harness.ts";

const context = useStack();

test("requests alternate between the two servers, and a conversation does not notice", async () => {
  const session = await context.signIn(ANA);
  const pages = await askAllPages(session, "list_orders");
  expect(pages).toHaveLength(7);
  const calls = await context.stack.db.query("SELECT instance FROM calls ORDER BY id");
  const names = calls.map((c) => c.instance);
  expect(new Set(names)).toEqual(new Set(["mcp-a", "mcp-b"]));
  for (let i = 1; i < names.length; i++) expect(names[i]).not.toBe(names[i - 1]);
});

test("a question from one server can be answered to the other", async () => {
  const session = await context.signIn(ANA);
  await refusal(session, "issue_order_credit", { order_id: "SO-9999", percent: 1, reason: "Test" });
  const headers = { authorization: `Bearer ${session.accessToken()}` };
  const args = { order_id: "SO-1042", percent: 5, reason: "Test" };
  const call = async (instance: number, extra = {}) => {
    const url = `${context.stack.instances[instance]?.url}/mcp`;
    const params = { name: "issue_order_credit", arguments: args, ...extra };
    return (await json(await post(url, "tools/call", params, headers, { elicitation: {} }))).result;
  };
  const { requestState } = await call(0);
  const inputResponses = { confirm: { action: "accept", content: { confirm: true } } };
  const both = await Promise.all([0, 1, 0, 1].map((i) => call(i, { requestState, inputResponses })));
  expect(new Set(both.map((r) => r.structuredContent.result.credit_id)).size).toBe(1);
});

test("one server stops in the middle of a conversation and the rest goes on", async () => {
  const session = await context.signIn(ANA);
  let page = await ask(session, "list_orders");
  const pending = await ask(session, "issue_order_credit", { order_id: "SO-1042", percent: 1, reason: "Test" });
  await context.stack.instances[0]?.stop();
  let seen = page.orders.length;
  while (page.next_page_handle) {
    page = await ask(session, "list_orders", { page_handle: page.next_page_handle });
    seen += page.orders.length;
  }
  expect(seen).toBe(157);
  await (await context.console(ANA)).decide(pending.action_id, "approve");
  expect((await ask(session, "check_action", { action_id: pending.action_id })).status).toBe("done");
});

test("no request is lost on a connection that died unnoticed", async () => {
  // What a container that is killed leaves behind: a connection that worked for the last request and not for this one.
  const answer = "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: keep-alive\r\n\r\nok";
  const backend = createTcpServer((socket) => {
    socket.on("error", () => {});
    socket.once("data", () => {
      socket.write(answer);
      socket.once("data", () => socket.resetAndDestroy());
    });
  });
  await new Promise<void>((resolve) => backend.listen(0, "127.0.0.1", resolve));
  const proxy = await listen(0);
  proxy.serve(createProxy([`http://127.0.0.1:${(backend.address() as { port: number }).port}`]));
  for (let i = 0; i < 4; i++) {
    expect((await rawRequest(`http://127.0.0.1:${proxy.port}/`, "POST", {})).body).toBe("ok");
  }
  await proxy.close();
  backend.close();
});

test("a server that is shut down finishes what it has begun", async () => {
  const slow = await listen(0);
  slow.serve((_req, res) => void setTimeout(() => res.end("finished"), 300));
  const answer = rawRequest(`http://127.0.0.1:${slow.port}/`, "GET", {});
  await new Promise((resolve) => setTimeout(resolve, 100));
  await slow.close();
  expect((await answer).body).toBe("finished");
});

test("a request that a server had already taken is not sent to another one", async () => {
  let received = 0;
  const dying = createServer((req) => {
    received++;
    req.socket.destroy();
  });
  await new Promise<void>((resolve) => dying.listen(0, "127.0.0.1", resolve));
  const port = (dying.address() as { port: number }).port;
  const proxy = await listen(0);
  proxy.serve(createProxy([`http://127.0.0.1:${port}`, `http://127.0.0.1:${port}`]));
  const answer = await rawRequest(`http://127.0.0.1:${proxy.port}/`, "POST", {});
  expect([answer.status, received]).toEqual([502, 1]);
  await proxy.close();
  dying.close();
});

test("the path of a request cannot pick the server, and with none left the proxy says so", async () => {
  const free = await listen(0);
  await free.close();
  const backend = await listen(0);
  const paths: string[] = [];
  backend.serve((req, res) => {
    paths.push(req.url as string);
    res.end("ours");
  });
  const proxy = await listen(0);
  proxy.serve(createProxy([`http://127.0.0.1:${free.port}`, `http://127.0.0.1:${backend.port}`]));
  const { request } = await import("node:http");
  const body = await new Promise((resolve) => {
    request({ port: proxy.port, path: "//evil.example/x" }, (res) => res.on("data", (d) => resolve(String(d)))).end();
  });
  expect([body, paths]).toEqual(["ours", ["//evil.example/x"]]);
  await backend.close();
  expect((await rawRequest(`http://127.0.0.1:${proxy.port}/`, "GET", {})).status).toBe(503);
  await proxy.close();
});

const locked = useStack({ readOnly: true });
test("a read-only server has no tool that changes anything, whatever the role", async () => {
  const session = await locked.signIn(ANA);
  const names = (await session.client.listTools()).tools.map((t) => t.name);
  expect(names).toContain("list_orders");
  expect(names).not.toContain("issue_order_credit");
  expect(names).not.toContain("add_customer_note");
});
