import * as z from "zod";
import { type Dataset, ORDER_STATUSES, REGIONS } from "./types.ts";

/**
 * The company's existing API, as its own developers would have written it. It knows nothing about MCP or about the
 * people behind a request: it trusts one service credential and returns every field. The routes are data, so that
 * the OpenAPI document cannot drift from what is served.
 */
export interface Route {
  method: "get";
  path: string;
  operationId: string;
  summary: string;
  tag: string;
  params?: z.ZodObject;
  query?: z.ZodObject;
  response: z.ZodType;
  /** Returns undefined when the object does not exist. */
  handle(data: Dataset, input: Record<string, unknown>): unknown;
}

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

const page = (item: z.ZodType) => z.object({ items: z.array(item), total: z.int().describe("Items on all pages") });

const route = <P extends z.ZodObject, Q extends z.ZodObject>(
  definition: Omit<Route, "method" | "handle" | "params" | "query"> & {
    params?: P;
    query?: Q;
    handle(data: Dataset, input: z.output<P> & z.output<Q>): unknown;
  },
): Route => ({ method: "get", ...definition }) as Route;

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
];
