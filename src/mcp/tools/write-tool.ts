import { createHash } from "node:crypto";
import * as z from "zod";
import type { Action, Summary } from "../../actions/ledger.ts";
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
  /** Checks the request against the records and works out exactly what would be done. */
  prepare(input: never, context: ToolContext): Promise<{ params: Record<string, unknown>; summary: Summary }>;
  /** Checked again at the moment of approval, because minutes have passed. Returns what is wrong, or null. */
  objection(params: never, access: Access): string | null;
  execute(params: never, by: string, key: string, api: CompanyApi): Promise<Record<string, unknown>>;
}

export const actionResult = z.object({
  action_id: z.string(),
  status: z.enum(["pending", "expired", "executing", "done", "rejected", "failed"]),
  what: z.string().describe("The change in one line"),
  message: z.string().describe("What this means and what to do next"),
  approval_url: z.string().optional().describe("Where the person approves it. Only a person can do that"),
  result: z.record(z.string(), z.unknown()).optional(),
});

export const writeTool = <I extends z.ZodObject, P extends object>(tool: {
  name: ToolName;
  title: string;
  description: string;
  input: I;
  prepare(input: z.output<I>, context: ToolContext): Promise<{ params: P; summary: Summary }>;
  objection(params: P, access: Access): string | null;
  execute(params: P, by: string, key: string, api: CompanyApi): Promise<Record<string, unknown>>;
}): WriteTool => ({ kind: "write", output: actionResult, ...tool }) as unknown as WriteTool;

/** Same arguments, same digest. The input has been parsed, so its fields are always in the order of the schema. */
export const digestArguments = (input: unknown) => createHash("sha256").update(JSON.stringify(input)).digest("hex");

/** What the model and the person's client are told about an action. */
export function describeAction(action: Action, approvalUrl?: string): z.input<typeof actionResult> {
  const { id, status, summary, result, failure } = action;
  const base = { action_id: id, status, what: summary.title };
  switch (status) {
    case "pending":
      return {
        ...base,
        ...(approvalUrl && { approval_url: approvalUrl }),
        message: approvalUrl
          ? `Nothing has been changed yet. Give the person this link and ask them to approve or reject it there within 10 minutes: ${approvalUrl} You cannot approve it yourself. After they have decided, call check_action with this action_id.`
          : "Nothing has been changed yet, and this client offers no way to confirm it. Tell the person.",
      };
    case "executing":
      return {
        ...base,
        message:
          "The person approved it, and the company system has not confirmed it yet. It is retried automatically and cannot happen twice. Do not start it again. Call check_action in a moment.",
      };
    case "done":
      return { ...base, result: result ?? {}, message: "Done, once. Do not repeat it." };
    case "rejected":
      return {
        ...base,
        message: failure ?? "The person said no. Nothing was changed. Do not ask for it again unasked.",
      };
    case "expired":
      return { ...base, message: "Nobody decided within 10 minutes. Nothing was changed." };
    case "failed":
      return { ...base, message: `Nothing was changed. The company system refused: ${failure}` };
  }
}
