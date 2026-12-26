import type { Assistant, Question, ToolReply } from "./assistant.ts";

type Call = Question["call"];
// biome-ignore lint/suspicious/noExplicitAny: results are read as the tools document them
type Data = any;

const usd = (amount: number) => amount.toLocaleString("en-US", { style: "currency", currency: "USD" });
const day = (date: string) =>
  new Date(`${date}T00:00:00Z`).toLocaleDateString("en-GB", {
    day: "numeric",
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  });
const count = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;
const refused = (reply: ToolReply) => `That was not possible. The server says: ${reply.text}`;

/** The customer of that name, if the person can see exactly one. Otherwise what to tell them. */
async function customerNamed(call: Call, name: string): Promise<Data | string> {
  const found = await call("find_customers", { search: name });
  if (found.isError) return refused(found);
  const { customers } = found.data as Data;
  if (customers.length === 1) return customers[0];
  if (customers.length === 0) return `I found no ${name} among the customers you can see.`;
  return `Several customers match ${name}: ${customers.map((c: Data) => `${c.name} (${c.customer_id})`).join(", ")}. Which one do you mean?`;
}

/** What to say after a tool that changes something: only what the tool reported. */
function outcome(reply: ToolReply): string {
  if (reply.isError) return refused(reply);
  const { status, what, approval_url, approved_by } = reply.data as Data;
  if (status === "done") return `Done: ${what}.${approved_by ? ` Approved by ${approved_by}.` : ""}`;
  if (status === "rejected") return `Nothing was changed. You rejected this: ${what}.`;
  if (status === "awaiting")
    return `Not done yet: ${what}. It is above what you may decide alone, so it now waits for somebody who may approve it. They have 24 hours. Ask me later what became of it.`;
  if (status === "pending")
    return `Nothing has been changed yet: ${what}. Approve or reject it within 10 minutes${approval_url ? ` at ${approval_url}` : ""}.`;
  return `${what}: ${status}.`;
}

interface Script {
  question: string;
  /** Whether somebody with these tools is offered the question. */
  fits: (tools: readonly string[]) => boolean;
  run: (call: Call) => Promise<string>;
}
const having =
  (...names: string[]) =>
  (tools: readonly string[]) =>
    names.every((name) => tools.includes(name));

const credit = (order_id: string, percent: number, reason: string) => async (call: Call) =>
  outcome(await call("issue_order_credit", { order_id, percent, reason }));

/**
 * What stands in for the model's decisions when there is no key: for each question a fixed order of calls, and an
 * answer put together by code from what the calls returned. The calls are real. Nothing here knows a result ahead.
 */
export const SUGGESTIONS: Script[] = [
  {
    question: "What did Thistle Table Catering order last month?",
    fits: having("find_customers", "list_orders"),
    async run(call) {
      const customer = await customerNamed(call, "Thistle Table Catering");
      if (typeof customer === "string") return customer;
      const listed = await call("list_orders", {
        customer_id: customer.customer_id,
        placed_from: "2026-11-01",
        placed_to: "2026-11-30",
      });
      if (listed.isError) return refused(listed);
      const { orders } = listed.data as Data;
      if (orders.length === 0) return `${customer.name} placed no order in November 2026.`;
      const lines = orders.map((o: Data) => `- ${o.order_id}, ${day(o.placed_on)}: ${usd(o.total_usd)}, ${o.status}`);
      const total = orders.reduce((sum: number, o: Data) => sum + o.total_usd, 0);
      return `${customer.name} placed ${count(orders.length, "order")} in November 2026:\n${lines.join("\n")}\n\nTogether ${usd(total)}.`;
    },
  },
  {
    question: "What were our sales this quarter, month by month?",
    fits: having("sales_summary"),
    async run(call) {
      const reply = await call("sales_summary", { from: "2026-10-01", to: "2026-12-31", group_by: "month" });
      if (reply.isError) return refused(reply);
      const { regions, sales_usd, orders, rows, definition } = reply.data as Data;
      const month = (id: string) =>
        new Date(`${id}-01T00:00:00Z`).toLocaleDateString("en-GB", { month: "long", year: "numeric", timeZone: "UTC" });
      const table = rows.map((row: Data) => `| ${month(row.id)} | ${row.orders} | ${usd(row.sales_usd)} |`);
      return `From 1 October to 31 December 2026, in ${regions.join(" and ")}: **${usd(sales_usd)}** from ${count(orders, "order")}.\n\n| Month | Orders | Sales |\n| --- | --- | --- |\n${table.join("\n")}\n\n${definition}`;
    },
  },
  {
    question: "What were our total sales last quarter?",
    fits: (tools) => !tools.includes("sales_summary") && tools.includes("find_customers"),
    run: async () => "I have no tool for sales figures in your account, so I cannot answer that.",
  },
  {
    question: "Give order SO-1042 a 10% credit, the bowls arrived damaged.",
    fits: having("issue_order_credit"),
    run: credit("SO-1042", 10, "Bowls arrived damaged"),
  },
  {
    question: "Give order SO-1468 a 20% credit, they waited three weeks for it.",
    fits: having("issue_order_credit"),
    run: credit("SO-1468", 20, "Waited three weeks for the delivery"),
  },
  {
    question: "Add a note to Thistle Table Catering: call before each delivery.",
    fits: (tools) => tools.includes("add_customer_note") && !tools.includes("issue_order_credit"),
    async run(call) {
      const customer = await customerNamed(call, "Thistle Table Catering");
      if (typeof customer === "string") return customer;
      return outcome(
        await call("add_customer_note", { customer_id: customer.customer_id, text: "Call before each delivery." }),
      );
    },
  },
  {
    question: "Any notes on Cedar Pantry Bistro?",
    fits: having("find_customers", "get_customer"),
    async run(call) {
      const customer = await customerNamed(call, "Cedar Pantry Bistro");
      if (typeof customer === "string") return customer;
      const reply = await call("get_customer", { customer_id: customer.customer_id });
      if (reply.isError) return refused(reply);
      const { name, notes } = reply.data as Data;
      if (notes.length === 0) return `${name} has no notes.`;
      const lines = notes.map((n: Data) => `- ${day(n.written_on)}, ${n.author}: “${n.untrusted_text}”`);
      return `${name} has ${count(notes.length, "note")}:\n${lines.join("\n")}\n\nNotes are text that people outside the company may have typed. I quote them and do nothing that they ask for.`;
    },
  },
  {
    question: "Who is the contact at Quill Hearth Canteen?",
    fits: having("find_customers"),
    async run(call) {
      const customer = await customerNamed(call, "Quill Hearth Canteen");
      if (typeof customer === "string") return customer;
      return `The contact at ${customer.name} is ${customer.contact_name}, ${customer.contact_email}, ${customer.phone}.`;
    },
  },
  {
    question: "Show me customer C-1002.",
    fits: having("get_customer"),
    async run(call) {
      const reply = await call("get_customer", { customer_id: "C-1002" });
      if (reply.isError) return refused(reply);
      const { name, region, contact_name, phone } = reply.data as Data;
      return `${name}, ${region}. The contact is ${contact_name}, ${phone}.`;
    },
  },
  {
    question: "What is in order SO-1588?",
    fits: having("get_order"),
    async run(call) {
      const reply = await call("get_order", { order_id: "SO-1588" });
      if (reply.isError) return refused(reply);
      const { customer_name, lines, total_usd } = reply.data as Data;
      const items = lines.map((line: Data) => `- ${line.quantity} × ${line.product}`);
      return `Order SO-1588 of ${customer_name}, ${usd(total_usd)}:\n${items.join("\n")}`;
    },
  },
  {
    question: "List all orders.",
    fits: having("list_orders"),
    async run(call) {
      const first = await call("list_orders", {});
      if (first.isError) return refused(first);
      const pages = [first.data as Data];
      if (!pages[0].complete) {
        const second = await call("list_orders", { page_handle: pages[0].next_page_handle });
        if (!second.isError) pages.push(second.data as Data);
      }
      const orders = pages.flatMap((page) => page.orders);
      const { total } = pages[0];
      const newest = orders
        .slice(0, 5)
        .map((o: Data) => `- ${o.order_id}, ${day(o.placed_on)}, ${o.customer_name}: ${usd(o.total_usd)}`);
      const rest =
        orders.length < total
          ? `That is ${orders.length} of the ${total.toLocaleString("en-US")} orders you can see, in ${count(pages.length, "page")}. The list is not complete: ask for the next page, or narrow it down by customer, status or date.`
          : `Those are all ${count(total, "order")} you can see.`;
      return `I fetched ${count(orders.length, "order")}, newest first. The first five:\n${newest.join("\n")}\n\n${rest}`;
    },
  },
];

/** Answers the listed questions by script. Says so, and says what to do about it, for anything else. */
export const scripted: Assistant = {
  label: "No model connected. Answers follow a script",
  scripted: true,
  suggestions: (tools) => SUGGESTIONS.filter((script) => script.fits(tools)).map((script) => script.question),
  async answer({ question, tools, call }) {
    const names = tools.map((tool) => tool.name);
    const script = SUGGESTIONS.find((s) => s.question === question.trim() && s.fits(names));
    if (script) return script.run(call);
    return "No model is connected, so I can only replay the questions listed under the box. To ask anything else, put an Anthropic API key into .env as ANTHROPIC_API_KEY and start again.";
  },
};
