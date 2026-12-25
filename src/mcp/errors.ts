import type { Gate } from "../store/call-log.ts";

/**
 * A refusal that the model can act on. Its message is sent to the client as it is; other errors are not.
 * `reason` is for the call log and may say what the caller must not learn.
 */
export class ToolError extends Error {
  readonly gate: Gate;
  readonly reason: string;

  constructor(message: string, gate: Gate = "input", reason = message) {
    super(message);
    this.gate = gate;
    this.reason = reason;
  }
}
