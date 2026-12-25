import { startStack } from "../stack.ts";
import { connectAs, formAction, type Session, signInAt } from "./session.ts";

/** Runs the whole path once, with no model and no key. A script plays the client and the people. */
const stack = await startStack();
const { mcpUrl, consoleUrl, password } = stack;

// biome-ignore lint/suspicious/noExplicitAny: the demo prints whatever the server returns
async function ask(session: Session, name: string, args: Record<string, unknown> = {}): Promise<any> {
  const result = await session.call(name, args);
  return result.isError ? { refused: (result.content as { text: string }[])[0]?.text } : result.structuredContent;
}
const show = (line: string) => console.log(`  ${line}`);

try {
  console.log("\nAna, sales representative for the North");
  const ana = await connectAs({
    mcpUrl,
    person: "ana@brindlecask.example",
    password,
    onForm: (question) => {
      show(`form: ${question.replaceAll("\n", " | ")}`);
      show("Ana ticks the box and sends it");
      return { action: "accept", content: { confirm: true } };
    },
  });
  show(`tools: ${(await ana.client.listTools()).tools.map((tool) => tool.name).join(", ")}`);
  const sales = await ask(ana, "sales_summary", { from: "2026-10-01", to: "2026-12-31", group_by: "month" });
  show(
    `sales this quarter in ${sales.regions}: $${sales.sales_usd.toLocaleString("en-US", { minimumFractionDigits: 2 })} from ${sales.orders} orders`,
  );
  const all = await ask(ana, "list_orders");
  show(`orders: ${all.orders.length} of ${all.total}, complete: ${all.complete}`);
  const next = await ask(ana, "list_orders", { page_handle: all.next_page_handle });
  show(`next page: ${next.orders.length} more, from ${next.orders[0].order_id}`);

  console.log("\nAna asks for a credit. Her client can show forms");
  const credit = await ask(ana, "issue_order_credit", { order_id: "SO-1042", percent: 10, reason: "Damaged bowls" });
  show(`${credit.status}: ${credit.what}`);
  const again = await ask(ana, "issue_order_credit", { order_id: "SO-1042", percent: 10, reason: "Damaged bowls" });
  show(`a second one: ${again.refused}`);

  console.log("\nSam, support agent for the North. His client cannot show forms");
  const sam = await connectAs({ mcpUrl, person: "sam@brindlecask.example", password });
  show(`tools: ${(await sam.client.listTools()).tools.map((tool) => tool.name).join(", ")}`);
  const hidden = await ask(sam, "get_customer", { customer_id: "C-1002" });
  show(`a customer in the South: ${hidden.refused}`);
  const note = await ask(sam, "add_customer_note", {
    customer_id: "C-1001",
    text: "Wants a call before each delivery",
  });
  show(`${note.status}: ${note.what}`);
  await signInAt(new URL(`${consoleUrl}/login`), { person: "sam@brindlecask.example", password }, sam.browser);
  const slip = await sam.browser.open(note.approval_url);
  const token = /name="token" value="([^"]+)"/.exec(slip.body)?.[1] as string;
  await sam.browser.open(formAction(slip), { token, decision: "approve" });
  show("Sam opens the link and approves");
  show(`check_action: ${(await ask(sam, "check_action", { action_id: note.action_id })).status}`);

  console.log("\nOne of the two servers stops");
  await stack.instances[0]?.stop();
  show(`orders: ${(await ask(ana, "list_orders")).total}`);
  show(`and again: ${(await ask(ana, "list_orders")).total}`);
  await ana.client.close();
  await sam.client.close();
} finally {
  await stack.close();
}
