import { startStack } from "../stack.ts";
import { connectAs } from "./session.ts";

/** Runs the whole path once, with no model and no key: start everything, sign in, list tools, ask, page, get refused. */
const stack = await startStack();
try {
  for (const person of ["ana@brindlecask.example", "priya@brindlecask.example"]) {
    const { client } = await connectAs({ mcpUrl: stack.mcpUrl, person, password: stack.password });
    const call = async (name: string, args: Record<string, unknown>) => {
      const result = await client.callTool({ name, arguments: args });
      // biome-ignore lint/suspicious/noExplicitAny: the demo prints whatever the server returns
      return (result.isError ? { refused: (result.content as any)[0].text } : result.structuredContent) as any;
    };
    const { tools } = await client.listTools();
    console.log(`\n${person}, protocol ${client.getNegotiatedProtocolVersion()}`);
    console.log(`  tools: ${tools.map((tool) => tool.name).join(", ")}`);

    const found = await call("find_customers", { search: "Maple Griddle" });
    console.log(
      `  find_customers "Maple Griddle": ${found.customers.map((c: { name: string }) => c.name).join(", ") || "none visible"}`,
    );

    const orders = await call("list_orders", { customer_id: "C-1037" });
    console.log(
      orders.refused
        ? `  list_orders C-1037 refused: ${orders.refused}`
        : `  list_orders C-1037: ${orders.total} orders`,
    );

    const all = await call("list_orders", {});
    const next = await call("list_orders", { page_handle: all.next_page_handle });
    console.log(`  list_orders: ${all.orders.length} of ${all.total}, complete: ${all.complete}`);
    console.log(`  next page: ${next.orders.length} more, from ${next.orders[0].order_id}`);
    await client.close();
  }
} finally {
  await stack.close();
}
