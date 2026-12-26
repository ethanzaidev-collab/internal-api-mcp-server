import { createHash } from "node:crypto";
import * as z from "zod";
import { type Action, APPROVER_HOURS, type Summary } from "../../actions/ledger.ts";
import type { CompanyApi } from "../company-api.ts";
import type { Access, ToolName } from "../policy.ts";
import type { ToolContext } from "./tool.ts";

/**
 * A tool that changes something. Calling it only prepares the change. What happens after the person's yes is in
 * `execute`, which gets nothing but the parameters that were worked out while preparing.
 */
export interface WriteTool {
  kind: "write";
  name: ToolName;
  title: string;
  description: string;
  input: z.ZodObject;
  output: z.ZodObject;
  /**
   * Checks the request against the records and works out exactly what would be done. `needsApprover` says that this
   * person may ask for it and not carry it out alone.
   */
  prepare(input: never, context: ToolContext): Promise<Prepared<Record<string, unknown>>>;
  /**
   * What stands against this person carrying it out alone. Checked again at the moment of approval, for whoever
   * approves, because minutes or hours have passed.
   */
  objection(params: never, access: Access): string | null;
  /** What stands against this person asking somebody else to approve it. */
  requestObjection(params: never, access: Access): string | null;
  execute(params: never, by: string, key: string, api: CompanyApi): Promise<Record<string, unknown>>;
}

export interface Prepared<P> {
  params: P;
  summary: Summary;
  needsApprover?: boolean;
}

export const actionResult = z.object({
  action_id: z.string(),
  status: z.enum(["pending", "awaiting", "expired", "executing", "done", "rejected", "failed"]),
  what: z.string().describe("The change in one line"),
  message: z.string().describe("What this means and what to do next"),
  approval_url: z.string().optional().describe("Where the person approves it. Only a person can do that"),
  approved_by: z.string().optional().describe("Who approved or rejected it, when that had to be somebody else"),
  result: z.record(z.string(), z.unknown()).optional(),
});

export const writeTool = <I extends z.ZodObject, P extends object>(tool: {
  name: ToolName;
  title: string;
  description: string;
  input: I;
  prepare(input: z.output<I>, context: ToolContext): Promise<Prepared<P>>;
  objection(params: P, access: Access): string | null;
  requestObjection(params: P, access: Access): string | null;
  execute(params: P, by: string, key: string, api: CompanyApi): Promise<Record<string, unknown>>;
}): WriteTool => ({ kind: "write", output: actionResult, ...tool }) as unknown as WriteTool;

/** Same arguments, same digest. The input has been parsed, so its fields are always in the order of the schema. */
export const digestArguments = (input: unknown) => createHash("sha256").update(JSON.stringify(input)).digest("hex");

/** What the model and the person's client are told about an action. */
export function describeAction(action: Action, approvalUrl?: string): z.input<typeof actionResult> {
  const { id, status, summary, result, failure, approver } = action;
  const base = { action_id: id, status, what: summary.title, ...(approver && { approved_by: approver }) };
  switch (status) {
    case "pending": {
      const then = action.needs_approver
        ? "It is above what the person may do alone: there they send it to somebody with more rights for approval."
        : "";
      return {
        ...base,
        ...(approvalUrl && { approval_url: approvalUrl }),
        message: approvalUrl
          ? `Nothing has been changed yet. Give the person this link and ask them to approve or reject it there within 10 minutes: ${approvalUrl} ${then} You cannot approve it yourself. After they have decided, call check_action with this action_id.`.replace(
              / {2,}/g,
              " ",
            )
          : "Nothing has been changed yet, and this client offers no way to confirm it. Tell the person.",
      };
    }
    case "awaiting":
      return {
        ...base,
        message: `Nothing has been changed yet. It needs the approval of somebody who may make this change alone, and they have been asked. They have ${APPROVER_HOURS} hours. Say that it waits for approval, and do not say that it was done. To see what became of it, call check_action with this action_id later.`,
      };
    case "executing":
      return {
        ...base,
        message:
          "The person approved it, and the company system has not confirmed it yet. It is retried automatically and cannot happen twice. Do not start it again. Call check_action in a moment.",
      };
    case "done":
      // The model never sees the question that the person was asked. Without this sentence, one model reported
      // the change as made "without asking".
      return {
        ...base,
        result: result ?? {},
        message: `${approver ? `${approver} approved it` : "The person confirmed it"}. Done, once. Do not repeat it.`,
      };
    case "rejected":
      return {
        ...base,
        message: failure ?? "The person said no. Nothing was changed. Do not ask for it again unasked.",
      };
    case "expired":
      return { ...base, message: "Nobody decided in time. Nothing was changed." };
    case "failed":
      return { ...base, message: `Nothing was changed. The company system refused: ${failure}` };
  }
}
