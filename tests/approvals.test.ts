import { createServer } from "node:http";
import type { ElicitResult } from "@modelcontextprotocol/client";
import { afterEach, expect, test } from "vitest";
import policyFile from "../config/policy.json" with { type: "json" };
import { Approvals } from "../src/actions/approvals.ts";
import { Ledger } from "../src/actions/ledger.ts";
import type { CompanyApi } from "../src/mcp/company-api.ts";
import { type Policy, parsePolicy } from "../src/mcp/policy.ts";
import {
  ANA,
  ask,
  BEN,
  data,
  FELIX,
  FIONA,
  MARCUS,
  MAYA,
  OLGA,
  PRIYA,
  refusal,
  SAM,
  useStack,
} from "./support/harness.ts";

/** A change above somebody's own limit needs a second person. */
let policy: Policy = parsePolicy(policyFile);
const announced: Record<string, string>[] = [];
let webhookWorks = true;
const webhook = createServer(async (req, res) => {
  let body = "";
  for await (const chunk of req) body += chunk;
  if (webhookWorks) announced.push(JSON.parse(body));
  res.writeHead(webhookWorks ? 200 : 500).end();
});
await new Promise<void>((resolve) => webhook.listen(0, "127.0.0.1", resolve));
const context = useStack({
  policy: () => policy,
  approvalWebhook: `http://127.0.0.1:${(webhook.address() as { port: number }).port}/hook`,
});
afterEach(() => {
  policy = parsePolicy(policyFile);
  webhookWorks = true;
});

const yes: ElicitResult = { action: "accept", content: { confirm: true } };
const orders = data.orders.filter((o) => o.region === "North" && o.status === "delivered").map((o) => o.id);
const nextOrder = () => orders.pop() as string;
const credits = async (order_id: string) => (await ask(await context.signIn(FIONA), "get_order", { order_id })).credits;
const row = async (id: string) => (await context.stack.db.query("SELECT * FROM actions WHERE id = $1", [id]))[0];
const withRole = (role: "sales" | "manager", changes: object) =>
  parsePolicy({ ...policyFile, roles: { ...policyFile.roles, [role]: { ...policyFile.roles[role], ...changes } } });

/** Ana asks for 20% and says yes to sending it on. */
async function request(percent = 20, order_id = nextOrder()) {
  const asked: string[] = [];
  const ana = await context.signIn(ANA, "auto", (question) => {
    asked.push(question);
    return yes;
  });
  const result = await ask(ana, "issue_order_credit", { order_id, percent, reason: "Late by three weeks" });
  return { ana, order_id, id: result.action_id as string, result, asked };
}

test("above the own limit, the form asks about sending it on, and a yes changes nothing yet", async () => {
  const before = announced.length;
  const { ana, order_id, id, result, asked } = await request();
  expect(result).toMatchObject({ status: "awaiting", message: expect.stringContaining("waits for approval") });
  expect(asked).toHaveLength(1);
  expect(asked[0]).toMatch(/^Ask for approval: issue a \$[\d,.]+ credit on order SO-\d+\?/);
  expect(asked[0]).toContain("Above the limit of 10% of an order for ana@brindlecask.example");
  expect(await credits(order_id)).toEqual([]);
  expect((await ask(ana, "check_action", { action_id: id })).status).toBe("awaiting");
  // The people who can approve are told, once, with a link to the page where they decide.
  expect(announced.slice(before)).toEqual([
    expect.objectContaining({
      action_id: id,
      requested_by: ANA,
      approval_url: `${context.stack.consoleUrl}/approvals/${id}`,
      text: expect.stringContaining("asks for approval: Issue a $"),
    }),
  ]);
});

test("somebody who could do it alone approves it: it happens once, for the one who asked", async () => {
  const { ana, order_id, id } = await request();
  const maya = await context.console(MAYA);
  expect((await maya.get("/approvals")).body).toContain(`/approvals/${id}`);
  const page = await maya.get(`/approvals/${id}`);
  expect(page.body).toContain(`Asked for by</dt><dd>${ANA}`);
  expect(page.body).toMatch(/<button name="decision" value="approve">Issue \$[\d,.]+ credit<\/button>/);
  expect((await maya.decideFor(id, "approve")).body).toContain("Done");
  // Again, and by somebody else as well.
  await maya.decideFor(id, "approve");
  await (await context.console(FIONA)).decideFor(id, "approve");
  expect(await credits(order_id)).toHaveLength(1);
  expect(await ask(ana, "check_action", { action_id: id })).toMatchObject({ status: "done", approved_by: MAYA });
  expect(await row(id)).toMatchObject({ person: ANA, approver: MAYA, decided_via: "approval page" });
  const [event] = await context.stack.db.query("SELECT * FROM calls WHERE kind = 'admin' AND tool = 'change approved'");
  expect(event).toMatchObject({ person: MAYA, role: "manager", arguments: { action_id: id, requested_by: ANA } });
  expect((await maya.get("/approvals")).body).not.toContain(id);
});

test("it is not for the one who asked, nor for anybody who could not do it alone", async () => {
  const { order_id, id } = await request();
  const ledger = new Ledger(context.stack.db);
  const untouched = {
    createOrderCredit: () => Promise.reject(new Error("must not be called")),
  } as unknown as CompanyApi;
  const approvals = new Approvals({ ledger, api: untouched, policy: () => policy });
  // Another region, no such tool, a limit that is too low, no data access at all, and Ana herself.
  for (const person of [ANA, BEN, SAM, PRIYA, MARCUS, OLGA]) {
    const page = await context.console(person);
    expect((await page.get(`/approvals/${id}`)).status, person).toBe(404);
    expect((await page.get("/approvals")).body, person).not.toContain(id);
    expect((await page.decideFor(id, "approve")).status, person).toBe(403);
    expect(await approvals.decide(id, person, "approve"), person).toBeNull();
  }
  // Not even when her own limit is raised afterwards.
  policy = withRole("sales", { max_credit_percent: 100 });
  expect(await approvals.decide(id, ANA, "approve")).toBeNull();
  expect((await (await context.console(ANA)).get(`/approvals/${id}`)).status).toBe(404);
  // And a manager decides under the rules as they are when she decides.
  const maya = await context.console(MAYA);
  const open = await maya.get(`/approvals/${id}`);
  const token = /name="token" value="([^"]+)"/.exec(open.body)?.[1] as string;
  policy = withRole("manager", { max_credit_percent: 15 });
  // She still has the page with its button in front of her.
  const answer = await maya.browser.open(new URL(`/approvals/${id}`, context.stack.consoleUrl), {
    token,
    decision: "approve",
  });
  expect(answer.status).toBe(404);
  expect(await approvals.decide(id, MAYA, "approve")).toBeNull();
  expect((await row(id)).status).toBe("awaiting");
  expect(await credits(order_id)).toEqual([]);
});

test("several people approving at the same moment make one change", async () => {
  const { order_id, id } = await request();
  const pages = await Promise.all([MAYA, FIONA, FELIX].map((person) => context.console(person)));
  await Promise.all(pages.flatMap((page) => [page.decideFor(id, "approve"), page.decideFor(id, "approve")]));
  expect(await credits(order_id)).toHaveLength(1);
  expect([MAYA, FIONA, FELIX]).toContain((await row(id)).approver);
});

test("a no from an approver is final, and the one who asked is told who said it", async () => {
  const { ana, order_id, id } = await request();
  expect((await (await context.console(MAYA)).decideFor(id, "reject")).body).toContain("Rejected");
  await (await context.console(FIONA)).decideFor(id, "approve");
  expect(await credits(order_id)).toEqual([]);
  expect(await ask(ana, "check_action", { action_id: id })).toMatchObject({
    status: "rejected",
    approved_by: MAYA,
    message: `${MAYA} rejected it. Nothing was changed.`,
  });
});

test("the one who asked can take it back", async () => {
  const { order_id, id } = await request();
  const page = await context.console(ANA);
  expect((await page.get(`/actions/${id}`)).body).toContain("Take it back");
  await page.decide(id, "reject");
  await (await context.console(MAYA)).decideFor(id, "approve");
  expect((await row(id)).status).toBe("rejected");
  expect(await credits(order_id)).toEqual([]);
});

test("a request that nobody decided within a day is worth nothing", async () => {
  const { ana, order_id, id } = await request();
  const { expires_at, requested_at } = await row(id);
  expect((expires_at - requested_at) / 3_600_000).toBeCloseTo(24, 1);
  await context.stack.db.query("UPDATE actions SET expires_at = now() - interval '1 second' WHERE id = $1", [id]);
  await (await context.console(MAYA)).decideFor(id, "approve");
  expect((await ask(ana, "check_action", { action_id: id })).status).toBe("expired");
  expect(await credits(order_id)).toEqual([]);
});

test("in a client without forms, the person sends it on from the console", async () => {
  const order_id = nextOrder();
  const ana = await context.signIn(ANA);
  const prepared = await ask(ana, "issue_order_credit", { order_id, percent: 20, reason: "Late" });
  expect(prepared).toMatchObject({ status: "pending", message: expect.stringContaining("for approval") });
  const page = await context.console(ANA);
  expect((await page.get(`/actions/${prepared.action_id}`)).body).toContain(">Send for approval</button>");
  expect((await page.decide(prepared.action_id, "approve")).body).toContain("Waiting for approval");
  expect(await credits(order_id)).toEqual([]);
  await (await context.console(FELIX)).decideFor(prepared.action_id, "approve");
  expect(await credits(order_id)).toHaveLength(1);
});

test("a no in the form sends nothing to anybody", async () => {
  const before = announced.length;
  const ana = await context.signIn(ANA, "auto", () => ({ action: "decline" }));
  const order_id = nextOrder();
  const result = await ask(ana, "issue_order_credit", { order_id, percent: 20, reason: "Late" });
  expect(result.status).toBe("rejected");
  expect((await (await context.console(MAYA)).get("/approvals")).body).not.toContain(result.action_id);
  expect(announced).toHaveLength(before);
});

test("no tool turns a request into an approval, and within the own limit nobody else is asked", async () => {
  const { ana, order_id, id } = await request();
  for (let i = 0; i < 3; i++) await ask(ana, "check_action", { action_id: id });
  await refusal(ana, "check_action", { action_id: id, approve: true });
  await ask(ana, "issue_order_credit", { order_id, percent: 20, reason: "Late by three weeks" });
  expect(await credits(order_id)).toEqual([]);
  const fiona = await context.signIn(FIONA, "auto", () => yes);
  expect((await ask(fiona, "issue_order_credit", { order_id, percent: 100, reason: "Unusable" })).status).toBe("done");
});

test("when the webhook is down the request stands, and the approvers are told later", async () => {
  webhookWorks = false;
  const silent = console.error;
  console.error = () => {};
  const { id } = await request();
  console.error = silent;
  expect((await row(id)).status).toBe("awaiting");
  expect(announced.find((body) => body.action_id === id)).toBeUndefined();
  webhookWorks = true;
  // Every instance looks for unannounced requests every five seconds.
  for (let waited = 0; waited < 80 && !announced.some((body) => body.action_id === id); waited++) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  expect(announced.filter((body) => body.action_id === id)).toHaveLength(1);
  webhook.close();
});
