import type { Approvals } from "../actions/approvals.ts";
import { type Action, APPROVAL_MINUTES, asRequest, type Ledger, type Summary } from "../actions/ledger.ts";
import { ToolError } from "./errors.ts";
import type { ToolContext } from "./tools/tool.ts";
import { digestArguments, type WriteTool } from "./tools/write-tool.ts";

/** What came back from the form in the person's client. */
export type FormAnswer = "yes" | "no" | "unanswered";

export interface ConfirmationInput {
  /** Whether the client said, on this very request, that it can show a form. */
  canAsk: boolean;
  /** Both present only when the client repeats a call after having shown the form. */
  state?: string;
  answer?: FormAnswer;
}

export type ConfirmationResult = { ask: { summary: Summary; state: string }; action: Action } | { action: Action };

/**
 * The two ways to a person's yes. A client that can show a form gets the question back as the result of the call and
 * repeats the call with the answer. Any other client gets a link to the approval page. In neither case is there a
 * tool, an argument or a handle with which the model could say yes in the person's place.
 */
export async function confirmWrite(
  tool: WriteTool,
  input: unknown,
  { canAsk, state, answer }: ConfirmationInput,
  context: ToolContext & { ledger: Ledger; approvals: Approvals },
): Promise<ConfirmationResult> {
  const { access, signer, ledger, approvals } = context;
  const { person } = access;
  const purpose = `confirm ${tool.name} ${person}`;
  const digest = digestArguments(input);

  if (state !== undefined) {
    const opened = signer.open<{ action: string }>(purpose, state);
    const action = opened && (await ledger.find(opened.action, person));
    if (!action || action.arguments_digest !== digest) {
      const reason = action ? "the arguments differ from the ones that were confirmed" : "the state is not valid";
      const message = `This confirmation is not valid any more. Nothing was changed. Call ${tool.name} again to start over.`;
      throw new ToolError(message, "confirmation", reason);
    }
    let decided: Action | null = action;
    if (answer === "yes") decided = await approvals.approve(action.id, person, "client form");
    if (answer === "no") decided = await approvals.reject(action.id, person, "client form");
    return { action: decided ?? action };
  }

  const { params, summary, needsApprover = false } = await tool.prepare(input as never, context);
  const proposal = {
    person,
    tool: tool.name,
    arguments_digest: digest,
    params,
    summary,
    needs_approver: needsApprover,
  };
  // A program has nobody to ask. What it prepares goes straight to the people who may approve it.
  const action = access.isAgent
    ? await ledger.propose({ ...proposal, needs_approver: true }, true)
    : await ledger.propose(proposal);
  if (!action) {
    throw new ToolError(
      "Too many prepared changes are waiting for this person. Ask them to decide on those first.",
      "rate",
    );
  }
  if (access.isAgent) {
    await approvals.announceWaiting();
    return { action };
  }
  if (!canAsk) return { action };
  const shown = needsApprover ? asRequest(summary) : summary;
  return {
    action,
    ask: { summary: shown, state: signer.sign(purpose, { action: action.id }, APPROVAL_MINUTES * 60_000) },
  };
}
