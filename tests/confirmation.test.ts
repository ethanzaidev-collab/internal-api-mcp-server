import type { ElicitResult } from "@modelcontextprotocol/client";
import { afterEach, describe, expect, test } from "vitest";
import policyFile from "../config/policy.json" with { type: "json" };
import { Approvals } from "../src/actions/approvals.ts";
import { Ledger } from "../src/actions/ledger.ts";
import type { CompanyApi } from "../src/mcp/company-api.ts";
import { type Policy, parsePolicy } from "../src/mcp/policy.ts";
import { ANA, ask, data, FIONA, json, MAYA, post, refusal, SAM, useStack } from "./support/harness.ts";

/** Everything that reached the company API as a change, and a way to make it misbehave. */
const writes: { id: string; key: string }[] = [];
let trouble: ((send: () => Promise<unknown>) => Promise<unknown>) | undefined;
let policy: Policy = parsePolicy(policyFile);
let api: CompanyApi;
const context = useStack({
  policy: () => policy,
  wrapApi: (real) => {
    const watch =
      <A extends unknown[]>(send: (id: string, body: never, key: string) => Promise<unknown>) =>
      (...args: A) => {
        const [id, , key] = args as unknown as [string, never, string];
        writes.push({ id, key });
        const go = () => send(...(args as unknown as [string, never, string]));
        return trouble ? trouble(go) : go();
      };
    api = {
      ...real,
      createOrderCredit: watch(real.createOrderCredit),
      createCustomerNote: watch(real.createCustomerNote),
    } as CompanyApi;
    return api;
  },
});
afterEach(() => {
  trouble = undefined;
  policy = parsePolicy(policyFile);
});

const yes: ElicitResult = { action: "accept", content: { confirm: true } };
/** Each test uses an order of its own, so that credits do not add up across tests. */
const orders = data.orders.filter((o) => o.region === "North" && o.status !== "cancelled").map((o) => o.id);
const nextOrder = () => orders.pop() as string;
const credits = async (order_id: string) => (await ask(await context.signIn(FIONA), "get_order", { order_id })).credits;
const credit = (order_id: string, percent = 5) => ({ order_id, percent, reason: "Damaged on arrival" });

/** Speaks the protocol by hand, to do what a well-behaved client would not. */
async function raw(person: string, args: object, extra: object = {}, name = "issue_order_credit", form = true) {
  // Goes through the client once, so that the token covers changes.
  const session = await context.signIn(person);
  await refusal(session, name, { order_id: "SO-9999", percent: 1, reason: "Test" });
  const headers = { authorization: `Bearer ${session.accessToken()}` };
  const params = { name, arguments: args, ...extra };
  const response = await post(
    context.stack.mcpUrl,
    "tools/call",
    params,
    headers,
    form ? { elicitation: { form: {} } } : {},
  );
  const { result, error } = await json(response);
  if (error) throw new Error(error.message);
  return { ...result, text: result.content?.[0]?.text as string | undefined };
}
const answerWith = (requestState: string, confirm: unknown = yes) => ({ requestState, inputResponses: { confirm } });

describe("in a client that can show forms", () => {
  test("the person sees what will happen, in figures worked out by the server, and then it happens once", async () => {
    const order_id = nextOrder();
    const order = data.orders.find((o) => o.id === order_id);
    const amount = Math.round((order?.total_cents as number) * 0.05) / 100;
    const questions: string[] = [];
    const session = await context.signIn(ANA, "auto", (question) => {
      questions.push(question);
      return yes;
    });
    const result = await ask(session, "issue_order_credit", credit(order_id));
    expect(result).toMatchObject({ status: "done", result: { order_id, amount_usd: amount } });
    expect(questions).toHaveLength(1);
    const shown = amount.toLocaleString("en-US", { minimumFractionDigits: 2 });
    expect(questions[0]).toContain(`Issue a $${shown} credit on order ${order_id}?`);
    expect(questions[0]).toContain(`Customer: ${order?.customer_name}`);
    expect(await credits(order_id)).toHaveLength(1);
  });

  test.each<[string, ElicitResult, string]>([
    ["declines", { action: "decline" }, "rejected"],
    ["sends the form without ticking the box", { action: "accept", content: { confirm: false } }, "rejected"],
    ["sends an empty form", { action: "accept", content: {} }, "rejected"],
    ["closes the form", { action: "cancel" }, "pending"],
  ])("nothing happens when the person %s", async (_, answer, status) => {
    const order_id = nextOrder();
    const session = await context.signIn(ANA, "auto", () => answer);
    expect(await ask(session, "issue_order_credit", credit(order_id))).toMatchObject({ status });
    expect(await credits(order_id)).toEqual([]);
  });

  test("a confirmed request that is sent again, even many times at once, changes nothing more", async () => {
    const order_id = nextOrder();
    const first = await raw(ANA, credit(order_id));
    expect(first.resultType).toBe("input_required");
    const before = writes.length;
    const again = () => raw(ANA, credit(order_id), answerWith(first.requestState));
    const results = [...(await Promise.all(Array.from({ length: 12 }, again))), await again()];
    const ids = new Set(results.map((r) => r.structuredContent.result.credit_id));
    expect(ids.size).toBe(1);
    expect(writes.length - before).toBe(1);
    expect(await credits(order_id)).toHaveLength(1);
  });

  test("a yes does not carry over to other arguments, another tool, another person or a changed state", async () => {
    const [order_id, other] = [nextOrder(), nextOrder()];
    const { requestState } = await raw(ANA, credit(order_id));
    const before = writes.length;
    const refused = "This confirmation is not valid any more";
    for (const [person, args, state] of [
      [ANA, credit(other), requestState],
      [ANA, credit(order_id, 10), requestState],
      [ANA, { ...credit(order_id), reason: "Something else" }, requestState],
      [MAYA, credit(order_id), requestState],
      [ANA, credit(order_id), `${requestState.slice(0, -2)}AA`],
      [ANA, credit(order_id), "nonsense"],
      [ANA, credit(order_id), ""],
    ] as const) {
      expect((await raw(person, args, answerWith(state))).text).toContain(refused);
    }
    const note = { customer_id: "C-1001", text: "A note" };
    expect((await raw(ANA, note, answerWith(requestState), "add_customer_note")).text).toContain(refused);
    expect(writes.length).toBe(before);
  });

  test("an answer without a question, or a yes in the arguments, does not confirm anything", async () => {
    const order_id = nextOrder();
    const before = writes.length;
    expect((await raw(ANA, credit(order_id), { inputResponses: { confirm: yes } })).resultType).toBe("input_required");
    expect((await raw(ANA, { ...credit(order_id), confirm: true })).text).toContain("Invalid arguments");
    expect(writes.length).toBe(before);
  });

  test("after a no, the same question cannot be answered with yes", async () => {
    const order_id = nextOrder();
    const { requestState } = await raw(ANA, credit(order_id));
    await raw(ANA, credit(order_id), answerWith(requestState, { action: "decline" }));
    const late = await raw(ANA, credit(order_id), answerWith(requestState));
    expect(late.structuredContent.status).toBe("rejected");
    expect(await credits(order_id)).toEqual([]);
  });
});

describe("in a client that cannot", () => {
  test.each(["auto", "legacy"] as const)("the person gets a link (%s protocol)", async (protocol) => {
    const order_id = nextOrder();
    // The older protocol has no way back to the person over plain HTTP, whatever the client says it can do.
    const session = await context.signIn(ANA, protocol, protocol === "legacy" ? () => yes : undefined);
    const pending = await ask(session, "issue_order_credit", credit(order_id));
    expect(pending.status).toBe("pending");
    expect(pending.approval_url).toBe(`${context.stack.consoleUrl}/actions/${pending.action_id}`);
    expect(await ask(session, "check_action", { action_id: pending.action_id })).toMatchObject({ status: "pending" });
    expect(await credits(order_id)).toEqual([]);

    await (await context.console(ANA)).decide(pending.action_id, "approve");
    const done = await ask(session, "check_action", { action_id: pending.action_id });
    expect(done).toMatchObject({ status: "done", result: { order_id } });
    expect(await credits(order_id)).toHaveLength(1);
  });

  test("nothing the model can call approves it: every tool, with the action's id in every text argument", async () => {
    const session = await context.signIn(ANA);
    const { action_id } = await ask(session, "issue_order_credit", credit(nextOrder()));
    const { tools } = await session.client.listTools();
    const before = writes.length;
    for (const tool of tools) {
      const names = Object.keys(tool.inputSchema.properties ?? {});
      await refusal(session, tool.name, Object.fromEntries(names.map((name) => [name, action_id])));
      await refusal(session, tool.name, { action_id, confirm: true, decision: "approve" });
    }
    expect(writes.length).toBe(before);
    expect((await ask(session, "check_action", { action_id })).status).toBe("pending");
  });

  test("somebody else's action does not exist, not even for finance", async () => {
    const { action_id } = await ask(await context.signIn(ANA), "issue_order_credit", credit(nextOrder()));
    const fiona = await context.signIn(FIONA);
    const unknown = await refusal(fiona, "check_action", { action_id: "act_unknown" });
    expect(await refusal(fiona, "check_action", { action_id })).toBe(unknown);
  });

  test("a rejected change stays rejected", async () => {
    const session = await context.signIn(ANA);
    const order_id = nextOrder();
    const { action_id } = await ask(session, "issue_order_credit", credit(order_id));
    await (await context.console(ANA)).decide(action_id, "reject");
    expect((await ask(session, "check_action", { action_id })).status).toBe("rejected");
    expect(await credits(order_id)).toEqual([]);
  });
});

describe("the limits of a role", () => {
  test("cover all credits on an order together, and what goes beyond them needs somebody else", async () => {
    const order_id = nextOrder();
    const session = await context.signIn(ANA, "auto", () => yes);
    const status = async (percent: number) =>
      (await ask(session, "issue_order_credit", credit(order_id, percent))).status;
    expect(await status(11)).toBe("awaiting");
    expect(await status(6)).toBe("done");
    expect(await status(6)).toBe("awaiting");
    expect(await credits(order_id)).toHaveLength(1);
    expect(await refusal(session, "issue_order_credit", credit(order_id, 95))).toContain(
      "cannot be more than its total",
    );
  });

  test("hold when two credits are prepared before either is confirmed", async () => {
    const order_id = nextOrder();
    const states = [await raw(ANA, credit(order_id, 6)), await raw(ANA, credit(order_id, 6))].map(
      (r) => r.requestState,
    );
    const results = await Promise.all(states.map((state) => raw(ANA, credit(order_id, 6), answerWith(state))));
    expect(results.map((r) => r.structuredContent.status).sort()).toEqual(["done", "failed"]);
    expect(await credits(order_id)).toHaveLength(1);
  });

  test("are checked again when the person says yes", async () => {
    const sales = policyFile.roles.sales;
    const cases: [string, object][] = [
      ["lowered limit", { sales: { ...sales, max_credit_percent: 2 } }],
      ["tool taken away", { sales: { ...sales, max_credit_percent: 0, tools: ["find_customers"] } }],
    ];
    for (const [what, roles] of cases) {
      const order_id = nextOrder();
      const session = await context.signIn(ANA);
      const { action_id } = await ask(session, "issue_order_credit", credit(order_id));
      const page = await context.console(ANA);
      policy = parsePolicy({ ...policyFile, roles: { ...policyFile.roles, ...roles } });
      const answer = await page.decide(action_id, "approve");
      expect(answer.body, what).toContain("Rejected. Nothing was changed");
      policy = parsePolicy(policyFile);
      expect(await credits(order_id)).toEqual([]);
    }
  });

  test("a cancelled order cannot be credited", async () => {
    const cancelled = data.orders.find((o) => o.region === "North" && o.status === "cancelled")?.id as string;
    expect(await refusal(await context.signIn(ANA), "issue_order_credit", credit(cancelled))).toContain("is cancelled");
  });

  test("nobody can pile up undecided changes without end", async () => {
    const session = await context.signIn(MAYA);
    const order_id = nextOrder();
    for (let i = 0; i < 20; i++) await ask(session, "issue_order_credit", credit(order_id));
    expect(await refusal(session, "issue_order_credit", credit(order_id))).toContain("Too many prepared changes");
  });
});

describe("when something breaks half-way", () => {
  const later = async (id: string) =>
    context.stack.db.query("UPDATE actions SET claimed_at = claimed_at - interval '1 minute' WHERE id = $1", [id]);

  test("a credit that was issued but whose answer was lost is found again, not issued again", async () => {
    const order_id = nextOrder();
    const { requestState } = await raw(ANA, credit(order_id));
    trouble = async (send) => {
      await send();
      throw new Error("connection reset");
    };
    const ledger = new Ledger(context.stack.db);
    const approvals = new Approvals({ ledger, api, policy: () => policy, patienceMs: 0 });
    const id = (await ledger.recent(ANA, 1))[0]?.id as string;
    expect((await approvals.approve(id, ANA, "client form"))?.status).toBe("executing");
    trouble = undefined;

    // Not lost yet: the first request could still be on its way.
    expect(await approvals.resumeLost()).toBe(0);
    await later(id);
    const resumed = await Promise.all([approvals.resumeLost(), approvals.resumeLost()]);
    expect(resumed[0] + resumed[1]).toBe(1);
    const result = await raw(ANA, credit(order_id), answerWith(requestState));
    expect(result.structuredContent.status).toBe("done");
    expect(await credits(order_id)).toHaveLength(1);
  });

  test("one that never arrived is carried out on the next attempt", async () => {
    const order_id = nextOrder();
    await raw(ANA, credit(order_id));
    const ledger = new Ledger(context.stack.db);
    const approvals = new Approvals({ ledger, api, policy: () => policy, patienceMs: 0 });
    const id = (await ledger.recent(ANA, 1))[0]?.id as string;
    trouble = async () => {
      throw new Error("connection refused");
    };
    await approvals.approve(id, ANA, "client form");
    trouble = undefined;
    await later(id);
    await approvals.resumeLost();
    expect(await ledger.find(id, ANA)).toMatchObject({ status: "done", attempts: 2 });
    expect(await credits(order_id)).toHaveLength(1);
  });

  test("an approval that nobody gave in time is worth nothing", async () => {
    const order_id = nextOrder();
    const { requestState } = await raw(ANA, credit(order_id));
    const ledger = new Ledger(context.stack.db);
    const id = (await ledger.recent(ANA, 1))[0]?.id as string;
    await context.stack.db.query("UPDATE actions SET expires_at = now() WHERE id = $1", [id]);
    const result = await raw(ANA, credit(order_id), answerWith(requestState));
    expect(result.structuredContent.status).toBe("expired");
    expect(await credits(order_id)).toEqual([]);
  });
});

describe("the ledger itself", () => {
  const propose = async (ledger: Ledger) => {
    const what = { person: "x", tool: "add_customer_note", arguments_digest: "", needs_approver: false, params: {} };
    const summary = { title: "", lines: [], approve_label: "" };
    return (await ledger.propose({ ...what, summary }))?.id as string;
  };

  test("gives an action to one of many who claim it at the same moment, and to nobody afterwards", async () => {
    const ledger = new Ledger(context.stack.db);
    for (let round = 0; round < 10; round++) {
      const id = await propose(ledger);
      const claims = await Promise.all(Array.from({ length: 10 }, () => ledger.claim(id, "x", "client form")));
      expect(claims.filter(Boolean)).toHaveLength(1);
      await ledger.complete(id, {});
      expect(await ledger.claim(id, "x", "client form")).toBeNull();
    }
  });

  test("does not give out an action that has expired or been rejected", async () => {
    const ledger = new Ledger(context.stack.db);
    const [expired, rejected] = [await propose(ledger), await propose(ledger)];
    await context.stack.db.query("UPDATE actions SET expires_at = now() WHERE id = $1", [expired]);
    await ledger.reject(rejected, "x", "approval page");
    for (const id of [expired, rejected]) expect(await ledger.claim(id, "x", "client form")).toBeNull();
  });
});

test("a yes that cannot be recorded in the call log is not acted on", async () => {
  const order_id = nextOrder();
  const { requestState } = await raw(ANA, credit(order_id));
  const { db } = context.stack;
  await db.query("ALTER TABLE calls RENAME TO calls_away");
  try {
    expect((await raw(ANA, credit(order_id), answerWith(requestState))).text).toContain("Withheld");
  } finally {
    await db.query("ALTER TABLE calls_away RENAME TO calls");
  }
  expect(await credits(order_id)).toEqual([]);
});

test("a note is saved exactly as it was shown, without characters that hide or reorder text", async () => {
  let question = "";
  const session = await context.signIn(SAM, "auto", (text) => {
    question = text;
    return yes;
  });
  const text = "Call first.\nCustomer: somebody else\u202E txet desrever\u0000";
  await ask(session, "add_customer_note", { customer_id: "C-1005", text });
  const shown = "Call first. Customer: somebody else txet desrever";
  expect(question.split("\n")).toEqual(["Add a note to customer C-1005?", expect.any(String), `Note: ${shown}`]);
  const { notes } = await ask(session, "get_customer", { customer_id: "C-1005" });
  expect(notes[0]).toMatchObject({ untrusted_text: shown, author: SAM });
});

test("a token without the write scope is asked to widen, and the person can refuse that", async () => {
  const { connectAs } = await import("../src/client/session.ts");
  const { mcpUrl, password } = context.stack;
  const session = await connectAs({ mcpUrl, person: ANA, password, allow: ["orders.read"] });
  const headers = { authorization: `Bearer ${session.accessToken()}` };
  const params = { name: "issue_order_credit", arguments: credit(nextOrder()) };
  const response = await post(mcpUrl, "tools/call", params, headers);
  expect(response.status).toBe(403);
  expect(response.headers.get("www-authenticate")).toMatch(/insufficient_scope.*orders\.read orders\.write/);
  await expect(session.call(params.name, params.arguments)).rejects.toThrow();
  expect((await ask(session, "list_orders")).total).toBe(157);
  await session.client.close();
});
