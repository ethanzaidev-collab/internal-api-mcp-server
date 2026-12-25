import { connectAs } from "../src/client/session.ts";
import type { CompanyApi } from "../src/mcp/company-api.ts";
import { createCompanyApiClient } from "../src/mcp/company-api.ts";
import { startStack } from "../src/stack.ts";

/**
 * What the server adds to a request. The same search is sent to the company API directly and through the server, one
 * after the other, over loopback HTTP: token check, policy, rate limit, two writes to the call log, the proxy and the
 * client library are all in the difference. DATABASE_URL points it at a real PostgreSQL.
 */
const ROUNDS = 500;
let api: CompanyApi | undefined;
let key = "";
const stack = await startStack({
  databaseUrl: process.env.DATABASE_URL,
  rateLimit: { perMinute: 1_000_000, burst: 1_000_000 },
  onUpstreamRequest: ({ headers }) => {
    key = String(headers.authorization).replace("Bearer ", "");
  },
});
const session = await connectAs({
  mcpUrl: stack.mcpUrl,
  person: "fiona@brindlecask.example",
  password: stack.password,
});
const times = { direct: [] as number[], through: [] as number[] };
for (let i = -50; i < ROUNDS; i++) {
  let started = performance.now();
  await session.call("find_customers", { search: "Juniper" });
  const through = performance.now() - started;
  api ??= createCompanyApiClient(stack.companyApiUrl, key);
  started = performance.now();
  await api.listCustomers({ q: "Juniper", region: ["North", "South", "East", "West"], limit: 25, offset: 0 });
  const direct = performance.now() - started;
  // The first 50 rounds only warm things up.
  if (i >= 0) {
    times.direct.push(direct);
    times.through.push(through);
  }
}
const at = (values: number[], share: number) =>
  [...values].sort((a, b) => a - b)[Math.floor(values.length * share)]?.toFixed(1);
for (const [name, values] of Object.entries(times)) {
  console.log(`${name.padEnd(8)} median ${at(values, 0.5)} ms, 95th percentile ${at(values, 0.95)} ms`);
}
const added = times.through.map((value, i) => value - (times.direct[i] as number));
console.log(`added    median ${at(added, 0.5)} ms, 95th percentile ${at(added, 0.95)} ms, ${ROUNDS} rounds`);
await session.client.close();
await stack.close();
