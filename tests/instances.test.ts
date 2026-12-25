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
  // What a container that is killed can leave behind: a connection that worked for the last request and not for
  // this one. A connection that has sat unused for a moment is therefore not used again.
  const answer = "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: keep-alive\r\n\r\nok";
  let connections = 0;
  const backend = createTcpServer((socket) => {
    connections++;
    socket.on("error", () => {});
    socket.once("data", () => {
      socket.write(answer);
      socket.once("data", () => socket.resetAndDestroy());
    });
  });
  await new Promise<void>((resolve) => backend.listen(0, "127.0.0.1", resolve));
  const proxy = await listen(0);
  proxy.serve(createProxy([`http://127.0.0.1:${(backend.address() as { port: number }).port}`], { idleMs: 30 }));
  for (let i = 0; i < 4; i++) {
    expect((await rawRequest(`http://127.0.0.1:${proxy.port}/mcp`, "POST", {})).body).toBe("ok");
    await new Promise((resolve) => setTimeout(resolve, 80));
  }
  expect(connections).toBe(4);
  await proxy.close();
  backend.close();
});

test("under load, connections to a server are used again, and one that is down is left out for a while", async () => {
  let connections = 0;
  const backend = createServer((_req, res) => res.end("ok")).on("connection", () => connections++);
  await new Promise<void>((resolve) => backend.listen(0, "127.0.0.1", resolve));
  const free = await listen(0);
  await free.close();
  const proxy = await listen(0);
  const alive = `http://127.0.0.1:${(backend.address() as { port: number }).port}`;
  proxy.serve(createProxy([`http://127.0.0.1:${free.port}`, alive]));
  for (let i = 0; i < 40; i++) {
    expect((await rawRequest(`http://127.0.0.1:${proxy.port}/mcp`, "POST", {})).body).toBe("ok");
  }
  expect(connections).toBe(1);
  await proxy.close();
  backend.closeAllConnections();
  backend.close();
});

test("a request that ran into a connection which the server had just closed is sent once more", async () => {
  // First a normal answer, so that the proxy keeps the connection. Then the server closes it as the next request
  // arrives, which is what a server that shuts down does with its unused connections.
  const answer = "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: keep-alive\r\n\r\nok";
  let requests = 0;
  const backend = createTcpServer((socket) => {
    socket.on("error", () => {});
    let seen = 0;
    socket.on("data", () => {
      requests++;
      if (++seen === 1) socket.write(answer);
      else socket.resetAndDestroy();
    });
  });
  await new Promise<void>((resolve) => backend.listen(0, "127.0.0.1", resolve));
  const proxy = await listen(0);
  proxy.serve(createProxy([`http://127.0.0.1:${(backend.address() as { port: number }).port}`]));
  for (let i = 0; i < 3; i++) {
    expect((await rawRequest(`http://127.0.0.1:${proxy.port}/mcp`, "POST", {})).body).toBe("ok");
  }
  // Three answered, and the second one was first sent into the closed connection.
  expect(requests).toBe(4);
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
  const answer = await rawRequest(`http://127.0.0.1:${proxy.port}/mcp`, "POST", {});
  expect([answer.status, received]).toEqual([502, 1]);
  await proxy.close();
  dying.close();
});

test("the proxy passes on what clients need and nothing else, and with no server left it says so", async () => {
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
  const get = (path: string) =>
    new Promise<[number | undefined, string]>((resolve) => {
      request({ port: proxy.port, path }, (res) => res.on("data", (d) => resolve([res.statusCode, String(d)]))).end();
    });
  // A path that names another host, an instance's own pages, and the address in its absolute form.
  for (const path of ["//evil.example/mcp", "/metrics", "/healthz", "/mcp/../metrics", "http://evil.example/mcp"]) {
    expect((await get(path))[0], path).toBe(404);
  }
  expect(await get("/mcp?x=1")).toEqual([200, "ours"]);
  expect(await get("/.well-known/oauth-protected-resource/mcp")).toEqual([200, "ours"]);
  expect(paths).toEqual(["/mcp?x=1", "/.well-known/oauth-protected-resource/mcp"]);
  await backend.close();
  expect((await rawRequest(`http://127.0.0.1:${proxy.port}/mcp`, "GET", {})).status).toBe(503);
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
