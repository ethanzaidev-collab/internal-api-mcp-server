import * as z from "zod";
import { REGIONS } from "../../company-api/types.ts";
import { ToolError } from "../errors.ts";
import { dollars, readTool, regionsFor, UNTRUSTED } from "./tool.ts";

const ROWS = 25;

export const salesSummary = readTool({
  name: "sales_summary",
  title: "Sales summary",
  description:
    "Sales figures for a period, added up by the company system: the total, and one row per month, region, product category or customer. Use it for every question about sales, revenue or best customers, and quote its numbers as they are. Do not calculate totals from list_orders. A person who can see some regions gets the sales of those regions only: say so when you answer.",
  input: z.strictObject({
    from: z.iso.date().describe("First order date to include, YYYY-MM-DD"),
    to: z.iso.date().describe("Last order date to include, YYYY-MM-DD"),
    group_by: z
      .enum(["month", "region", "category", "customer"])
      .default("region")
      .describe("What each row stands for"),
    region: z.enum(REGIONS).optional().describe("Only this region. Leave it out for all that the person can see"),
  }),
  output: z.object({
    from: z.string(),
    to: z.string(),
    regions: z.array(z.enum(REGIONS)).describe("The regions these figures cover"),
    sales_usd: z.number(),
    orders: z.int(),
    credits_usd: z.number().describe("Credits issued on these orders. They are not subtracted from sales_usd"),
    rows: z.array(
      z.object({
        id: z.string(),
        name: z.string(),
        orders: z.int().describe("With group_by category, an order counts in each of its categories"),
        sales_usd: z.number(),
      }),
    ),
    rows_total: z.int(),
    complete: z.boolean(),
    notice: z.string().optional(),
    definition: z.string(),
    about_the_text: z.string(),
  }),
  async run({ from, to, group_by, region }, { access, api }) {
    if (from > to) throw new ToolError("from is after to. Swap the two dates.");
    const regions = regionsFor(region, access);
    // One request per region, so that each answer can be checked to be about the region it was asked for.
    const reports = await Promise.all(
      regions.map(async (name) => {
        const grouping = group_by === "region" ? "total" : group_by;
        const report = await api.getSalesReport({ region: name, from, to, group_by: grouping });
        if (report.region !== name) throw new Error(`Asked for the sales of ${name}, got ${report.region}`);
        return report;
      }),
    );
    const rows = new Map<string, { id: string; name: string; orders: number; cents: number }>();
    for (const report of reports) {
      for (const row of report.rows) {
        const id = group_by === "region" ? report.region : row.key;
        const sofar = rows.get(id) ?? {
          id,
          name: group_by === "region" ? report.region : row.label,
          orders: 0,
          cents: 0,
        };
        rows.set(id, { ...sofar, orders: sofar.orders + row.orders, cents: sofar.cents + row.sales_cents });
      }
    }
    const sorted = [...rows.values()].sort((a, b) =>
      group_by === "month" ? (a.id < b.id ? -1 : 1) : b.cents - a.cents || (a.id < b.id ? -1 : 1),
    );
    const sum = (field: "sales_cents" | "orders" | "credits_cents") => reports.reduce((n, r) => n + r[field], 0);
    const complete = sorted.length <= ROWS;
    return {
      from,
      to,
      regions: [...regions],
      sales_usd: dollars(sum("sales_cents")),
      orders: sum("orders"),
      credits_usd: dollars(sum("credits_cents")),
      rows: sorted.slice(0, ROWS).map(({ cents, ...row }) => ({ ...row, sales_usd: dollars(cents) })),
      rows_total: sorted.length,
      complete,
      ...(!complete && {
        notice: `Only the ${ROWS} largest of ${sorted.length} rows are listed. sales_usd and orders cover all of them.`,
      }),
      definition: "Order totals by the date the order was placed, without cancelled orders, before credits.",
      about_the_text: UNTRUSTED,
    };
  },
});
