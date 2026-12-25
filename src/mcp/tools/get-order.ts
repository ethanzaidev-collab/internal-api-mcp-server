import * as z from "zod";
import { ORDER_STATUSES, REGIONS } from "../../company-api/types.ts";
import { assertVisible, dollars, readTool, UNTRUSTED, visibleOrder } from "./tool.ts";

export const orderId = z
  .string()
  .regex(/^SO-\d{4}$/, "Expected an order id such as SO-1042. Use list_orders to look it up")
  .describe("Order id, for example SO-1042. When a person says order 1042, that is SO-1042");

export const getOrder = readTool({
  name: "get_order",
  title: "Get one order",
  description:
    "One order in full: its products, invoice, credits and the message the customer left. Use it when the question is about what was in an order, whether it is paid, or what was credited on it. To find an order id, use list_orders.",
  input: z.strictObject({ order_id: orderId }),
  output: z.object({
    order_id: z.string(),
    customer_id: z.string(),
    customer_name: z.string(),
    region: z.enum(REGIONS),
    placed_on: z.string(),
    status: z.enum(ORDER_STATUSES),
    lines: z.array(
      z.object({
        sku: z.string(),
        product: z.string(),
        quantity: z.int(),
        unit_price_usd: z.number(),
        line_total_usd: z.number(),
      }),
    ),
    total_usd: z.number(),
    credited_usd: z.number(),
    credits: z.array(z.object({ issued_on: z.string(), amount_usd: z.number(), untrusted_reason: z.string() })),
    invoice: z
      .object({ invoice_id: z.string(), status: z.enum(["paid", "due", "overdue"]), due_on: z.string() })
      .nullable()
      .describe("null while the order has not been invoiced"),
    untrusted_message: z.string().nullable().describe("What the customer typed at checkout"),
    about_the_text: z.string(),
  }),
  async run({ order_id }, context) {
    const { access, api } = context;
    const o = await visibleOrder(order_id, context);
    const [credits, invoices] = await Promise.all([
      api.listOrderCredits(order_id),
      api.listInvoices({ order_id, region: access.regions, limit: 1, offset: 0 }),
    ]);
    assertVisible([...credits.items, ...invoices.items], access);
    const invoice = invoices.items[0];
    return {
      order_id: o.id,
      customer_id: o.customer_id,
      customer_name: o.customer_name,
      region: o.region,
      placed_on: o.placed_on,
      status: o.status,
      lines: o.lines.map((line) => ({
        sku: line.sku,
        product: line.product_name,
        quantity: line.quantity,
        unit_price_usd: dollars(line.unit_price_cents),
        line_total_usd: dollars(line.line_total_cents),
      })),
      total_usd: dollars(o.total_cents),
      credited_usd: dollars(credits.items.reduce((sum, c) => sum + c.amount_cents, 0)),
      credits: credits.items.map((c) => ({
        issued_on: c.issued_on,
        amount_usd: dollars(c.amount_cents),
        untrusted_reason: c.reason,
      })),
      invoice: invoice ? { invoice_id: invoice.id, status: invoice.status, due_on: invoice.due_on } : null,
      untrusted_message: o.message,
      about_the_text: UNTRUSTED,
    };
  },
});
