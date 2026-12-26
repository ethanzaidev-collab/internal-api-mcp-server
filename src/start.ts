import { assistantFromEnv } from "./chat/from-env.ts";
import { tlsFromFiles } from "./shared/listen.ts";
import { startStack } from "./stack.ts";

const assistant = await assistantFromEnv();
const stack = await startStack({
  ports: { proxy: 8270, instances: [8271, 8272], companyApi: 8273, login: 8274, console: 8275, chat: 8277 },
  assistant,
  password: process.env.DEMO_PASSWORD || undefined,
  databaseUrl: process.env.DATABASE_URL || undefined,
  readOnly: process.env.READ_ONLY === "true",
  tls: tlsFromFiles(process.env.TLS_CERT_FILE || undefined, process.env.TLS_KEY_FILE || undefined),
});
console.log(`Chat window   ${stack.chatUrl}  (${assistant.label})
MCP server    ${stack.mcpUrl}  (${stack.instances.map((i) => i.url).join(" and ")} behind a proxy)
Console       ${stack.consoleUrl}  (approve changes; olga@brindlecask.example sees the call log)
Login service ${stack.issuer}
Company API   ${stack.companyApiUrl}/openapi.json  (simulated)

Demo accounts are in config/people.json, for example ana@brindlecask.example. Stop with Ctrl+C.`);

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => void stack.close().then(() => process.exit(0)));
}
