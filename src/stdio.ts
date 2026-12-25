import { randomBytes } from "node:crypto";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { createCompanyApi } from "./company-api/app.ts";
import { generateDataset } from "./company-api/dataset.ts";
import { createCompanyApiClient } from "./mcp/company-api.ts";
import { createServices } from "./mcp/instance.ts";
import { accessFor, policyFromFile } from "./mcp/policy.ts";
import { createServer } from "./mcp/server.ts";
import { configFile } from "./shared/config-files.ts";
import { listen } from "./shared/listen.ts";
import { Signer } from "./shared/signer.ts";
import { openDatabase } from "./store/database.ts";

/**
 * The same server for a client on the same machine, over standard input and output. There is no sign-in here: the
 * process acts for the person named in BRINDLECASK_USER, and whoever starts it decides who that is. Standard output
 * belongs to the protocol, so everything else goes to standard error.
 */
const person = process.env.BRINDLECASK_USER ?? "";
const policy = policyFromFile(process.env.POLICY_FILE || configFile("policy.json"));
const readOnly = process.env.READ_ONLY === "true";
if (!accessFor(policy(), person)) {
  console.error(`Set BRINDLECASK_USER to a person in the policy file. It is "${person}" now.`);
  process.exit(1);
}

let companyApiUrl = process.env.COMPANY_API_URL;
let serviceKey = process.env.COMPANY_API_KEY ?? "";
if (!companyApiUrl) {
  serviceKey = randomBytes(32).toString("base64url");
  const simulated = await listen(0);
  companyApiUrl = `http://127.0.0.1:${simulated.port}`;
  simulated.serve(createCompanyApi({ data: generateDataset(), serviceKey, url: companyApiUrl }));
  console.error("COMPANY_API_URL is not set, so this uses its own simulated company API.");
}
const db = await openDatabase(process.env.DATABASE_URL || undefined);
const services = createServices({
  instance: "stdio",
  db,
  api: createCompanyApiClient(companyApiUrl, serviceKey),
  policy,
  readOnly,
  signer: new Signer(process.env.SIGNING_KEY || randomBytes(32).toString("base64url")),
  auditKey: process.env.AUDIT_KEY || randomBytes(32).toString("base64url"),
  // The approval page can only show what is in the database that both use.
  consoleUrl: process.env.DATABASE_URL ? process.env.CONSOLE_URL || undefined : undefined,
});

const handle = serveStdio(() => {
  const access = accessFor(policy(), person, { readOnly });
  if (!access) throw new Error(`${person} is no longer in the policy file`);
  const server = createServer(access, services);
  server.server.onclose = () => void db.close().finally(() => process.exit(0));
  return server;
});
process.once("SIGINT", () => void handle.close());
process.once("SIGTERM", () => void handle.close());
console.error(`Ready. Acting for ${person}.`);
