import { ChangeRefused, type CompanyApi } from "../mcp/company-api.ts";
import { accessFor, type Policy } from "../mcp/policy.ts";
import { TOOLS } from "../mcp/tools/index.ts";
import type { WriteTool } from "../mcp/tools/write-tool.ts";
import type { Action, DecidedVia, Ledger } from "./ledger.ts";

export interface ApprovalsOptions {
  ledger: Ledger;
  api: CompanyApi;
  policy: () => Policy;
  readOnly?: boolean;
  /** How long to wait for another instance that is already carrying the action out. */
  patienceMs?: number;
}

/** Turns a person's decision into the change itself. The approval page and the client's form both end up here. */
export class Approvals {
  readonly #options: ApprovalsOptions;

  constructor(options: ApprovalsOptions) {
    this.#options = options;
  }

  /**
   * Safe to call any number of times for the same action, on any instance: the first call carries it out, and every
   * other one returns what came of it. Null when this person has no such action.
   */
  async approve(id: string, person: string, via: DecidedVia): Promise<Action | null> {
    const { ledger } = this.#options;
    const action = await ledger.find(id, person);
    if (action?.status === "pending") {
      const objection = this.#objection(action);
      if (objection) await ledger.reject(id, person, via, objection);
      else {
        const claimed = await ledger.claim(id, person, via);
        if (claimed) await this.#carryOut(claimed);
      }
    }
    return this.#settled(id, person);
  }

  async reject(id: string, person: string, via: DecidedVia): Promise<Action | null> {
    await this.#options.ledger.reject(id, person, via);
    return this.#options.ledger.find(id, person);
  }

  /** Finishes approved actions that were left half-way. Called every few seconds by every instance. */
  async resumeLost(): Promise<number> {
    // Read-only is for the moment when nothing may change any more. What was approved before waits until it is over.
    if (this.#options.readOnly) return 0;
    const lost = await this.#options.ledger.takeLost();
    await Promise.all(lost.map((action) => this.#carryOut(action)));
    return lost.length;
  }

  #tool(action: Action): WriteTool {
    const tool = Object.hasOwn(TOOLS, action.tool) ? TOOLS[action.tool as keyof typeof TOOLS] : undefined;
    if (tool?.kind !== "write") throw new Error(`${action.tool} is not a tool that changes something`);
    return tool;
  }

  #objection(action: Action): string | null {
    const { policy, readOnly } = this.#options;
    const access = accessFor(policy(), action.person, { readOnly });
    const tool = this.#tool(action);
    if (!access?.tools.has(tool.name)) return "You no longer have permission for this. Nothing was changed.";
    return tool.objection(action.params as never, access);
  }

  async #carryOut(action: Action): Promise<void> {
    const { ledger, api } = this.#options;
    try {
      const result = await this.#tool(action).execute(action.params as never, action.person, action.id, api);
      await ledger.complete(action.id, result);
    } catch (err) {
      if (err instanceof ChangeRefused) await ledger.fail(action.id, err.message);
      // The change may or may not have happened. It stays "executing" until resumeLost asks again with the same key.
      else console.error(`action ${action.id}: no clear answer on attempt ${action.attempts}:`, err);
    }
  }

  async #settled(id: string, person: string): Promise<Action | null> {
    const until = Date.now() + (this.#options.patienceMs ?? 5_000);
    for (;;) {
      const action = await this.#options.ledger.find(id, person);
      if (action?.status !== "executing" || Date.now() >= until) return action;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
}
