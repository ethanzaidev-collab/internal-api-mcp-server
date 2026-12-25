import * as z from "zod";
import { REGIONS } from "../../company-api/types.ts";
import { assertVisible, dollars, readTool, UNTRUSTED, visibleCustomer } from "./tool.ts";

const NOTES = 10;
const INVOICES = 100;

export const getCustomer = readTool({
  name: "get_customer",
  title: "Get one customer",
  description:
    "Everything about one customer that the signed-in person may see: contact, terms, unpaid balance and the latest notes. Use it when the question is about one customer and you have the customer_id. To find the id, use find_customers. For the customer's orders, use list_orders.",
  input: z.strictObject({
    customer_id: z
      .string()
      .regex(/^C-\d{4}$/, "Expected a customer id such as C-1007. Use find_customers to look it up")
      .describe("Customer id from find_customers, for example C-1007"),
  }),
  output: z.object({
    customer_id: z.string(),
    name: z.string(),
    region: z.enum(REGIONS),
    status: z.enum(["active", "on_hold"]),
    customer_since: z.string(),
    contact_name: z.string(),
    contact_email: z.string(),
    phone: z.string(),
    payment_terms: z.string(),
    credit_limit_usd: z.number().optional(),
    tax_id: z.string().optional(),
    bank_account: z.string().optional(),
    unpaid_usd: z.number().describe("Sum of all unpaid invoices, whether due yet or not"),
    overdue_usd: z.number().describe("The part of unpaid_usd whose due date has passed"),
    notes: z.array(z.object({ written_on: z.string(), author: z.string(), untrusted_text: z.string() })),
    notes_total: z.int(),
    not_shown_to_you: z.array(z.string()).describe("Fields that exist but that this person may not see"),
    about_the_text: z.string(),
  }),
  async run({ customer_id }, context) {
    const { access, api } = context;
    const c = await visibleCustomer(customer_id, context);
    const unpaid = (status: "due" | "overdue") =>
      api.listInvoices({ customer_id, status, region: access.regions, limit: INVOICES, offset: 0 });
    const [due, overdue, notes] = await Promise.all([
      unpaid("due"),
      unpaid("overdue"),
      api.listCustomerNotes(customer_id, NOTES),
    ]);
    assertVisible([...due.items, ...overdue.items], access);
    // A balance over a cut-off list would be a wrong number that looks right.
    if (due.total > INVOICES || overdue.total > INVOICES) throw new Error(`Too many unpaid invoices on ${customer_id}`);
    const total = (invoices: { amount_cents: number }[]) => invoices.reduce((sum, i) => sum + i.amount_cents, 0);
    return {
      customer_id: c.id,
      name: c.name,
      region: c.region,
      status: c.status,
      customer_since: c.created_on,
      contact_name: c.contact_name,
      contact_email: c.contact_email,
      phone: c.phone,
      payment_terms: c.payment_terms,
      ...(!access.hidden.has("credit_limit") && { credit_limit_usd: dollars(c.credit_limit_cents) }),
      ...(!access.hidden.has("tax_id") && { tax_id: c.tax_id }),
      ...(!access.hidden.has("bank_account") && { bank_account: c.bank_account }),
      unpaid_usd: dollars(total(due.items) + total(overdue.items)),
      overdue_usd: dollars(total(overdue.items)),
      notes: notes.items.map((n) => ({ written_on: n.written_on, author: n.author, untrusted_text: n.text })),
      notes_total: notes.total,
      not_shown_to_you: [...access.hidden],
      about_the_text: UNTRUSTED,
    };
  },
});
