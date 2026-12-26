import { parseArgs } from "node:util";
import { generateDataset } from "../src/company-api/dataset.ts";

/**
 * Works a sales figure out from the raw records, without the server and without any of its code: for checking a
 * number that the server gave.
 *
 *   npx tsx scripts/figure.ts --region North --from 2026-10-01 --to 2026-12-31
 *
 * Counts what the server says it counts: order totals by the date the order was placed, without cancelled orders,
 * before credits.
 */
const { values } = parseArgs({
  options: { region: { type: "string", multiple: true }, from: { type: "string" }, to: { type: "string" } },
});
const { from, to, region: regions = [] } = values;
if (!from || !to) throw new Error("Usage: figure.ts --from 2026-10-01 --to 2026-12-31 [--region North]");
const orders = generateDataset().orders.filter(
  (order) =>
    order.status !== "cancelled" &&
    order.placed_on >= from &&
    order.placed_on <= to &&
    (regions.length === 0 || regions.includes(order.region)),
);
const cents = orders.reduce((sum, order) => sum + order.total_cents, 0);
const dollars = (cents / 100).toLocaleString("en-US", { style: "currency", currency: "USD" });
console.log(`${dollars} from ${orders.length} orders`);
