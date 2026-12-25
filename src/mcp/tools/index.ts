import type { ToolName } from "../policy.ts";
import { addCustomerNote } from "./add-customer-note.ts";
import { checkAction } from "./check-action.ts";
import { findCustomers } from "./find-customers.ts";
import { getCustomer } from "./get-customer.ts";
import { getOrder } from "./get-order.ts";
import { issueOrderCredit } from "./issue-order-credit.ts";
import { listOrders } from "./list-orders.ts";
import { salesSummary } from "./sales-summary.ts";
import type { ReadTool } from "./tool.ts";
import type { WriteTool } from "./write-tool.ts";

/** Typed so that a tool name the policy knows cannot be left without an implementation. */
export const TOOLS: Record<ToolName, ReadTool | WriteTool> = {
  find_customers: findCustomers,
  get_customer: getCustomer,
  list_orders: listOrders,
  get_order: getOrder,
  sales_summary: salesSummary,
  add_customer_note: addCustomerNote,
  issue_order_credit: issueOrderCredit,
  check_action: checkAction,
};
