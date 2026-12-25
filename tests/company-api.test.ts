import { afterAll, beforeAll, expect, test } from "vitest";
import { createCompanyApi } from "../src/company-api/app.ts";
import { ROUTES } from "../src/company-api/routes.ts";
import { type Listening, listen } from "../src/shared/listen.ts";
import { data, json } from "./support/harness.ts";

let server: Listening;
const get = async (path: string, key = "right-key") => {
  const response = await fetch(`http://127.0.0.1:${server.port}${path}`, {
    headers: { authorization: `Bearer ${key}` },
  });
  return { status: response.status, body: await json(response) };
};
beforeAll(async () => {
  server = await listen(0);
  server.serve(createCompanyApi({ data, serviceKey: "right-key", url: "http://company.example" }));
});
afterAll(() => server.close());

const send = async (path: string, body: object, idempotencyKey?: string) => {
  const response = await fetch(`http://127.0.0.1:${server.port}${path}`, {
    method: "POST",
    headers: {
      authorization: "Bearer right-key",
      "content-type": "application/json",
      ...(idempotencyKey && { "idempotency-key": idempotencyKey }),
    },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await json(response) };
};

test("every route needs the service credential", async () => {
  for (const route of ROUTES) {
    const url = `http://127.0.0.1:${server.port}${route.path.replace(/\{\w+\}/g, "x")}`;
    const method = route.method.toUpperCase();
    expect((await fetch(url, { method, headers: { authorization: "Bearer wrong-key" } })).status).toBe(401);
    expect((await fetch(url, { method })).status).toBe(401);
  }
});

test("every route answers in the shape that its OpenAPI entry promises", async () => {
  const known: Record<string, string> = {
    customerId: "C-1001",
    orderId: "SO-1042",
    invoiceId: "INV-5001",
    sku: "BC-101",
  };
  const bodies: Record<string, object> = {
    createCustomerNote: { text: "Test", author: "test" },
    createOrderCredit: { amount_cents: 100, reason: "Test", issued_by: "test" },
    setCustomerStatus: { status: "active" },
    cancelOrder: { reason: "Test" },
  };
  const openOrder = data.orders.find((o) => o.status === "open")?.id as string;
  const { body: document } = await get("/openapi.json");
  for (const route of ROUTES) {
    const entry = document.paths[route.path][route.method];
    expect(entry.operationId).toBe(route.operationId);
    const declared = entry.parameters.filter((p: { in: string }) => p.in === "path");
    expect(declared.map((p: { name: string }) => `{${p.name}}`)).toEqual(route.path.match(/\{\w+\}/g) ?? []);
    const query = route.operationId === "getSalesReport" ? "?region=North&from=2026-01-01&to=2026-03-31" : "";
    const ids = route.operationId === "cancelOrder" ? { orderId: openOrder } : known;
    const real = route.path.replace(/\{(\w+)\}/g, (_, name) => (ids as typeof known)[name] as string) + query;
    const missing = route.path.replace(/\{\w+\}/g, "nope");
    const body = bodies[route.operationId];
    const answer = body ? await send(real, body, `shape ${route.operationId}`) : await get(real);
    expect(answer.status, route.operationId).toBe(200);
    expect(route.response.parse(answer.body)).toEqual(answer.body);
    if (route.params) {
      const { status } = body ? await send(missing, body, `missing ${route.operationId}`) : await get(missing);
      expect(status).toBe(404);
    }
  }
});

test("a change needs an idempotency key, and the same key never changes anything twice", async () => {
  const path = "/orders/SO-1044/credits";
  const credit = { amount_cents: 500, reason: "Test", issued_by: "test" };
  expect((await send(path, credit)).status).toBe(400);
  const answers = await Promise.all(Array.from({ length: 5 }, () => send(path, credit, "k1")));
  expect(new Set(answers.map((a) => a.body.id)).size).toBe(1);
  expect((await get(path)).body.total).toBe(1);
  expect((await send(path, { ...credit, amount_cents: 501 }, "k1")).status).toBe(422);
  expect((await get(path)).body.total).toBe(1);
});

test("only an open order can be cancelled", async () => {
  expect((await send("/orders/SO-1042/cancel", { reason: "Test" }, "cancel")).body.error).toContain("delivered");
});

test("credits cannot exceed the order, and a stale view of the order is refused", async () => {
  const order = data.orders.find((o) => o.id === "SO-1045");
  const path = "/orders/SO-1045/credits";
  const credit = (amount_cents: number, extra = {}) => ({ amount_cents, reason: "Test", issued_by: "test", ...extra });
  const total = order?.total_cents as number;
  expect((await send(path, credit(total + 1), "a")).status).toBe(409);
  expect((await send(path, credit(total - 1, { if_credited_cents: 0 }), "b")).status).toBe(200);
  expect((await send(path, credit(1, { if_credited_cents: 0 }), "c")).body.error).toContain("Another credit");
  expect((await send(path, credit(2), "d")).status).toBe(409);
  expect((await send("/orders/SO-1043/credits", credit(1), "e")).body.error).toContain("cancelled");
});

test("filters and pages", async () => {
  const north = data.orders.filter((o) => o.region === "North" && o.status === "delivered");
  const { body } = await get("/orders?region=North&status=delivered&limit=7&offset=3");
  expect(body.total).toBe(north.length);
  expect(body.items.map((o: { id: string }) => o.id)).toEqual(
    north
      .map((o) => o.id)
      .reverse()
      .slice(3, 10),
  );
  const two = await get("/customers?region=North&region=West&limit=100");
  expect(two.body.total).toBe(40);
});

test("a wrong or unknown parameter is refused, not ignored", async () => {
  for (const query of ["limit=0", "limit=101", "region=Mars", "placed_from=yesterday", "regoin=North"]) {
    expect((await get(`/orders?${query}`)).status, query).toBe(400);
  }
});
