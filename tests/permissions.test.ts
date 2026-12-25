import { describe, expect, test } from "vitest";
import policyFile from "../config/policy.json" with { type: "json" };
import { ORDER_STATUSES, REGIONS } from "../src/company-api/types.ts";
import type { CompanyApi } from "../src/mcp/company-api.ts";
import { accessFor, type Policy, parsePolicy, type ToolName } from "../src/mcp/policy.ts";
import { TOOLS } from "../src/mcp/tools/index.ts";
import { Signer } from "../src/shared/signer.ts";
import {
  ANA,
  ask,
  askAllPages,
  data,
  FIONA,
  forEach,
  OLGA,
  PEOPLE,
  post,
  refusal,
  SAM,
  useStack,
} from "./support/harness.ts";

const upstream: { url: string; method: string; headers: Record<string, unknown> }[] = [];
let policy: Policy = parsePolicy(policyFile);
const context = useStack({ policy: () => policy, onUpstreamRequest: (request) => upstream.push(request) });

const ids = (records: { id: string }[]) => records.map((r) => r.id).sort();
// biome-ignore lint/suspicious/noExplicitAny: results are looked into freely
const collect = (pages: any[], list: string, id: string) => pages.flatMap((p) => p[list].map((r: any) => r[id])).sort();
const cents = (usd: number) => Math.round(usd * 100);
const sum = (values: number[]) => values.reduce((a, b) => a + b, 0);

describe.each(PEOPLE)("$id ($role, $regions)", ({ id: person, role, regions }) => {
  const rules: { tools: string[]; hidden_fields: string[] } = policyFile.roles[role];
  const mine = <T extends { region: string }>(records: T[]) =>
    records.filter((r) => (regions as string[]).includes(r.region));

  test("sees the tools of the role and no others", async () => {
    const { tools } = await (await context.signIn(person)).client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([...rules.tools].sort());
  });

  test("find_customers and list_orders return exactly the records of these regions, each once", async () => {
    const session = await context.signIn(person);
    const customers = await askAllPages(session, "find_customers");
    expect(collect(customers, "customers", "customer_id")).toEqual(ids(mine(data.customers)));
    expect(collect(await askAllPages(session, "list_orders"), "orders", "order_id")).toEqual(ids(mine(data.orders)));
  });

  test("filters narrow that set and never widen it", async () => {
    const session = await context.signIn(person);
    for (const status of ORDER_STATUSES) {
      const pages = await askAllPages(session, "list_orders", { status });
      expect(collect(pages, "orders", "order_id")).toEqual(ids(mine(data.orders).filter((o) => o.status === status)));
    }
    for (const region of REGIONS) {
      if (regions.includes(region)) expect((await ask(session, "find_customers", { region })).total).toBe(20);
      else expect(await refusal(session, "find_customers", { region })).toContain(`not ${region}`);
    }
  });

  test("all 80 customers, with every tool that takes one: the others look like they do not exist", async () => {
    const session = await context.signIn(person);
    const calls: [tool: ToolName, args: Record<string, unknown>][] = [
      ["list_orders", {}],
      ["get_customer", {}],
    ];
    calls.push(["add_customer_note", { text: "A note" }]);
    for (const [tool, args] of calls) {
      const unknown = await refusal(session, tool, { ...args, customer_id: "C-9999" });
      expect(unknown).toContain("There is no customer C-9999");
      await forEach(data.customers, async (customer) => {
        if (regions.includes(customer.region)) {
          if (tool === "list_orders") {
            const pages = await askAllPages(session, tool, { customer_id: customer.id });
            const expected = data.orders.filter((o) => o.customer_id === customer.id);
            expect(collect(pages, "orders", "order_id")).toEqual(ids(expected));
          }
          if (tool === "get_customer") {
            const result = await ask(session, tool, { customer_id: customer.id });
            const unpaid = data.invoices.filter((i) => i.customer_id === customer.id && i.status !== "paid");
            const overdue = unpaid.filter((i) => i.status === "overdue");
            expect(cents(result.unpaid_usd)).toBe(sum(unpaid.map((i) => i.amount_cents)));
            expect(cents(result.overdue_usd)).toBe(sum(overdue.map((i) => i.amount_cents)));
            expect(result.notes_total).toBe(data.notes.filter((n) => n.customer_id === customer.id).length);
          }
        } else {
          const error = await refusal(session, tool, { ...args, customer_id: customer.id });
          expect(error.replaceAll(customer.id, "C-9999")).toBe(unknown);
        }
      });
    }
  });

  test("all 600 orders, with every tool that takes one", async () => {
    const session = await context.signIn(person);
    const tools: [ToolName, object][] = [["get_order", {}]];
    if (rules.tools.includes("issue_order_credit")) tools.push(["issue_order_credit", { percent: 1, reason: "Test" }]);
    for (const [tool, args] of tools) {
      const unknown = await refusal(session, tool, { ...args, order_id: "SO-9999" });
      expect(unknown).toContain("There is no order SO-9999");
      await forEach(data.orders, async (order) => {
        if (!regions.includes(order.region)) {
          const error = await refusal(session, tool, { ...args, order_id: order.id });
          expect(error.replaceAll(order.id, "SO-9999")).toBe(unknown);
        } else if (tool === "get_order") {
          const result = await ask(session, tool, { order_id: order.id });
          expect(cents(result.total_usd)).toBe(order.total_cents);
          expect(result.lines).toHaveLength(order.lines.length);
          expect(result.invoice?.invoice_id).toBe(data.invoices.find((i) => i.order_id === order.id)?.id);
        }
      });
    }
  }, 60_000);

  test("sales figures cover these regions only and match a count from the raw orders", async () => {
    const session = await context.signIn(person);
    const [from, to] = ["2026-07-01", "2026-09-30"];
    if (!rules.tools.includes("sales_summary")) {
      await expect(session.call("sales_summary", { from, to })).rejects.toThrow("sales_summary");
      return;
    }
    const counted = mine(data.orders).filter(
      (o) => o.status !== "cancelled" && o.placed_on >= from && o.placed_on <= to,
    );
    const category = new Map(data.products.map((p) => [p.sku, p.category]));
    const parts: Record<string, (o: (typeof counted)[0]) => [string, number][]> = {
      region: (o) => [[o.region, o.total_cents]],
      month: (o) => [[o.placed_on.slice(0, 7), o.total_cents]],
      customer: (o) => [[o.customer_id, o.total_cents]],
      category: (o) => o.lines.map((l) => [category.get(l.sku) as string, l.line_total_cents]),
    };
    for (const [group_by, split] of Object.entries(parts)) {
      const result = await ask(session, "sales_summary", { from, to, group_by });
      expect(result.regions).toEqual(regions);
      expect(cents(result.sales_usd)).toBe(sum(counted.map((o) => o.total_cents)));
      expect(result.orders).toBe(counted.length);
      const expected = new Map<string, number>();
      for (const [key, value] of counted.flatMap(split)) expected.set(key, (expected.get(key) ?? 0) + value);
      expect(result.rows_total).toBe([...expected.values()].filter(Boolean).length);
      for (const row of result.rows) expect(cents(row.sales_usd), `${group_by} ${row.id}`).toBe(expected.get(row.id));
      expect(result.complete).toBe(result.rows.length === result.rows_total);
    }
    for (const region of REGIONS.filter((r) => !regions.includes(r))) {
      expect(await refusal(session, "sales_summary", { from, to, region })).toContain(`not ${region}`);
    }
  });

  test("searching for a hidden customer's name, email or id finds nothing", async () => {
    const session = await context.signIn(person);
    await forEach(
      data.customers.filter((c) => !regions.includes(c.region)),
      async (hidden) => {
        for (const search of [hidden.name, hidden.contact_email, hidden.id]) {
          const { customers } = await ask(session, "find_customers", { search });
          expect(customers.map((c: { customer_id: string }) => c.customer_id)).not.toContain(hidden.id);
        }
      },
    );
  });

  test("protected fields appear for the roles that may see them and nowhere else", async () => {
    const session = await context.signIn(person);
    const customer = mine(data.customers)[0] as (typeof data.customers)[0];
    const order = mine(data.orders)[0] as (typeof data.orders)[0];
    const full = await ask(session, "get_customer", { customer_id: customer.id });
    for (const [field, name] of [
      ["tax_id", "tax_id"],
      ["bank_account", "bank_account"],
      ["credit_limit", "credit_limit_usd"],
    ]) {
      const hidden = rules.hidden_fields.includes(field as string);
      expect((name as string) in full, field).toBe(!hidden);
      expect(full.not_shown_to_you.includes(field)).toBe(hidden);
    }
    const others = JSON.stringify([
      await askAllPages(session, "find_customers"),
      await askAllPages(session, "list_orders"),
      await ask(session, "get_order", { order_id: order.id }),
    ]);
    expect(others).not.toMatch(/TEST-TAX|TEST-ACCT|unit_cost/);
    expect(others.includes("credit_limit")).toBe(!rules.hidden_fields.includes("credit_limit"));
  });
});

test("the IT administrator reads the call log, not the company's data", async () => {
  expect((await (await context.signIn(OLGA)).client.listTools()).tools).toEqual([]);
});

test("a tool that the role does not have cannot be called by name", async () => {
  const headers = { authorization: `Bearer ${(await context.signIn(SAM)).accessToken()}` };
  const params = { name: "issue_order_credit", arguments: { order_id: "SO-1042", percent: 1, reason: "Test" } };
  const body = await (await post(context.stack.mcpUrl, "tools/call", params, headers)).text();
  expect(body).toMatch(/"error"/);
  expect(
    await context.stack.db.query("SELECT 1 FROM actions WHERE person = $1 AND tool = $2", [SAM, params.name]),
  ).toEqual([]);
});

test("access that was taken away is gone on the next request, with the same token", async () => {
  const token = (await context.signIn(ANA)).accessToken();
  const list = () => post(context.stack.mcpUrl, "tools/list", {}, { authorization: `Bearer ${token}` });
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
  const session = await context.signIn(FIONA, "auto", () => ({ action: "accept", content: { confirm: true } }));
  upstream.length = 0;
  const results = JSON.stringify([
    await ask(session, "find_customers"),
    await ask(session, "get_customer", { customer_id: "C-1001" }),
    await ask(session, "list_orders", { customer_id: "C-1001" }),
    await ask(session, "get_order", { order_id: "SO-1042" }),
    await ask(session, "sales_summary", { from: "2026-01-01", to: "2026-01-31" }),
    await ask(session, "issue_order_credit", { order_id: "SO-1044", percent: 1, reason: "Test" }),
    await ask(session, "add_customer_note", { customer_id: "C-1001", text: "Test" }),
  ]);
  expect(new Set(upstream.map((r) => r.method))).toEqual(new Set(["GET", "POST"]));
  const sent = JSON.stringify(upstream);
  expect(sent).not.toContain(session.accessToken());
  const credentials = new Set(upstream.map((r) => String(r.headers.authorization).replace("Bearer ", "")));
  expect(credentials.size).toBe(1);
  for (const credential of credentials) expect(results).not.toContain(credential);
});

describe("a company API that misbehaves", () => {
  const access = accessFor(parsePolicy(policyFile), ANA);
  if (!access) throw new Error("no access");
  const north = data.customers.find((c) => c.region === "North");
  const order = data.orders.find((o) => o.region === "North");
  if (!north || !order) throw new Error("no data");
  const south = <T extends { region: string }>(records: T[]) => records.filter((r) => r.region === "South").slice(0, 1);
  const report = { rows: [], orders: 1, sales_cents: 1, credits_cents: 0 };
  /** Finds the record that was asked for, and otherwise ignores every filter. */
  const everything = {
    listCustomers: async () => ({ items: data.customers.slice(0, 25), total: 80 }),
    listOrders: async () => ({ items: data.orders.slice(0, 25), total: 600 }),
    listInvoices: async () => ({ items: south(data.invoices), total: 1 }),
    listCustomerNotes: async () => ({ items: [], total: 0 }),
    listOrderCredits: async () => ({ items: [], total: 0 }),
    getCustomer: async () => north,
    getOrder: async () => order,
    getSalesReport: async () => ({ region: "South", ...report }),
  } as unknown as CompanyApi;
  const toolContext = { access, api: everything, signer: new Signer("k".repeat(32)), findAction: async () => null };

  test.each<[ToolName, object]>([
    ["find_customers", {}],
    ["list_orders", {}],
    ["get_customer", { customer_id: "C-1001" }],
    ["get_order", { order_id: "SO-1001" }],
    ["sales_summary", { from: "2026-01-01", to: "2026-01-31", group_by: "region" }],
  ])("%s returns nothing when the answer covers other regions than asked for", async (name, input) => {
    const tool = TOOLS[name];
    if (tool.kind !== "read") throw new Error("not a read tool");
    await expect(tool.run(input as never, toolContext)).rejects.toThrow(
      /outside the requested regions|Asked for the sales/,
    );
  });

  test("a field added upstream does not appear in the result", async () => {
    const extra = { ...north, internal_remark: "do not show" };
    const api = {
      ...everything,
      listCustomers: async () => ({ items: [extra], total: 1 }),
      getCustomer: async () => extra,
      listInvoices: async () => ({ items: [], total: 0 }),
      getOrder: async () => ({ ...order, internal_remark: "do not show" }),
    } as unknown as CompanyApi;
    for (const [name, input] of [
      ["find_customers", {}],
      ["get_customer", { customer_id: "C-1001" }],
      ["get_order", { order_id: "SO-1001" }],
    ] as const) {
      const tool = TOOLS[name];
      if (tool.kind !== "read") throw new Error("not a read tool");
      expect(JSON.stringify(await tool.run(input as never, { ...toolContext, api }))).not.toContain("do not show");
    }
  });
});
