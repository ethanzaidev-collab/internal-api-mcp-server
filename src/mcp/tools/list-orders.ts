import * as z from "zod";
import { ORDER_STATUSES, type Order, REGIONS } from "../../company-api/types.ts";
import { ToolError } from "../errors.ts";
import {
  assertVisible,
  defineTool,
  dollars,
  noSuchCustomer,
  PAGE_SIZE,
  pageInfo,
  resolveQuery,
  UNTRUSTED,
} from "./tool.ts";

const order = z.object({
  order_id: z.string(),
  customer_id: z.string(),
  customer_name: z.string(),
  region: z.enum(REGIONS),
  placed_on: z.string().describe("YYYY-MM-DD"),
  status: z.enum(ORDER_STATUSES),
  different_products: z.int(),
  total_usd: z.number(),
});

const present = (o: Order): z.input<typeof order> => ({
  order_id: o.id,
  customer_id: o.customer_id,
  customer_name: o.customer_name,
  region: o.region,
  placed_on: o.placed_on,
  status: o.status,
  different_products: o.lines.length,
  total_usd: dollars(o.total_cents),
});

export const listOrders = defineTool({
  name: "list_orders",
  title: "List orders",
  description:
    "List orders, newest first, for one customer or for everything the signed-in person can see. Filter by status or by the date the order was placed. Use it for questions such as what a customer ordered last month or which orders are still open. To filter by customer you need the customer_id: get it from find_customers, do not guess it. Do not add up pages of orders to answer a question about sales totals.",
  input: z.strictObject({
    customer_id: z
      .string()
      .regex(/^C-\d{4}$/, "Expected a customer id such as C-1007. Use find_customers to look it up")
      .optional()
      .describe("Customer id from find_customers, for example C-1007"),
    status: z.enum(ORDER_STATUSES).optional(),
    placed_from: z.iso.date().optional().describe("First order date to include, YYYY-MM-DD"),
    placed_to: z.iso.date().optional().describe("Last order date to include, YYYY-MM-DD"),
    page_handle: z
      .string()
      .max(2000)
      .optional()
      .describe("next_page_handle from an earlier result, to get its next page. Send no other argument with it"),
  }),
  output: z.object({
    orders: z.array(order),
    total: z.int().describe("Matching orders on all pages"),
    complete: z.boolean().describe("False when this is not the whole result"),
    next_page_handle: z.string().optional(),
    notice: z.string().optional(),
    about_the_text: z.string(),
  }),
  readOnly: true,
  async run(input, context) {
    const { access, api } = context;
    const { query, offset } = resolveQuery("list_orders", input, context);
    if (query.placed_from && query.placed_to && query.placed_from > query.placed_to) {
      throw new ToolError("placed_from is after placed_to. Swap the two dates.");
    }
    if (query.customer_id) {
      const customer = await api.getCustomer(query.customer_id);
      if (!customer || !access.regions.includes(customer.region)) throw noSuchCustomer(query.customer_id, access);
    }
    const page = await api.listOrders({ ...query, region: access.regions, limit: PAGE_SIZE, offset });
    assertVisible(page.items, access);
    return {
      orders: page.items.map(present),
      ...pageInfo("list_orders", query, offset, page.items.length, page.total, context),
      about_the_text: UNTRUSTED,
    };
  },
});
