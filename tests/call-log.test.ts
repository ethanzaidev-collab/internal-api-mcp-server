import { describe, expect, test } from "vitest";
import { type CallRecord, summarizeArguments } from "../src/store/call-log.ts";
import { openDatabase } from "../src/store/database.ts";
import { RateLimiter } from "../src/store/rate-limiter.ts";
import { ANA, ask, FIONA, post, refusal, SAM, testDatabase, useStack } from "./support/harness.ts";

const context = useStack();
const last = async (person: string, count = 1) =>
  context.stack.db.query<CallRecord>("SELECT * FROM calls WHERE person = $1 ORDER BY id DESC LIMIT $2", [
    person,
    count,
  ]);

test("an answered call is recorded with who, what, how long and on which server", async () => {
  await ask(await context.signIn(ANA), "list_orders", { customer_id: "C-1037", status: "delivered" });
  const [call] = await last(ANA);
  expect(call).toMatchObject({
    person: ANA,
    role: "sales",
    tool: "list_orders",
    arguments: { customer_id: "C-1037", status: "delivered" },
    outcome: "answered",
    stopped_at: null,
    client: "scripted-client",
  });
  expect(call?.instance).toMatch(/^mcp-[ab]$/);
  expect(call?.duration_ms).toBeGreaterThanOrEqual(0);
});

describe("refusals are recorded with where the call was stopped", () => {
  test("a record in another region, which the log tells apart from one that does not exist", async () => {
    const session = await context.signIn(ANA);
    await refusal(session, "get_customer", { customer_id: "C-1002" });
    await refusal(session, "get_customer", { customer_id: "C-9999" });
    const [missing, foreign] = await last(ANA, 2);
    expect(foreign).toMatchObject({ outcome: "denied", stopped_at: "region", reason: "C-1002 belongs to South" });
    expect(missing).toMatchObject({ outcome: "denied", stopped_at: "region", reason: "C-9999 does not exist" });
  });

  test("a tool that the role does not have", async () => {
    const headers = { authorization: `Bearer ${(await context.signIn(SAM)).accessToken()}` };
    const params = { name: "sales_summary", arguments: { from: "2026-01-01", to: "2026-01-31" } };
    await post(context.stack.mcpUrl, "tools/call", params, headers);
    expect((await last(SAM))[0]).toMatchObject({
      tool: "sales_summary",
      outcome: "denied",
      stopped_at: "role",
      client: "test",
    });
  });

  test("a token that does not cover changes", async () => {
    const headers = { authorization: `Bearer ${(await context.signIn(FIONA)).accessToken()}` };
    const params = { name: "add_customer_note", arguments: { customer_id: "C-1001", text: "Secret remark" } };
    expect((await post(context.stack.mcpUrl, "tools/call", params, headers)).status).toBe(403);
    expect((await last(FIONA))[0]).toMatchObject({ outcome: "denied", stopped_at: "token" });
  });

  test("arguments that make no sense", async () => {
    await refusal(await context.signIn(ANA), "list_orders", { customer_id: "Maple Griddle", wrong: "x" });
    const [call] = await last(ANA);
    expect(call).toMatchObject({ outcome: "invalid", stopped_at: "input" });
    expect(JSON.stringify(call)).not.toContain("Maple Griddle");
  });
});

test("free text, tokens and page handles never get into the log", async () => {
  const session = await context.signIn(ANA, "auto", () => ({ action: "accept", content: { confirm: true } }));
  await ask(session, "find_customers", { search: "Zanzibar" });
  const { next_page_handle } = await ask(session, "list_orders");
  await ask(session, "list_orders", { page_handle: next_page_handle });
  await ask(session, "add_customer_note", { customer_id: "C-1001", text: "Peculiarity" });
  await refusal(session, "issue_order_credit", { order_id: "SO-1042", percent: 100, reason: "Idiosyncrasy" });
  const log = JSON.stringify(await context.stack.db.query("SELECT * FROM calls"));
  for (const secret of ["Zanzibar", next_page_handle, "Peculiarity", "Idiosyncrasy", session.accessToken()]) {
    expect(log).not.toContain(secret);
  }
  expect(
    summarizeArguments({ search: "Zanzibar", percent: 5, order_id: "SO-1 or a whole sentence", region: "North" }),
  ).toEqual({
    search: "8 characters",
    percent: 5,
    order_id: "24 characters",
    region: "North",
  });
});

test("a call that cannot be recorded returns nothing and changes nothing", async () => {
  const session = await context.signIn(ANA, "auto", () => ({ action: "accept", content: { confirm: true } }));
  const { db } = context.stack;
  await ask(session, "add_customer_note", { customer_id: "C-1001", text: "Before" });
  await db.query("ALTER TABLE calls RENAME TO calls_away");
  try {
    for (const [tool, args] of [
      ["list_orders", {}],
      ["add_customer_note", { customer_id: "C-1001", text: "Unrecorded" }],
    ] as const) {
      const message = await refusal(session, tool, args);
      expect(message).toContain("Withheld");
      expect(message).not.toMatch(/SO-\d/);
    }
  } finally {
    await db.query("ALTER TABLE calls_away RENAME TO calls");
  }
  const { notes } = await ask(session, "get_customer", { customer_id: "C-1001" });
  const texts = notes.map((n: { untrusted_text: string }) => n.untrusted_text);
  expect(texts).toContain("Before");
  expect(texts).not.toContain("Unrecorded");
});

test("a result whose record cannot be completed is withheld too", async () => {
  const { db } = context.stack;
  const session = await context.signIn(ANA, "auto", () => ({ action: "accept", content: { confirm: true } }));
  // Once with the log working, so that the token covers changes.
  await ask(session, "add_customer_note", { customer_id: "C-1001", text: "Works" });
  const before = (await last(ANA))[0]?.id;
  // The log takes the note that a call has started, and nothing after that.
  await db.query("ALTER TABLE calls ADD CONSTRAINT stuck CHECK (outcome = 'started') NOT VALID");
  try {
    expect(await refusal(session, "list_orders")).toContain("Withheld");
    // A call that only reads is written down once, at the end. Nothing was returned, so nothing is missing.
    expect((await last(ANA))[0]?.id).toBe(before);
    expect(await refusal(session, "add_customer_note", { customer_id: "C-1001", text: "Stuck" })).toContain("Withheld");
  } finally {
    await db.query("ALTER TABLE calls DROP CONSTRAINT stuck");
  }
  // For a call that could change something, the entry from before the work started is still there.
  expect((await last(ANA))[0]).toMatchObject({ tool: "add_customer_note", outcome: "started" });
});

describe("the rate limit", () => {
  test("lets a burst through, then slows down, and does not mix people up", async () => {
    const { url, drop } = await testDatabase();
    const db = await openDatabase(url);
    try {
      // Two limiters, as in two server instances.
      const limiters = [1, 2].map(() => new RateLimiter(db, { perMinute: 60, burst: 10 }));
      const tries = Array.from({ length: 40 }, (_, i) => (limiters[i % 2] as RateLimiter).allow("ana"));
      const passed = (await Promise.all(tries)).filter(Boolean).length;
      expect(passed).toBeGreaterThanOrEqual(10);
      expect(passed).toBeLessThanOrEqual(12); // a slow machine refills one or two on the way
      expect(await limiters[0]?.allow("ben")).toBe(true);
      await db.query(
        "UPDATE rate_limits SET updated_at = now() - interval '3 seconds', tokens = 0 WHERE person = 'ana'",
      );
      const later = [];
      for (let i = 0; i < 6; i++) later.push(await limiters[0]?.allow("ana"));
      expect(later.filter(Boolean).length).toBeGreaterThanOrEqual(3);
      expect(later.at(-1)).toBe(false);
      // An idle week does not add up to more than one burst.
      await db.query("UPDATE rate_limits SET updated_at = now() - interval '7 days' WHERE person = 'ana'");
      const burst = await Promise.all(Array.from({ length: 40 }, () => limiters[0]?.allow("ana")));
      expect(burst.filter(Boolean).length).toBeLessThanOrEqual(12);
    } finally {
      await db.close();
      await drop();
    }
  });
});

describe("a server with a tight limit", () => {
  const tight = useStack({ rateLimit: { perMinute: 1, burst: 3 } });
  test("says so to the model, records it, and leaves other people alone", async () => {
    const ana = await tight.signIn(ANA);
    for (let i = 0; i < 3; i++) await ask(ana, "list_orders");
    expect(await refusal(ana, "list_orders")).toContain("Rate limit");
    const [call] = await tight.stack.db.query("SELECT * FROM calls ORDER BY id DESC LIMIT 1");
    expect(call).toMatchObject({ outcome: "limited", stopped_at: "rate" });
    expect((await ask(await tight.signIn(SAM), "list_orders")).total).toBe(157);
  });
});
