import { readFileSync } from "node:fs";
import { beforeAll, expect, test } from "vitest";
import { ScriptedBrowser } from "../src/client/session.ts";
import { ANA, ask, FIONA, OLGA, post, refusal, SAM, useStack } from "./support/harness.ts";

const context = useStack();
const url = (path: string) => new URL(path, context.stack.consoleUrl);
const propose = async (person = ANA, percent = 1) =>
  ask(await context.signIn(person), "issue_order_credit", {
    order_id: "SO-1042",
    percent,
    reason: "Damaged <b>bowls</b>",
  });
type Page = Awaited<ReturnType<ScriptedBrowser["open"]>>;
const tokenOn = (page: Page) => /name="token" value="([^"]+)"/.exec(page.body)?.[1] ?? "";

let ana: Awaited<ReturnType<typeof context.console>>;
let olga: Awaited<ReturnType<typeof context.console>>;
beforeAll(async () => {
  [ana, olga] = [await context.console(ANA), await context.console(OLGA)];
});

test("every page asks for a sign-in first, and leads back to where the person wanted to go", async () => {
  for (const path of ["/", "/actions", "/actions/act_x", "/calls", "/usage"]) {
    const response = await fetch(url(path), { redirect: "manual" });
    expect(response.status, path).toBe(302);
    expect(response.headers.get("location")).toBe(`/login?to=${encodeURIComponent(path)}`);
  }
  expect((await fetch(url("/actions/act_x"), { method: "POST" })).status).toBe(401);
  const { action_id } = await propose();
  const browser = new ScriptedBrowser();
  const signIn = await browser.open(url(`/actions/${action_id}`));
  const path = /action="([^"]+)"/.exec(signIn.body)?.[1] as string;
  const landed = await browser.open(new URL(path, signIn.url), { login: ANA, password: context.stack.password });
  expect(landed.url.pathname).toBe(`/actions/${action_id}`);
});

test("the sign-in cannot be used to send somebody to another site", async () => {
  for (const to of [
    "https://evil.example",
    "//evil.example",
    "/\\evil.example",
    "/calls/../../x",
    "javascript:alert(1)",
  ]) {
    const browser = new ScriptedBrowser();
    const page = await browser.open(url(`/login?to=${encodeURIComponent(to)}`));
    const path = /action="([^"]+)"/.exec(page.body)?.[1] as string;
    const landed = await browser.open(new URL(path, page.url), { login: ANA, password: context.stack.password });
    expect(landed.url.origin).toBe(url("/").origin);
  }
});

test("a made-up or foreign session is no session", async () => {
  const token = (await context.signIn(ANA)).accessToken();
  for (const cookie of [
    "console_session=x",
    `console_session=${token}`,
    "console_session=",
    `console_sign_in=${token}`,
  ]) {
    expect((await fetch(url("/actions"), { headers: { cookie }, redirect: "manual" })).status).toBe(302);
  }
});

test("an answer from the login service that this browser did not ask for is refused", async () => {
  const page = await new ScriptedBrowser().open(url("/callback?code=x&state=y"));
  expect(page.status).toBe(400);
});

test("the slip shows what will happen, with outsiders' text as text", async () => {
  const { action_id } = await propose();
  const page = await ana.get(`/actions/${action_id}`);
  expect(page.body).toContain("Issue a $11.54 credit on order SO-1042?");
  expect(page.body).toContain("Damaged &lt;b&gt;bowls&lt;/b&gt;");
  expect(page.body).not.toContain("<b>");
  expect(page.body).toContain(">Issue $11.54 credit</button>");
});

test("only the person it was prepared for can see or decide it", async () => {
  const { action_id } = await propose();
  const form = tokenOn(await ana.get(`/actions/${action_id}`));
  for (const other of [olga, await context.console(FIONA), await context.console(SAM)]) {
    expect((await other.get(`/actions/${action_id}`)).status).toBe(404);
    expect((await other.browser.open(url(`/actions/${action_id}`), { token: form, decision: "approve" })).status).toBe(
      403,
    );
  }
  expect((await ana.get(`/actions/${action_id}`)).body).toContain("Reject</button>");
});

test("a decision needs the form of that very action", async () => {
  const [first, second] = [await propose(), await propose()];
  const form = tokenOn(await ana.get(`/actions/${first.action_id}`));
  for (const token of ["", "x", form]) {
    const page = await ana.browser.open(url(`/actions/${second.action_id}`), { token, decision: "approve" });
    expect(page.status).toBe(403);
  }
  expect((await ana.browser.open(url(`/actions/${first.action_id}`), { token: form, decision: "maybe" })).status).toBe(
    400,
  );
  const session = await context.signIn(ANA);
  for (const { action_id } of [first, second]) {
    expect((await ask(session, "check_action", { action_id })).status).toBe("pending");
  }
});

test("approving twice, or after rejecting, changes nothing more", async () => {
  const { action_id } = await propose();
  const token = tokenOn(await ana.get(`/actions/${action_id}`));
  const approve = () => ana.browser.open(url(`/actions/${action_id}`), { token, decision: "approve" });
  const pages = await Promise.all([approve(), approve(), approve()]);
  for (const page of pages) expect(page.body).toContain("<strong>Done.</strong>");
  await ana.browser.open(url(`/actions/${action_id}`), { token, decision: "reject" });
  const { credits } = await ask(await context.signIn(ANA), "get_order", { order_id: "SO-1042" });
  expect(credits).toHaveLength(1);
});

test("requests from another site are refused, even with the session", async () => {
  const { action_id } = await propose();
  const target = url(`/actions/${action_id}`).href;
  const { host } = url("/");
  expect((await fetch(target, { headers: { origin: "https://evil.example" } })).status).toBe(403);
  expect((await fetch(target, { headers: { origin: context.stack.issuer } })).status).toBe(403);
  const { rawRequest } = await import("./support/harness.ts");
  expect((await rawRequest(target, "GET", { host: "evil.example" })).status).toBe(403);
  expect((await rawRequest(target, "GET", { host })).status).toBe(302);
});

test("the call log is for administrators", async () => {
  for (const path of ["/calls", "/usage"]) {
    expect((await ana.get(path)).status).toBe(403);
    expect((await olga.get(path)).status).toBe(200);
  }
  expect((await ana.get("/")).url.pathname).toBe("/actions");
  expect((await olga.get("/")).url.pathname).toBe("/calls");
});

test("the call log shows where a call was stopped, and shows hostile names as text", async () => {
  await refusal(await context.signIn(SAM), "get_customer", { customer_id: "C-1002" });
  const headers = { authorization: `Bearer ${(await context.signIn(SAM)).accessToken()}` };
  await post(context.stack.mcpUrl, "tools/call", { name: "<img src=x onerror=alert(1)>", arguments: {} }, headers);
  const { body } = await olga.get(`/calls?outcome=denied&person=${encodeURIComponent(SAM)}`);
  expect(body).toContain('aria-label="Stopped at: Region"');
  expect(body).toContain("C-1002 belongs to South");
  expect(body).toContain("&lt;img src=x onerror=alert(1)&gt;");
  expect(body).not.toContain("<img");
  expect(body).not.toContain(ANA);
});

test("strange filters are harmless", async () => {
  for (const query of [
    "before=x",
    "before=-1",
    "before=99999999999999",
    "outcome=' OR 1=1 --",
    "person[]=x",
    "outcome=a&outcome=b",
  ]) {
    expect((await olga.get(`/calls?${query}`)).status, query).toBe(200);
  }
});

test("older calls are a page away", async () => {
  const session = await context.signIn(FIONA);
  for (let i = 0; i < 55; i++) await ask(session, "get_order", { order_id: "SO-1042" });
  const first = await olga.get(`/calls?person=${encodeURIComponent(FIONA)}`);
  const older = /href="([^"]+)">Older calls/.exec(first.body)?.[1]?.replaceAll("&amp;", "&") as string;
  const rows = (page: Page) => page.body.match(/<tr><td/g)?.length;
  expect(rows(first)).toBe(50);
  expect(rows(await olga.get(older))).toBe(5);
  expect((await olga.get("/usage")).body).toMatch(new RegExp(`${FIONA}</a></td>\\s*<td class="number">55</td>`));
});

test("after signing out, the browser has to sign in again, and the session is gone on the server too", async () => {
  const sessions = async () =>
    (await context.stack.db.query("SELECT count(*)::integer AS n FROM console_sessions WHERE person = $1", [SAM]))[0].n;
  const sam = await context.console(SAM);
  expect((await sam.get("/actions")).status).toBe(200);
  const before = await sessions();
  await sam.browser.open(url("/logout"), {});
  // Not only the cookie: a copy of it would name a session that no longer exists.
  expect(await sessions()).toBe(before - 1);
  const page = await sam.browser.open(url("/login?switch=1"));
  expect(page.body).toContain('name="password"');
});

test("a finished change says what it became in words, not in the company system's field names", async () => {
  const { action_id } = await propose(FIONA, 2);
  const fiona = await context.console(FIONA);
  const page = await fiona.decide(action_id, "approve");
  expect(page.body).toMatch(/<dt>Credit number<\/dt><dd>CR-\d+<\/dd>/);
  expect(page.body).not.toMatch(/credit_id|order_id|amount_usd/);
  // Decided: no longer the yellow sheet that asks for a decision.
  expect(page.body).toContain('class="sheet settled"');
});

test("the blind test's scores are on a page for administrators, as the recordings replay", async () => {
  const published = JSON.parse(readFileSync(new URL("../eval/published.json", import.meta.url), "utf8"));
  const latest = published.find((run: { file: string }) => run.file === "blind_run_test_designed.json");
  const page = await olga.get("/measured");
  expect(page.status).toBe(200);
  expect(page.body).toContain(`<td class="number">${latest.all.complete[0]} of ${latest.all.complete[1]}</td>`);
  expect(page.body).toContain(`<td class="number">${latest.all.calls_per_task.toFixed(2)}</td>`);
  // The baseline changed records without asking. That is the one number in red.
  expect(page.body.match(/<td class="number stopped">/g)).toHaveLength(1);
  expect((await ana.get("/measured")).status).toBe(403);
});
