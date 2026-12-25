import { readFileSync } from "node:fs";
import { request } from "node:http";
import { connectAs, ScriptedBrowser, signInAt } from "../../src/client/session.ts";
import { startStack } from "../../src/stack.ts";

/**
 * Run as a process of its own by tests/tls.test.ts, because a process decides at its start which certificate
 * authorities it trusts. Prints one line per check.
 */
const [, , cert, key] = process.argv as [string, string, string, string];
const stack = await startStack({ tls: { cert: readFileSync(cert, "utf8"), key: readFileSync(key, "utf8") } });
const { mcpUrl, consoleUrl, issuer, password } = stack;
const person = "ana@brindlecask.example";
console.log(`addresses ${[mcpUrl, consoleUrl, issuer].map((url) => new URL(url).protocol).join(" ")}`);

const session = await connectAs({ mcpUrl, person, password });
const found = await session.call("find_customers", { search: "Fern Kettle" });
console.log(`tool call ${(found.structuredContent as { total: number }).total}`);

const browser = new ScriptedBrowser();
await signInAt(new URL(`${consoleUrl}/login`), { person, password }, browser);
const page = await fetch(`${consoleUrl}/login`, { redirect: "manual" });
console.log(`console ${(await browser.open(`${consoleUrl}/actions`)).status}`);
console.log(`cookie ${/; Secure/i.test(page.headers.getSetCookie().join())}`);

// The same port does not answer plain HTTP.
const plain = await new Promise<string>((resolve) => {
  const { port } = new URL(mcpUrl);
  request({ host: "127.0.0.1", port, path: "/mcp" }, (res) => resolve(`answered ${res.statusCode}`))
    .on("error", () => resolve("refused"))
    .end();
});
console.log(`plain ${plain}`);
await session.client.close();
await stack.close();
process.exit(0);
