import { parseArgs } from "node:util";
import policy from "../config/policy.json" with { type: "json" };
import { connectAs } from "../src/client/session.ts";

/**
 * Load on a running server: how many calls a second it answers and how long they take, at several numbers of
 * simultaneous callers. The callers are the demo people, each with a token of their own, asking the four kinds of
 * question that only read.
 *
 *   RATE_LIMIT_PER_MINUTE=1000000 RATE_LIMIT_BURST=1000000 docker compose up -d --build
 *   npm run load -- --seconds 20 --levels 1,8,32,64
 *
 * The rate limit has to be out of the way, or this measures the rate limit.
 */
const { values } = parseArgs({
  options: {
    url: { type: "string", default: "http://127.0.0.1:8270/mcp" },
    password: { type: "string", default: "brindlecask-demo" },
    seconds: { type: "string", default: "20" },
    levels: { type: "string", default: "1,8,32,64" },
  },
});
const url = values.url as string;

const people = Object.entries(policy.people).filter(([, entry]) => entry.regions.length > 0);
const callers = await Promise.all(
  people.map(async ([person, entry]) => {
    const session = await connectAs({ mcpUrl: url, person, password: values.password as string });
    const orders = await session.call("list_orders", { status: "delivered" });
    const { order_id, customer_id } =
      (orders.structuredContent as { orders: Record<string, string>[] }).orders[0] ?? {};
    const calls: [string, object][] = [
      ["find_customers", { search: "an" }],
      ["get_customer", { customer_id }],
      ["get_order", { order_id }],
      ["list_orders", { status: "open" }],
    ];
    const tools: string[] = policy.roles[entry.role as keyof typeof policy.roles].tools;
    if (tools.includes("sales_summary")) {
      calls.push(["sales_summary", { from: "2026-10-01", to: "2026-12-15", group_by: "month" }]);
    }
    const token = session.accessToken();
    await session.client.close();
    return { token, calls };
  }),
);

async function one(caller: (typeof callers)[number], n: number): Promise<boolean> {
  const [name, args] = caller.calls[n % caller.calls.length] as [string, object];
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2026-07-28",
      "mcp-method": "tools/call",
      "mcp-name": name,
      authorization: `Bearer ${caller.token}`,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: n,
      method: "tools/call",
      params: {
        name,
        arguments: args,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientInfo": { name: "load", version: "0" },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });
  const text = await response.text();
  return response.status === 200 && text.includes('"structuredContent"') && !text.includes('"isError":true');
}

const at = (sorted: number[], share: number) => (sorted[Math.floor(sorted.length * share)] ?? 0).toFixed(1);
console.log("| Callers at once | Calls a second | Median | 95th percentile | 99th percentile | Failed |");
console.log("| --- | --- | --- | --- | --- | --- |");
for (const level of (values.levels as string).split(",").map(Number)) {
  const times: number[] = [];
  let failed = 0;
  let warm = true;
  const until = performance.now() + 2_000 + Number(values.seconds) * 1_000;
  setTimeout(() => {
    warm = false;
  }, 2_000);
  const worker = async (i: number) => {
    for (let n = i; performance.now() < until; n++) {
      const started = performance.now();
      const ok = await one(callers[(i + n) % callers.length] as (typeof callers)[number], n).catch(() => false);
      if (warm) continue;
      times.push(performance.now() - started);
      if (!ok) failed++;
    }
  };
  await Promise.all(Array.from({ length: level }, (_, i) => worker(i)));
  times.sort((a, b) => a - b);
  const rate = Math.round(times.length / Number(values.seconds));
  console.log(
    `| ${level} | ${rate} | ${at(times, 0.5)} ms | ${at(times, 0.95)} ms | ${at(times, 0.99)} ms | ${failed} |`,
  );
}
process.exit(0);
