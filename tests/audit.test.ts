import { createServer } from "node:http";
import { afterEach, expect, test } from "vitest";
import policyFile from "../config/policy.json" with { type: "json" };
import { type Policy, parsePolicy } from "../src/mcp/policy.ts";
import { listen } from "../src/shared/listen.ts";
import { createTracer } from "../src/shared/tracing.ts";
import { CallLog } from "../src/store/call-log.ts";
import { ANA, ask, FIONA, json, OLGA, refusal, SAM, useStack } from "./support/harness.ts";

let policy: Policy = parsePolicy(policyFile);
const spans: { name: string; traceId: string; parentSpanId?: string; spanId: string; attributes: object[] }[] = [];
const collector = createServer(async (req, res) => {
  let body = "";
  for await (const chunk of req) body += chunk;
  if (req.url === "/v1/traces") {
    for (const resource of JSON.parse(body).resourceSpans) {
      for (const scope of resource.scopeSpans) spans.push(...scope.spans);
    }
  }
  res.end("{}");
});
await new Promise<void>((resolve) => collector.listen(0, "127.0.0.1", resolve));
const context = useStack({
  policy: () => policy,
  otlpEndpoint: `http://127.0.0.1:${(collector.address() as { port: number }).port}`,
});
afterEach(() => {
  policy = parsePolicy(policyFile);
});
const db = () => context.stack.db;
const log = () => context.stack.log;

/** Some calls of every kind, then everything sealed. */
async function fill() {
  const ana = await context.signIn(ANA, "auto", () => ({ action: "accept", content: { confirm: true } }));
  await ask(ana, "find_customers", { search: "Fern" });
  await refusal(ana, "get_customer", { customer_id: "C-1002" });
  await ask(ana, "add_customer_note", { customer_id: "C-1001", text: "Call first" });
  await refusal(await context.signIn(SAM), "sales_summary", { from: "2026-01-01", to: "2026-01-31" });
  await log().seal(0);
}

test("an untouched log verifies, sealed and unsealed", async () => {
  await fill();
  await ask(await context.signIn(FIONA), "list_orders");
  const result = await log().verify();
  expect(result.problems).toEqual([]);
  expect(result.seals).toBeGreaterThan(0);
  expect(result.unsealed).toBe(1);
  expect(result.records).toBeGreaterThanOrEqual(6);
});

test.each([
  ["a changed person", "UPDATE calls SET person = 'somebody@else.example' WHERE id = $1", /record \d+ was changed/],
  [
    "a changed outcome",
    "UPDATE calls SET outcome = 'answered', stopped_at = NULL WHERE id = $1",
    /record \d+ was changed/,
  ],
  [
    "a changed argument",
    `UPDATE calls SET arguments = '{"customer_id":"C-1001"}' WHERE id = $1`,
    /record \d+ was changed/,
  ],
  ["a deleted record", "DELETE FROM calls WHERE id = $1", /are not the \d+ that were sealed/],
  [
    "a record copied over another",
    "UPDATE calls SET (uid, sig, person, tool, arguments, outcome, stopped_at, reason, duration_ms, started_at, client, instance, role, action_id) = (SELECT 'x' || uid, sig, person, tool, arguments, outcome, stopped_at, reason, duration_ms, started_at, client, instance, role, action_id FROM calls WHERE outcome = 'answered' AND id <> $1 LIMIT 1) WHERE id = $1",
    /record \d+ was changed/,
  ],
  [
    "a record added by hand",
    "INSERT INTO calls (person, role, tool, arguments, client, instance, uid, sig, started_at) SELECT person, role, tool, arguments, client, instance, 'forged', sig, started_at - interval '1 hour' FROM calls WHERE id = $1",
    /was changed or was not written by a server/,
  ],
])("verification notices %s", async (_, sql, expected) => {
  await fill();
  const [target] = await db().query("SELECT id FROM calls WHERE outcome = 'denied' ORDER BY id DESC LIMIT 1");
  const rows = await db().query("SELECT * FROM calls ORDER BY id");
  await db().query(sql, [target.id]);
  try {
    const { problems } = await log().verify();
    expect(problems.join("\n")).toMatch(expected);
  } finally {
    // Put everything back for the next test.
    await db().query("DELETE FROM calls");
    for (const row of rows) {
      await db().query(
        `INSERT INTO calls OVERRIDING SYSTEM VALUE SELECT * FROM jsonb_populate_record(NULL::calls, $1::jsonb)`,
        [JSON.stringify(row)],
      );
    }
    expect((await log().verify()).problems).toEqual([]);
  }
});

test("seals form one chain, and a seal that was removed or re-made is noticed", async () => {
  await fill();
  await ask(await context.signIn(ANA), "list_orders");
  // Several servers seal at the same moment. One of them wins.
  const sealed = await Promise.all([1, 2, 3, 4].map(() => log().seal(0)));
  expect(sealed.filter((count) => count > 0)).toHaveLength(1);
  const seals = await db().query("SELECT * FROM audit_seals ORDER BY id");
  expect(seals.length).toBeGreaterThanOrEqual(2);
  for (let i = 1; i < seals.length; i++) {
    expect([seals[i].previous, seals[i].from_id]).toEqual([seals[i - 1].digest, seals[i - 1].to_id]);
  }
  const first = seals[0];
  await db().query("DELETE FROM audit_seals WHERE id = $1", [first.id]);
  expect((await log().verify()).problems.join()).toMatch(/does not follow the one before/);
  // Somebody without the key seals again.
  const stranger = new CallLog(db(), "x", "k".repeat(32));
  await db().query("DELETE FROM audit_seals");
  await stranger.seal(0);
  expect((await log().verify()).problems.join()).toMatch(/seal \d+ is not genuine/);
  await db().query("DELETE FROM audit_seals");
  await log().seal(0);
  expect((await log().verify()).problems).toEqual([]);
});

test("old records are cleared block by block, and only a server can say that a block was cleared", async () => {
  await fill();
  await db().query("UPDATE audit_seals SET sealed_at = now() - interval '100 days'");
  await ask(await context.signIn(ANA), "list_orders");
  await log().forgetOlderThan(90);
  const [{ n }] = await db().query("SELECT count(*)::integer AS n FROM calls");
  expect(n).toBe(1);
  expect((await log().verify()).problems).toEqual([]);
  await log().seal(0);
  // Emptying a block by hand and marking it as cleared does not pass.
  await db().query("DELETE FROM calls");
  await db().query("UPDATE audit_seals SET pruned_sig = 'cleared' WHERE pruned_sig IS NULL");
  expect((await log().verify()).problems.join()).toMatch(/marked as cleared, but no server did that/);
  await db().query("DELETE FROM audit_seals");
});

test("a change of the policy is written down once, with what changed", async () => {
  const ana = await context.signIn(ANA);
  await ask(ana, "find_customers", { search: "Fern" });
  const changed = structuredClone(parsePolicy(policyFile));
  (changed.people[ANA] as { regions: string[] }).regions = ["South"];
  delete changed.people[SAM];
  policy = changed;
  // Both servers and the console notice it.
  await Promise.all([ask(ana, "find_customers", {}), ask(ana, "find_customers", {}), ask(ana, "find_customers", {})]);
  await (await context.console(OLGA)).get("/calls");
  await new Promise((resolve) => setTimeout(resolve, 200));
  const events = await db().query("SELECT * FROM calls WHERE kind = 'admin' AND tool = 'policy changed'");
  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({
    person: "policy file",
    arguments: { people_changed: [ANA], people_removed: [SAM] },
  });
  expect((await log().verify()).problems).toEqual([]);
});

test("the log can be taken out as JSON Lines, by administrators, and taking it out is written down", async () => {
  await fill();
  const olga = await context.console(OLGA);
  const lines = (await olga.get("/audit.jsonl")).body
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  const kinds = new Set(lines.map((line) => line.record));
  expect([...kinds]).toEqual(expect.arrayContaining(["call", "seal", "end"]));
  const [first] = lines;
  expect(first).toMatchObject({ record: "call", person: expect.any(String), sig: expect.any(String) });
  const { last } = lines.at(-1);
  expect((await olga.get(`/audit.jsonl?after=${last}`)).body.trim().split("\n").length).toBeLessThanOrEqual(2);
  expect((await (await context.console(ANA)).get("/audit.jsonl")).status).toBe(403);
  const [exported] = await db().query("SELECT * FROM calls WHERE tool = 'log exported' ORDER BY id LIMIT 1");
  expect(exported).toMatchObject({ kind: "admin", person: OLGA });
  expect((await olga.get("/calls?kind=admin")).body).toContain("log exported");
});

test("metrics count calls by tool and outcome, name nobody, and are not on the public address", async () => {
  await fill();
  const texts = await Promise.all(
    context.stack.instances.map(async ({ url }) => (await fetch(`${url}/metrics`)).text()),
  );
  const all = texts.join("\n");
  expect(all).toMatch(/mcp_tool_calls_total\{tool="find_customers",outcome="answered"\} \d+/);
  expect(all).toMatch(/mcp_tool_calls_total\{tool="get_customer",outcome="denied"\} \d+/);
  expect(all).toMatch(/mcp_tool_call_duration_seconds_bucket\{le="0.1",tool="find_customers"\} \d+/);
  expect(all).not.toMatch(/brindlecask\.example|C-1001/);
  expect((await fetch(new URL("/metrics", context.stack.mcpUrl))).status).toBe(404);
});

test("every call is one span, with the requests to the company API under it, in the caller's trace", async () => {
  const ana = await context.signIn(ANA);
  const traceId = "0af7651916cd43dd8448eb211c80319c";
  const response = await fetch(context.stack.mcpUrl, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2026-07-28",
      "mcp-method": "tools/call",
      "mcp-name": "get_customer",
      authorization: `Bearer ${ana.accessToken()}`,
      traceparent: `00-${traceId}-b7ad6b7169203331-01`,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "get_customer",
        arguments: { customer_id: "C-1001" },
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientInfo": { name: "t", version: "0" },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });
  expect((await json(response)).result.structuredContent.name).toBe("Fern Kettle Canteen");
  // Spans are sent every two seconds.
  const arrived = () => spans.filter((span) => span.traceId === traceId);
  for (let waited = 0; arrived().length < 5 && waited < 40; waited++) await new Promise((r) => setTimeout(r, 100));
  const ours = arrived();
  const call = ours.find((span) => span.name === "tools/call get_customer");
  expect(call).toMatchObject({ parentSpanId: "b7ad6b7169203331", kind: 2, status: { code: 1 } });
  expect(call?.attributes).toContainEqual({ key: "mcp.outcome", value: { stringValue: "answered" } });
  const upstream = ours.filter((span) => span.name === "company API GET");
  // The customer, two lists of invoices and the notes.
  expect(upstream).toHaveLength(4);
  for (const span of upstream) expect(span).toMatchObject({ parentSpanId: call?.spanId, kind: 3 });
  expect(JSON.stringify(ours)).not.toContain("C-1001");
  collector.close();
});

test("a collector that is down costs nothing but a line in the output", async () => {
  const gone = await listen(0);
  await gone.close();
  const tracer = createTracer({ endpoint: `http://127.0.0.1:${gone.port}`, service: "s", instance: "i" });
  expect(await tracer.span("x", "server", async () => 7)).toBe(7);
  await tracer.flush();
  tracer.stop();
});
