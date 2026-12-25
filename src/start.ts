import { startStack } from "./stack.ts";

const stack = await startStack({
  ports: { mcp: 8270, companyApi: 8273, login: 8274 },
  password: process.env.DEMO_PASSWORD || undefined,
});
console.log(`MCP server    ${stack.mcpUrl}
Login service ${stack.issuer}
Company API   ${stack.companyApiUrl}/openapi.json (simulated)

Demo accounts are in config/people.json, for example ana@brindlecask.example. Stop with Ctrl+C.`);

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => void stack.close().then(() => process.exit(0)));
}
