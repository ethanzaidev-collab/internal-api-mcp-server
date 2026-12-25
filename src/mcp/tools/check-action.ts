import * as z from "zod";
import { ToolError } from "../errors.ts";
import { readTool } from "./tool.ts";
import { actionResult, describeAction } from "./write-tool.ts";

export const checkAction = readTool({
  name: "check_action",
  title: "Check a prepared change",
  description:
    "Whether a change that needed the person's approval was approved and carried out. Use it after issue_order_credit or add_customer_note answered with status pending or executing, once the person says that they have decided. It cannot approve anything. Do not call it over and over while waiting.",
  input: z.strictObject({
    action_id: z.string().max(60).describe("action_id from the answer of the tool that prepared the change"),
  }),
  output: actionResult,
  async run({ action_id }, { findAction, approvalUrl }) {
    const action = await findAction(action_id);
    if (!action) throw new ToolError("You have no prepared change with this action_id.");
    return describeAction(action, approvalUrl?.(action.id));
  },
});
