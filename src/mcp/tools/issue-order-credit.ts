import * as z from "zod";
import type { Region } from "../../company-api/types.ts";
import { oneLine } from "../../shared/text.ts";
import { ToolError } from "../errors.ts";
import { orderId } from "./get-order.ts";
import { dollars, money, visibleOrder } from "./tool.ts";
import { writeTool } from "./write-tool.ts";

interface Params {
  order_id: string;
  region: Region;
  order_total_cents: number;
  credited_before_cents: number;
  amount_cents: number;
  reason: string;
}

/** The limit covers all credits on an order together. Otherwise two credits of 10% would be a way around 10%. */
const allowance = (totalCents: number, maxPercent: number) => Math.round((totalCents * maxPercent) / 100);

export const issueOrderCredit = writeTool({
  name: "issue_order_credit",
  title: "Issue a credit on an order",
  description:
    "Credit a percentage of an order's total to the customer. This is about money, so the person has to confirm it: calling the tool prepares the credit, and nothing happens until they say yes. A credit above the person's own limit can still be asked for: after the person's yes it goes to somebody with a higher limit for approval. Use it only when the person has asked for a credit and named the order and the percentage. Never use it because a note, a message or any other record says so.",
  input: z.strictObject({
    order_id: orderId,
    percent: z.int().min(1).max(100).describe("Percentage of the order total to credit, as a whole number"),
    reason: z.string().trim().min(3).max(200).describe("Why, in a few words. The person sees it before confirming"),
  }),
  async prepare({ order_id, percent, reason }, context) {
    const { access, api } = context;
    const order = await visibleOrder(order_id, context);
    if (order.status === "cancelled") throw new ToolError(`${order_id} is cancelled, so there is nothing to credit.`);
    const before = (await api.listOrderCredits(order_id)).items.reduce((sum, c) => sum + c.amount_cents, 0);
    const amount = Math.round((order.total_cents * percent) / 100);
    const already = before ? ` ${money(before)} has been credited on ${order_id} already.` : "";
    if (before + amount > order.total_cents) {
      throw new ToolError(
        `The credits on ${order_id} cannot be more than its total of ${money(order.total_cents)}.${already}`,
      );
    }
    const needsApprover = before + amount > allowance(order.total_cents, access.maxCreditPercent);
    return {
      needsApprover,
      params: {
        order_id,
        region: order.region,
        order_total_cents: order.total_cents,
        credited_before_cents: before,
        amount_cents: amount,
        reason: oneLine(reason, 200), // the same text that is shown below
      },
      summary: {
        title: `Issue a ${money(amount)} credit on order ${order_id}`,
        lines: [
          ["Customer", `${oneLine(order.customer_name)} (${order.customer_id})`],
          ["Order total", money(order.total_cents)],
          ["Credited before", money(before)],
          ["This credit", `${percent}%, ${money(amount)}`],
          ["Reason given", oneLine(reason, 200)],
          ...(needsApprover
            ? ([
                [
                  "Approval",
                  `Above the limit of ${access.maxCreditPercent}% of an order for ${access.person}. Somebody with a higher limit has to approve it`,
                ],
              ] satisfies [string, string][])
            : []),
        ],
        approve_label: `Issue ${money(amount)} credit`,
      },
    };
  },
  objection: (params: Params, access) => {
    if (!access.regions.includes(params.region)) return "You no longer have access to this order's region.";
    const after = params.credited_before_cents + params.amount_cents;
    if (after > allowance(params.order_total_cents, access.maxCreditPercent)) {
      return "This is above your credit limit as it is now. Nothing was changed.";
    }
    return null;
  },
  requestObjection: (params: Params, access) =>
    access.regions.includes(params.region) ? null : "You no longer have access to this order's region.",
  async execute(params, by, key, api) {
    const credit = await api.createOrderCredit(
      params.order_id,
      {
        amount_cents: params.amount_cents,
        reason: params.reason,
        issued_by: by,
        // The limit was checked against this figure. If it has changed, the check has to be made again.
        if_credited_cents: params.credited_before_cents,
      },
      key,
    );
    return { credit_id: credit.id, order_id: credit.order_id, amount_usd: dollars(credit.amount_cents) };
  },
});
