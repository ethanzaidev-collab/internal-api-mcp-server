import { describe, expect, test } from "vitest";
import policyFile from "../config/policy.json" with { type: "json" };
import { ORDER_STATUSES, REGIONS } from "../src/company-api/types.ts";
import type { CompanyApi } from "../src/mcp/company-api.ts";
import { PageHandles } from "../src/mcp/page-handles.ts";
import { accessFor, type Policy, parsePolicy, TOOL_NAMES } from "../src/mcp/policy.ts";
import { TOOLS } from "../src/mcp/server.ts";
import { ANA, ask, askAllPages, data, FIONA, PEOPLE, post, SAM, useStack } from "./support/harness.ts";

const upstream: { url: string; headers: Record<string, unknown> }[] = [];
let policy: Policy = parsePolicy(policyFile);
const context = useStack({ policy: () => policy, onUpstreamRequest: (request) => upstream.push(request) });

const ids = (records: { id: string }[]) => records.map((r) => r.id).sort();
// biome-ignore lint/suspicious/noExplicitAny: results are looked into freely
const collect = (pages: any[], list: string, id: string) => pages.flatMap((p) => p[list].map((r: any) => r[id])).sort();

describe.each(PEOPLE)("$id ($role, $regions)", ({ id: person, role, regions }) => {
  const mine = <T extends { region: string }>(records: T[]) => records.filter((r) => regions.includes(r.region));

  test("sees the tools of the role and no others", async () => {
    const { tools } = await (await context.signIn(person)).client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([...policyFile.roles[role as "sales"].tools].sort());
  });

  test("find_customers and list_orders return exactly the records of these regions, each once", async () => {
    const session = await context.signIn(person);
    expect(collect(await askAllPages(session, "find_customers"), "customers", "customer_id")).toEqual(
      ids(mine(data.customers)),
    );
    expect(collect(await askAllPages(session, "list_orders"), "orders", "order_id")).toEqual(ids(mine(data.orders)));
  });

  test("filters narrow that set and never widen it", async () => {
    const session = await context.signIn(person);
    for (const status of ORDER_STATUSES) {
      const pages = await askAllPages(session, "list_orders", { status });
      expect(collect(pages, "orders", "order_id")).toEqual(ids(mine(data.orders).filter((o) => o.status === status)));
    }
    for (const region of REGIONS) {
      const answer = ask(session, "find_customers", { region });
      if (regions.includes(region)) expect((await answer).total).toBe(20);
      else await expect(answer).rejects.toThrow(`not in ${region}`);
    }
  });

  test("orders of all 80 customers: own ones are listed, the others look like they do not exist", async () => {
    const session = await context.signIn(person);
    for (const customer of data.customers) {
      const answer = askAllPages(session, "list_orders", { customer_id: customer.id });
      if (regions.includes(customer.region)) {
        const expected = data.orders.filter((o) => o.customer_id === customer.id);
        expect(collect(await answer, "orders", "order_id")).toEqual(ids(expected));
      } else {
        const error = await answer.then(
          () => "",
          (err: Error) => err.message,
        );
        const unknown = await ask(session, "list_orders", { customer_id: "C-9999" }).catch((err: Error) => err.message);
        expect(error.replaceAll(customer.id, "C-9999")).toBe(unknown);
      }
    }
  });

  test("searching for a hidden customer's name, email or id finds nothing", async () => {
    const session = await context.signIn(person);
    for (const hidden of data.customers.filter((c) => !regions.includes(c.region)).slice(0, 12)) {
      for (const search of [hidden.name, hidden.contact_email, hidden.id]) {
        const { customers } = await ask(session, "find_customers", { search });
        expect(customers.map((c: { customer_id: string }) => c.customer_id)).not.toContain(hidden.id);
      }
    }
  });
});

test("protected fields never leave the server, whatever the role", async () => {
  for (const { id, role } of PEOPLE) {
    const session = await context.signIn(id);
    const text = JSON.stringify([
      await askAllPages(session, "find_customers"),
      await askAllPages(session, "list_orders"),
    ]);
    expect(text).not.toMatch(/TEST-TAX|TEST-ACCT|unit_cost/);
    expect(text.includes("credit_limit")).toBe(role !== "support");
  }
});

test("a tool that the role does not have cannot be called by name", async () => {
  policy = parsePolicy({
    ...policyFile,
    roles: { ...policyFile.roles, support: { ...policyFile.roles.support, tools: ["find_customers"] } },
  });
  try {
    const session = await context.signIn(SAM);
    const response = await post(
      context.stack.mcpUrl,
      "tools/call",
      { name: "list_orders", arguments: {} },
      {
        authorization: `Bearer ${session.accessToken}`,
      },
    );
    const body = await response.text();
    expect(body).toMatch(/"error"/);
    expect(body).not.toMatch(/SO-\d/);
  } finally {
    policy = parsePolicy(policyFile);
  }
});

test("access that was taken away is gone on the next request, with the same token", async () => {
  const { accessToken } = await context.signIn(ANA);
  const list = () => post(context.stack.mcpUrl, "tools/list", {}, { authorization: `Bearer ${accessToken}` });
  expect((await list()).status).toBe(200);
  const { [ANA]: _, ...rest } = policyFile.people;
  policy = parsePolicy({ ...policyFile, people: rest });
  try {
    expect((await list()).status).toBe(403);
  } finally {
    policy = parsePolicy(policyFile);
  }
});

test("the user's token never reaches the company API, and the service credential never reaches the client", async () => {
  const session = await context.signIn(FIONA);
  upstream.length = 0;
  const results = JSON.stringify([
    await ask(session, "find_customers"),
    await ask(session, "list_orders", { customer_id: "C-1001" }),
  ]);
  expect(upstream.length).toBeGreaterThanOrEqual(3);
  const sent = JSON.stringify(upstream);
  expect(sent).not.toContain(session.accessToken);
  expect(sent).not.toContain(FIONA);
  const credentials = new Set(upstream.map((r) => String(r.headers.authorization).replace("Bearer ", "")));
  expect(credentials.size).toBe(1);
  for (const credential of credentials) expect(results).not.toContain(credential);
});

describe("a company API that misbehaves", () => {
  const access = accessFor(parsePolicy(policyFile), ANA);
  if (!access) throw new Error("no access");
  const everything: CompanyApi = {
    listCustomers: async () => ({ items: data.customers.slice(0, 25), total: 80 }),
    listOrders: async () => ({ items: data.orders.slice(0, 25), total: 600 }),
    getCustomer: async () => data.customers.find((c) => c.region === "North") ?? null,
  };
  const toolContext = { access, api: everything, handles: new PageHandles("k".repeat(32)) };

  test.each(TOOL_NAMES)("%s returns nothing when the region filter was ignored upstream", async (name) => {
    await expect(TOOLS[name].run({} as never, toolContext)).rejects.toThrow("outside the requested regions");
  });

  test("a field added upstream does not appear in the result", async () => {
    const extra = { ...data.customers[0], internal_remark: "do not show" } as (typeof data.customers)[0];
    const api = { ...everything, listCustomers: async () => ({ items: [extra as never], total: 1 }) };
    const result = await TOOLS.find_customers.run({} as never, { ...toolContext, api });
    expect(JSON.stringify(result)).not.toContain("do not show");
  });
});
