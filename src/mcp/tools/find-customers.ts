import * as z from "zod";
import { type Customer, REGIONS } from "../../company-api/types.ts";
import { ToolError } from "../errors.ts";
import type { Access } from "../policy.ts";
import { assertVisible, defineTool, dollars, PAGE_SIZE, pageInfo, resolveQuery, UNTRUSTED } from "./tool.ts";

const customer = z.object({
  customer_id: z.string(),
  name: z.string(),
  region: z.enum(REGIONS),
  status: z.enum(["active", "on_hold"]),
  contact_name: z.string(),
  contact_email: z.string(),
  phone: z.string(),
  payment_terms: z.string(),
  credit_limit_usd: z.number().optional().describe("Left out when you may not see it"),
});

/** Copies the listed fields and nothing else, so that a field added upstream does not show up by itself. */
const present = (c: Customer, { hidden }: Access): z.input<typeof customer> => ({
  customer_id: c.id,
  name: c.name,
  region: c.region,
  status: c.status,
  contact_name: c.contact_name,
  contact_email: c.contact_email,
  phone: c.phone,
  payment_terms: c.payment_terms,
  ...(!hidden.has("credit_limit") && { credit_limit_usd: dollars(c.credit_limit_cents) }),
});

export const findCustomers = defineTool({
  name: "find_customers",
  title: "Find customers",
  description:
    "Look up customers by company name, contact person, email or customer id. Use it first whenever a question names a customer, because the other tools need the customer_id. Without a search text it lists all customers the signed-in person can see, by name. It does not return orders: use list_orders for those.",
  input: z.strictObject({
    search: z
      .string()
      .trim()
      .min(1)
      .max(100)
      .optional()
      .describe('Part of a company name, contact name, email or id, for example "Cedar Oven" or "C-1007"'),
    region: z.enum(REGIONS).optional().describe("Only customers in this sales region"),
    status: z.enum(["active", "on_hold"]).optional().describe("on_hold customers cannot place new orders"),
    page_handle: z
      .string()
      .max(2000)
      .optional()
      .describe("next_page_handle from an earlier result, to get its next page. Send no other argument with it"),
  }),
  output: z.object({
    customers: z.array(customer),
    total: z.int().describe("Matching customers on all pages"),
    complete: z.boolean().describe("False when this is not the whole result"),
    next_page_handle: z.string().optional(),
    notice: z.string().optional(),
    about_the_text: z.string(),
  }),
  readOnly: true,
  async run(input, context) {
    const { access, api } = context;
    const { query, offset } = resolveQuery("find_customers", input, context);
    if (query.region && !access.regions.includes(query.region)) {
      throw new ToolError(`You can see customers in ${access.regions.join(", ")} only, not in ${query.region}.`);
    }
    const page = await api.listCustomers({
      q: query.search,
      status: query.status,
      region: query.region ? [query.region] : access.regions,
      limit: PAGE_SIZE,
      offset,
    });
    assertVisible(page.items, access);
    return {
      customers: page.items.map((c) => present(c, access)),
      ...pageInfo("find_customers", query, offset, page.items.length, page.total, context),
      about_the_text: UNTRUSTED,
    };
  },
});
