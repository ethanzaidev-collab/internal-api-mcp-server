import { ChangeRefused, type CompanyApi } from "../mcp/company-api.ts";
import { type Access, accessFor, type Policy } from "../mcp/policy.ts";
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
  /** Tells the people who can approve that something waits for them. */
  announce?: (action: Action) => Promise<void>;
  /** The groups that the identity system last reported for somebody, when the policy places people by group. */
  groupsOf?: (person: string) => Promise<string[]>;
}

/**
 * Turns people's decisions into the change itself. The approval pages and the client's form all end up here.
 *
 * There are two kinds of change. One that the person who asked may carry out alone needs their yes. One that is
 * above their rights needs their yes to asking, and then the yes of somebody else who could carry it out alone.
 */
export class Approvals {
  readonly #options: ApprovalsOptions;

  constructor(options: ApprovalsOptions) {
    this.#options = options;
  }

  /**
   * The yes of the person who asked. Safe to call any number of times for the same action, on any instance: the
   * first call acts, and every other one returns what came of it. Null when this person has no such action.
   */
  async approve(id: string, person: string, via: DecidedVia): Promise<Action | null> {
    const { ledger } = this.#options;
    const action = await ledger.find(id, person);
    if (action?.status === "pending") {
      const access = await this.#access(person);
      const tool = this.#tool(action);
      const objection = !access?.tools.has(tool.name)
        ? "You no longer have permission for this. Nothing was changed."
        : action.needs_approver
          ? tool.requestObjection(action.params as never, access)
          : tool.objection(action.params as never, access);
      if (objection) await ledger.reject(id, person, via, objection);
      else if (action.needs_approver) {
        if (await ledger.request(id, person)) await this.announceWaiting();
      } else {
        const claimed = await ledger.claim(id, person, via);
        if (claimed) await this.#carryOut(claimed);
      }
    }
    return this.#settled(() => ledger.find(id, person));
  }

  async reject(id: string, person: string, via: DecidedVia): Promise<Action | null> {
    await this.#options.ledger.reject(id, person, via);
    return this.#options.ledger.find(id, person);
  }

  /**
   * Whether this person may decide on what somebody else sent for approval: never their own request, and only what
   * they could carry out themselves, under the rules as they are now.
   */
  async mayDecide(action: Action, approver: string): Promise<boolean> {
    const access = await this.#access(approver);
    const tool = this.#tool(action);
    return (
      action.person !== approver &&
      access !== null &&
      // A program never approves anything, its own requests or anybody else's.
      !access.isAgent &&
      access.tools.has(tool.name) &&
      tool.objection(action.params as never, access) === null
    );
  }

  /** What waits for this person's decision. */
  async waitingFor(approver: string): Promise<Action[]> {
    const waiting = await this.#options.ledger.awaiting();
    const mine = await Promise.all(waiting.map((action) => this.mayDecide(action, approver)));
    return waiting.filter((_, i) => mine[i]);
  }

  /** Null when there is no such request, or it is not for this person to see. */
  async forApprover(id: string, approver: string): Promise<Action | null> {
    const action = await this.#options.ledger.findForApproval(id);
    if (!action || action.person === approver) return null;
    return action.approver === approver || (await this.mayDecide(action, approver)) ? action : null;
  }

  /** Somebody else's decision. Like approve(), it acts once however often it is called and whoever else decides. */
  async decide(id: string, approver: string, decision: "approve" | "reject", via: DecidedVia = "approval page") {
    const { ledger } = this.#options;
    const action = await ledger.findForApproval(id);
    if (!action || !(await this.mayDecide(action, approver))) return this.forApprover(id, approver);
    if (action.status === "awaiting") {
      if (decision === "reject")
        await ledger.rejectFor(id, approver, via, `${approver} rejected it. Nothing was changed.`);
      else {
        const claimed = await ledger.claimFor(id, approver, via);
        if (claimed) await this.#carryOut(claimed);
      }
    }
    return this.#settled(() => ledger.findForApproval(id));
  }

  /** Finishes approved actions that were left half-way. Called every few seconds by every instance. */
  async resumeLost(): Promise<number> {
    // Read-only is for the moment when nothing may change any more. What was approved before waits until it is over.
    if (this.#options.readOnly) return 0;
    await this.announceWaiting();
    const lost = await this.#options.ledger.takeLost();
    await Promise.all(lost.map((action) => this.#carryOut(action)));
    return lost.length;
  }

  /** Tells the approvers about every request that they have not been told about. */
  async announceWaiting(): Promise<void> {
    const { ledger, announce } = this.#options;
    if (!announce) return;
    for (const action of await ledger.takeUnannounced()) {
      await announce(action).catch(async (err) => {
        console.error(`action ${action.id}: the approvers were not told:`, err.message);
        await ledger.unannounce(action.id);
      });
    }
  }

  async #access(person: string): Promise<Access | null> {
    const { policy, readOnly, groupsOf } = this.#options;
    const rules = policy();
    // Only somebody the policy does not list by name is placed by their groups.
    const groups = groupsOf && !Object.hasOwn(rules.people, person) ? await groupsOf(person) : [];
    return accessFor(rules, person, { readOnly, groups });
  }

  #tool(action: Action): WriteTool {
    const tool = Object.hasOwn(TOOLS, action.tool) ? TOOLS[action.tool as keyof typeof TOOLS] : undefined;
    if (tool?.kind !== "write") throw new Error(`${action.tool} is not a tool that changes something`);
    return tool;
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

  async #settled(find: () => Promise<Action | null>): Promise<Action | null> {
    const until = Date.now() + (this.#options.patienceMs ?? 5_000);
    for (;;) {
      const action = await find();
      if (action?.status !== "executing" || Date.now() >= until) return action;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
}
