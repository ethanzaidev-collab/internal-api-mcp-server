import type { Action } from "./ledger.ts";

/**
 * Tells a chat channel or any other system that a change waits for approval: one POST with JSON. `text` is a whole
 * sentence, for receivers that show nothing else.
 */
export const webhookAnnouncer = (url: string, approvalUrl: (id: string) => string) => async (action: Action) => {
  const link = approvalUrl(action.id);
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      text: `${action.person} asks for approval: ${action.summary.title}. Decide at ${link}`,
      action_id: action.id,
      requested_by: action.person,
      what: action.summary.title,
      details: Object.fromEntries(action.summary.lines),
      approval_url: link,
      expires_at: action.expires_at.toISOString(),
    }),
    redirect: "error",
    signal: AbortSignal.timeout(5_000),
  });
  if (!response.ok) throw new Error(`The webhook answered ${response.status}`);
};
