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

test("every route needs the service credential", async () => {
  for (const route of ROUTES) {
    const path = route.path.replace(/\{\w+\}/g, "x");
    expect((await get(path, "wrong-key")).status).toBe(401);
    expect((await fetch(`http://127.0.0.1:${server.port}${path}`)).status).toBe(401);
  }
});

test("every route answers in the shape that its OpenAPI entry promises", async () => {
  const known: Record<string, string> = {
    customerId: "C-1001",
    orderId: "SO-1042",
    invoiceId: "INV-5001",
    sku: "BC-101",
  };
  const { body: document } = await get("/openapi.json");
  expect(Object.keys(document.paths)).toEqual(ROUTES.map((r) => r.path));
  for (const route of ROUTES) {
    const { status, body } = await get(route.path.replace(/\{(\w+)\}/g, (_, name) => known[name] as string));
    expect(status).toBe(200);
    expect(route.response.parse(body)).toEqual(body);
    const declared = document.paths[route.path].get.parameters.filter((p: { in: string }) => p.in === "path");
    expect(declared.map((p: { name: string }) => `{${p.name}}`)).toEqual(route.path.match(/\{\w+\}/g) ?? []);
    if (route.params) expect((await get(route.path.replace(/\{\w+\}/g, "nope"))).status).toBe(404);
  }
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
