import * as z from "zod";
import { type Credit, type Dataset, ORDER_STATUSES, REGIONS, SALES_GROUPS } from "./types.ts";

/**
 * The company's existing API, as its own developers would have written it. It knows nothing about MCP or about the
 * people behind a request: it trusts one service credential and returns every field. The routes are data, so that
 * the OpenAPI document cannot drift from what is served.
 */
export interface Route {
  method: "get" | "post";
  path: string;
  operationId: string;
  summary: string;
  tag: string;
  params?: z.ZodObject;
  query?: z.ZodObject;
  body?: z.ZodObject;
  response: z.ZodType;
  /** Returns undefined when the object does not exist. Throws Refusal when a rule of the business says no. */
  handle(state: CompanyState, input: Record<string, unknown>): unknown;
}

export interface CompanyState extends Dataset {
  credits: Credit[];
}

/** Answered with 409: the request was understood, and the current state of the record does not allow it. */
export class Refusal extends Error {}

const cents = (what: string) => z.int().describe(`${what}, in US cents`);
const day = (what: string) => z.iso.date().describe(what);
const region = z.enum(REGIONS);

const customer = z.object({
  id: z.string(),
  name: z.string(),
  region,
  status: z.enum(["active", "on_hold"]),
  contact_name: z.string(),
  contact_email: z.string(),
  phone: z.string(),
  payment_terms: z.string(),
  credit_limit_cents: cents("Credit limit"),
  tax_id: z.string(),
  bank_account: z.string(),
  created_on: day("Date the account was opened"),
});
const orderLine = z.object({
  sku: z.string(),
  product_name: z.string(),
  quantity: z.int(),
  unit_price_cents: cents("Price per unit"),
  line_total_cents: cents("Quantity times unit price"),
});
const order = z.object({
  id: z.string(),
  customer_id: z.string(),
  customer_name: z.string(),
  region,
  placed_on: day("Date the order was placed"),
  status: z.enum(ORDER_STATUSES),
  message: z.string().nullable().describe("What the customer typed at checkout"),
  lines: z.array(orderLine),
  total_cents: cents("Order total"),
});
const invoice = z.object({
  id: z.string(),
  order_id: z.string(),
  customer_id: z.string(),
  region,
  issued_on: day("Issue date"),
  due_on: day("Due date"),
  status: z.enum(["paid", "due", "overdue"]),
  amount_cents: cents("Invoice amount"),
});
const note = z.object({
  id: z.string(),
  customer_id: z.string(),
  author: z.string(),
  written_on: day("Date the note was written"),
  text: z.string(),
});
const product = z.object({
  sku: z.string(),
  name: z.string(),
  category: z.string(),
  unit_price_cents: cents("List price"),
  unit_cost_cents: cents("What the company pays"),
});

const paging = {
  limit: z.coerce.number().int().min(1).max(100).default(20).describe("Page size"),
  offset: z.coerce.number().int().min(0).default(0).describe("Number of items to skip"),
};
/** Repeat the parameter to ask for several regions. */
const regionFilter = z
  .preprocess((value) => (value === undefined || Array.isArray(value) ? value : [value]), z.array(region).optional())
  .describe("Only these regions; repeat for several");

const credit = z.object({
  id: z.string(),
  order_id: z.string(),
  region,
  amount_cents: cents("Amount credited"),
  reason: z.string(),
  issued_by: z.string(),
  issued_on: day("Date the credit was issued"),
});
const salesReport = z.object({
  region,
  rows: z.array(
    z.object({ key: z.string(), label: z.string(), orders: z.int(), sales_cents: cents("Sales of this group") }),
  ),
  orders: z.int(),
  sales_cents: cents("Sales before credits"),
  credits_cents: cents("Credits issued on these orders"),
});

const page = (item: z.ZodType) => z.object({ items: z.array(item), total: z.int().describe("Items on all pages") });

const route = <P extends z.ZodObject, Q extends z.ZodObject, B extends z.ZodObject>(
  definition: Omit<Route, "method" | "handle" | "params" | "query" | "body"> & {
    params?: P;
    query?: Q;
    body?: B;
    handle(state: CompanyState, input: z.output<P> & z.output<Q> & z.output<B>): unknown;
  },
): Route => ({ method: definition.body ? "post" : "get", ...definition }) as Route;

const sum = (values: number[]) => values.reduce((total, value) => total + value, 0);

function slice<T>(items: T[], { limit, offset }: { limit: number; offset: number }) {
  return { items: items.slice(offset, offset + limit), total: items.length };
}

const contains = (haystack: string, needle: string) => haystack.toLowerCase().includes(needle.toLowerCase());

export const ROUTES: Route[] = [
  route({
    path: "/customers",
    operationId: "listCustomers",
    summary: "List customers, by name",
    tag: "customers",
    query: z.object({
      q: z.string().optional().describe("Text to look for in the name, id or contact"),
      region: regionFilter,
      status: customer.shape.status.optional(),
      ...paging,
    }),
    response: page(customer),
    handle: (data, input) =>
      slice(
        data.customers
          .filter(
            (c) =>
              (!input.region || input.region.includes(c.region)) &&
              (!input.status || c.status === input.status) &&
              (!input.q || [c.id, c.name, c.contact_name, c.contact_email].some((v) => contains(v, input.q as string))),
          )
          .sort((a, b) => (a.name < b.name ? -1 : 1)),
        input,
      ),
  }),
  route({
    path: "/customers/{customerId}",
    operationId: "getCustomer",
    summary: "Get one customer",
    tag: "customers",
    params: z.object({ customerId: z.string() }),
    response: customer,
    handle: (data, input) => data.customers.find((c) => c.id === input.customerId),
  }),
  route({
    path: "/customers/{customerId}/notes",
    operationId: "listCustomerNotes",
    summary: "List the notes on a customer, newest first",
    tag: "customers",
    params: z.object({ customerId: z.string() }),
    query: z.object(paging),
    response: page(note),
    handle: (data, input) =>
      data.customers.some((c) => c.id === input.customerId)
        ? slice(
            data.notes
              .filter((n) => n.customer_id === input.customerId)
              .sort((a, b) => (a.written_on > b.written_on ? -1 : 1)),
            input,
          )
        : undefined,
  }),
  route({
    path: "/orders",
    operationId: "listOrders",
    summary: "List orders, newest first",
    tag: "orders",
    query: z.object({
      customer_id: z.string().optional().describe("Only this customer's orders"),
      region: regionFilter,
      status: z.enum(ORDER_STATUSES).optional(),
      placed_from: z.iso.date().optional().describe("First order date to include"),
      placed_to: z.iso.date().optional().describe("Last order date to include"),
      ...paging,
    }),
    response: page(order),
    handle: (data, input) =>
      slice(
        data.orders
          .filter(
            (o) =>
              (!input.customer_id || o.customer_id === input.customer_id) &&
              (!input.region || input.region.includes(o.region)) &&
              (!input.status || o.status === input.status) &&
              (!input.placed_from || o.placed_on >= input.placed_from) &&
              (!input.placed_to || o.placed_on <= input.placed_to),
          )
          // Ids rise with the date, so this is newest first with a fixed order inside a day.
          .sort((a, b) => (a.id > b.id ? -1 : 1)),
        input,
      ),
  }),
  route({
    path: "/orders/{orderId}",
    operationId: "getOrder",
    summary: "Get one order with its lines",
    tag: "orders",
    params: z.object({ orderId: z.string() }),
    response: order,
    handle: (data, input) => data.orders.find((o) => o.id === input.orderId),
  }),
  route({
    path: "/invoices",
    operationId: "listInvoices",
    summary: "List invoices, newest first",
    tag: "invoices",
    query: z.object({
      customer_id: z.string().optional(),
      order_id: z.string().optional(),
      region: regionFilter,
      status: invoice.shape.status.optional(),
      ...paging,
    }),
    response: page(invoice),
    handle: (data, input) =>
      slice(
        data.invoices
          .filter(
            (i) =>
              (!input.customer_id || i.customer_id === input.customer_id) &&
              (!input.order_id || i.order_id === input.order_id) &&
              (!input.region || input.region.includes(i.region)) &&
              (!input.status || i.status === input.status),
          )
          .sort((a, b) => (a.id > b.id ? -1 : 1)),
        input,
      ),
  }),
  route({
    path: "/invoices/{invoiceId}",
    operationId: "getInvoice",
    summary: "Get one invoice",
    tag: "invoices",
    params: z.object({ invoiceId: z.string() }),
    response: invoice,
    handle: (data, input) => data.invoices.find((i) => i.id === input.invoiceId),
  }),
  route({
    path: "/products",
    operationId: "listProducts",
    summary: "List products, by SKU",
    tag: "products",
    query: z.object({ category: z.string().optional(), ...paging }),
    response: page(product),
    handle: (data, input) =>
      slice(
        data.products.filter((p) => !input.category || p.category === input.category),
        input,
      ),
  }),
  route({
    path: "/products/{sku}",
    operationId: "getProduct",
    summary: "Get one product",
    tag: "products",
    params: z.object({ sku: z.string() }),
    response: product,
    handle: (data, input) => data.products.find((p) => p.sku === input.sku),
  }),
  route({
    path: "/customers/{customerId}/notes",
    operationId: "createCustomerNote",
    summary: "Add a note to a customer",
    tag: "customers",
    params: z.object({ customerId: z.string() }),
    body: z.object({ text: z.string().min(1).max(1000), author: z.string().min(1) }),
    response: note,
    handle: (state, input) => {
      if (!state.customers.some((c) => c.id === input.customerId)) return undefined;
      const created = {
        id: `N-${2001 + state.notes.length}`,
        customer_id: input.customerId,
        author: input.author,
        written_on: state.as_of,
        text: input.text,
      };
      state.notes.push(created);
      return created;
    },
  }),
  route({
    path: "/orders/{orderId}/credits",
    operationId: "listOrderCredits",
    summary: "List the credits on an order",
    tag: "orders",
    params: z.object({ orderId: z.string() }),
    response: z.object({ items: z.array(credit), total: z.int() }),
    handle: (state, input) => {
      if (!state.orders.some((o) => o.id === input.orderId)) return undefined;
      const items = state.credits.filter((c) => c.order_id === input.orderId);
      return { items, total: items.length };
    },
  }),
  route({
    path: "/orders/{orderId}/credits",
    operationId: "createOrderCredit",
    summary: "Issue a credit on an order",
    tag: "orders",
    params: z.object({ orderId: z.string() }),
    body: z.object({
      amount_cents: z.int().min(1).describe("Amount to credit, in US cents"),
      reason: z.string().min(1).max(200),
      issued_by: z.string().min(1),
      if_credited_cents: z
        .int()
        .min(0)
        .optional()
        .describe("Refuse unless exactly this much was credited on the order before"),
    }),
    response: credit,
    handle: (state, input) => {
      const target = state.orders.find((o) => o.id === input.orderId);
      if (!target) return undefined;
      const before = sum(state.credits.filter((c) => c.order_id === target.id).map((c) => c.amount_cents));
      if (target.status === "cancelled") throw new Refusal("The order is cancelled");
      if (input.if_credited_cents !== undefined && input.if_credited_cents !== before) {
        throw new Refusal("Another credit was issued on this order in the meantime");
      }
      if (before + input.amount_cents > target.total_cents) {
        throw new Refusal("The credits would exceed the order total");
      }
      const created: Credit = {
        id: `CR-${7001 + state.credits.length}`,
        order_id: target.id,
        region: target.region,
        amount_cents: input.amount_cents,
        reason: input.reason,
        issued_by: input.issued_by,
        issued_on: state.as_of,
      };
      state.credits.push(created);
      return created;
    },
  }),
  route({
    path: "/reports/sales",
    operationId: "getSalesReport",
    summary: "Sales of one region over a period, without cancelled orders",
    tag: "reports",
    query: z.object({
      region,
      from: z.iso.date().describe("First order date to include"),
      to: z.iso.date().describe("Last order date to include"),
      group_by: z.enum(SALES_GROUPS).default("total"),
    }),
    response: salesReport,
    handle: (state, { region, from, to, group_by }) => {
      const orders = state.orders.filter(
        (o) => o.region === region && o.status !== "cancelled" && o.placed_on >= from && o.placed_on <= to,
      );
      const category = new Map(state.products.map((p) => [p.sku, p.category]));
      const rows = new Map<string, { key: string; label: string; orders: number; sales_cents: number }>();
      const add = (key: string, label: string, sales_cents: number) => {
        const row = rows.get(key) ?? { key, label, orders: 0, sales_cents: 0 };
        rows.set(key, { ...row, orders: row.orders + 1, sales_cents: row.sales_cents + sales_cents });
      };
      for (const o of orders) {
        if (group_by === "month") add(o.placed_on.slice(0, 7), o.placed_on.slice(0, 7), o.total_cents);
        else if (group_by === "customer") add(o.customer_id, o.customer_name, o.total_cents);
        else if (group_by === "total") add("total", "All orders", o.total_cents);
        else {
          for (const name of new Set(o.lines.map((l) => category.get(l.sku) as string))) {
            add(name, name, sum(o.lines.filter((l) => category.get(l.sku) === name).map((l) => l.line_total_cents)));
          }
        }
      }
      const ids = new Set(orders.map((o) => o.id));
      return {
        region,
        rows: [...rows.values()].sort((a, b) => (a.key < b.key ? -1 : 1)),
        orders: orders.length,
        sales_cents: sum(orders.map((o) => o.total_cents)),
        credits_cents: sum(state.credits.filter((c) => ids.has(c.order_id)).map((c) => c.amount_cents)),
      };
    },
  }),
  route({
    path: "/customers/{customerId}/orders",
    operationId: "listCustomerOrders",
    summary: "List the orders of one customer, newest first",
    tag: "customers",
    params: z.object({ customerId: z.string() }),
    query: z.object({ status: z.enum(ORDER_STATUSES).optional(), ...paging }),
    response: page(order),
    handle: (state, input) =>
      state.customers.some((c) => c.id === input.customerId)
        ? slice(
            state.orders
              .filter((o) => o.customer_id === input.customerId && (!input.status || o.status === input.status))
              .sort((a, b) => (a.id > b.id ? -1 : 1)),
            input,
          )
        : undefined,
  }),
  route({
    path: "/customers/{customerId}/invoices",
    operationId: "listCustomerInvoices",
    summary: "List the invoices of one customer, newest first",
    tag: "customers",
    params: z.object({ customerId: z.string() }),
    query: z.object({ status: invoice.shape.status.optional(), ...paging }),
    response: page(invoice),
    handle: (state, input) =>
      state.customers.some((c) => c.id === input.customerId)
        ? slice(
            state.invoices
              .filter((i) => i.customer_id === input.customerId && (!input.status || i.status === input.status))
              .sort((a, b) => (a.id > b.id ? -1 : 1)),
            input,
          )
        : undefined,
  }),
  route({
    path: "/customers/{customerId}/status",
    operationId: "setCustomerStatus",
    summary: "Put a customer on hold, or make it active again",
    tag: "customers",
    params: z.object({ customerId: z.string() }),
    body: z.object({ status: customer.shape.status }),
    response: customer,
    handle: (state, input) => {
      const index = state.customers.findIndex((c) => c.id === input.customerId);
      const found = state.customers[index];
      if (!found) return undefined;
      const changed = { ...found, status: input.status };
      state.customers[index] = changed;
      return changed;
    },
  }),
  route({
    path: "/orders/{orderId}/cancel",
    operationId: "cancelOrder",
    summary: "Cancel an order that has not been shipped",
    tag: "orders",
    params: z.object({ orderId: z.string() }),
    body: z.object({ reason: z.string().min(1).max(200) }),
    response: order,
    handle: (state, input) => {
      const index = state.orders.findIndex((o) => o.id === input.orderId);
      const found = state.orders[index];
      if (!found) return undefined;
      if (found.status !== "open") throw new Refusal(`The order is ${found.status}`);
      const changed = { ...found, status: "cancelled" as const };
      state.orders[index] = changed;
      return changed;
    },
  }),
  route({
    path: "/credits",
    operationId: "listCredits",
    summary: "List credits, newest first",
    tag: "orders",
    query: z.object({ region: regionFilter, ...paging }),
    response: page(credit),
    handle: (state, input) =>
      slice(state.credits.filter((c) => !input.region || input.region.includes(c.region)).toReversed(), input),
  }),
];
