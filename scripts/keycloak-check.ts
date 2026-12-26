import { createChat } from "../src/chat/app.ts";
import { scripted } from "../src/chat/script.ts";
import { ScriptedBrowser as Browser, connectAs, type FormFiller, type ScriptedBrowser } from "../src/client/session.ts";
import { listen } from "../src/shared/listen.ts";

/**
 * Goes through the real path with Keycloak as the identity system: sign-in on Keycloak's own pages, access by
 * group, a credit above the limit, its approval in the console, and the chat window. Run it against
 *
 *   docker compose -f compose.yaml -f compose.keycloak.yaml up --build
 */
const MCP = process.env.MCP_URL ?? "http://127.0.0.1:8270/mcp";
const CONSOLE = process.env.CONSOLE_URL ?? "http://127.0.0.1:8275";
const PASSWORD = "brindlecask-demo";
const at = (name: string) => `${name}@brindlecask.example`;

const formAction = (page: { url: URL; body: string }) => {
  const action = /<form[^>]* action="([^"]+)"/.exec(page.body)?.[1];
  if (!action) throw new Error("Expected a form on Keycloak's page");
  return new URL(action.replaceAll("&amp;", "&"), page.url);
};
/** Plays the person on Keycloak's sign-in page and on its consent page. */
async function signIn(browser: ScriptedBrowser, url: string | URL, person: string) {
  let page = await browser.open(url);
  if (page.body.includes('name="password"')) {
    page = await browser.open(formAction(page), { username: person, password: PASSWORD });
  }
  if (page.body.includes('name="accept"')) {
    // The consent page carries a hidden field that has to come back with the answer.
    const hidden = [...page.body.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)"/g)];
    page = await browser.open(formAction(page), {
      ...Object.fromEntries(hidden.map(([, name, value]) => [name, value])),
      accept: "Yes",
    });
  }
  return page;
}
const session = (person: string, onForm?: FormFiller) =>
  connectAs({
    mcpUrl: MCP,
    person,
    password: PASSWORD,
    onForm,
    signInWith: async (url, browser) => (await signIn(browser, url, person)).url.searchParams,
  });

let failed = false;
function check(what: string, ok: boolean, detail: unknown = "") {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}${ok ? "" : `: ${JSON.stringify(detail)}`}`);
  failed ||= !ok;
}
// biome-ignore lint/suspicious/noExplicitAny: prints whatever comes back
const data = (result: any) => result.structuredContent ?? { refused: result.content?.[0]?.text };

const ana = await session(at("ana"), () => ({ action: "accept", content: { confirm: true } }));
const tools = (await ana.client.listTools()).tools.map((tool) => tool.name);
check("Ana, in the group /sales-north, has the tools of sales", tools.includes("issue_order_credit"), tools);
const customers = data(await ana.call("find_customers"));
check("and sees the 20 customers of the North", customers.total === 20, customers);
const foreign = data(await ana.call("get_customer", { customer_id: "C-1002" }));
check("and not a customer of the South", String(foreign.refused).includes("no customer"), foreign);

const sam = await session(at("sam"));
const samTools = (await sam.client.listTools()).tools.map((tool) => tool.name);
check("Sam, in /support-north, has no sales figures", !samTools.includes("sales_summary"), samTools);

const orders = data(await ana.call("list_orders", { status: "delivered" })).orders;
const order_id = orders.at(-1).order_id;
const asked = data(await ana.call("issue_order_credit", { order_id, percent: 20, reason: "Late by three weeks" }));
check("a credit above Ana's limit waits for approval", asked.status === "awaiting", asked);

const maya = new Browser();
const open = await signIn(maya, `${CONSOLE}/approvals/${asked.action_id}`, at("maya"));
check("Maya, in /managers-north-south, sees it in the console", open.body.includes(at("ana")), open.status);
const token = /name="token" value="([^"]+)"/.exec(open.body)?.[1] ?? "";
const decided = await maya.open(`${CONSOLE}/approvals/${asked.action_id}`, { token, decision: "approve" });
check("and approves it", decided.body.includes("Done"), decided.status);
const after = data(await ana.call("check_action", { action_id: asked.action_id }));
check(
  "the credit is issued once, with her as the approver",
  after.status === "done" && after.approved_by === at("maya"),
  after,
);

const olga = new Browser();
const calls = await signIn(olga, `${CONSOLE}/calls?kind=admin`, at("olga"));
check("Olga, in /it, reads the call log", calls.body.includes("change approved"), calls.status);
const ben = new Browser();
const denied = await signIn(ben, `${CONSOLE}/approvals/${asked.action_id}`, at("ben"));
check("Ben, in /sales-south, cannot see the request", denied.status === 404, denied.status);

// The chat window, started here next to the containers as `npm run chat` would: an MCP client that learns from
// Keycloak's ID token who signed in.
const chatUrl = "http://127.0.0.1:8277";
const window = await listen(8277);
window.serve(createChat({ chatUrl, mcpUrl: MCP, consoleUrl: CONSOLE, assistant: scripted, personClaim: "email" }));
const fiona = new Browser();
const home = await signIn(fiona, `${chatUrl}/signin`, at("fiona")).then(() => fiona.open(chatUrl));
const shown = /<h2>Signed in<\/h2><p>([^<]*)<\/p><p class="quiet">([^<]*)</.exec(home.body)?.slice(1) ?? [];
check("the chat window signs Fiona in through Keycloak and knows her address", shown[1] === at("fiona"), shown);
const headers = {
  cookie: fiona.cookies,
  "content-type": "application/json",
  "x-chat-token": / data-token="([^"]+)"/.exec(home.body)?.[1] ?? "",
};
const question = JSON.stringify({ text: "Who is the contact at Quill Hearth Canteen?" });
await fetch(`${chatUrl}/ask`, { method: "POST", headers, body: question });
let answer = "";
for (let seen = 0, busy = true; busy; ) {
  const response = await fetch(`${chatUrl}/events?after=${seen}`, { headers });
  const news = (await response.json()) as { items: { html: string }[]; next: number; busy: boolean };
  answer += news.items.map((item) => item.html).join("");
  [seen, busy] = [news.next, news.busy];
}
check(
  "and answers her from the server, in all four regions",
  answer.includes("The contact at Quill Hearth Canteen is"),
  answer.slice(-300),
);
await window.close();

await ana.client.close();
await sam.client.close();
process.exit(failed ? 1 : 0);
