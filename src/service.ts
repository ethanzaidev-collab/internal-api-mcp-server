import type { RequestListener } from "node:http";
import { Approvals } from "./actions/approvals.ts";
import { Ledger } from "./actions/ledger.ts";
import { createCompanyApi } from "./company-api/app.ts";
import { generateDataset } from "./company-api/dataset.ts";
import { createConsole } from "./console/app.ts";
import { createLoginService } from "./login/app.ts";
import { newSigningKey } from "./login/keys.ts";
import { createCompanyApiClient } from "./mcp/company-api.ts";
import { createInstance, DEFAULT_RATE_LIMIT } from "./mcp/instance.ts";
import { policyFromFile } from "./mcp/policy.ts";
import { createProxy } from "./proxy/app.ts";
import { configFile, readPeople } from "./shared/config-files.ts";
import { listen } from "./shared/listen.ts";
import { Signer } from "./shared/signer.ts";
import { createTracer, NO_TRACING } from "./shared/tracing.ts";
import { CallLog } from "./store/call-log.ts";
import { openDatabase } from "./store/database.ts";

/** Runs one part of the system as its own process, configured by environment variables only. */
function env(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set. .env.example describes all settings.`);
  return value;
}
const optional = (name: string) => process.env[name] || undefined;
const policy = () => policyFromFile(optional("POLICY_FILE") ?? configFile("policy.json"));
const endpoint = optional("OTEL_EXPORTER_OTLP_ENDPOINT");
const instanceName = optional("INSTANCE") ?? process.argv[2] ?? "mcp";
const tracer = endpoint
  ? createTracer({
      endpoint,
      service: optional("OTEL_SERVICE_NAME") ?? "internal-api-mcp-server",
      instance: instanceName,
    })
  : NO_TRACING;
const companyApi = () => createCompanyApiClient(env("COMPANY_API_URL"), env("COMPANY_API_KEY"), { tracer });
const readOnly = process.env.READ_ONLY === "true";

function wholeNumber(name: string, fallback: number): number {
  const value = Number(optional(name) ?? fallback);
  if (!Number.isInteger(value) || value < 1) throw new Error(`${name} must be a whole number above 0`);
  return value;
}

/** Containers start in any order, so the first contact with another service is tried for a while. */
async function patiently<T>(what: string, attempt: () => Promise<T>): Promise<T> {
  for (let tries = 1; ; tries++) {
    try {
      return await attempt();
    } catch (err) {
      if (tries >= 30) throw err;
      console.error(`waiting for ${what}: ${(err as Error).message}`);
      await new Promise((resolve) => setTimeout(resolve, 1_000));
    }
  }
}

const SERVICES: Record<string, () => Promise<RequestListener>> = {
  "company-api": async () =>
    createCompanyApi({ data: generateDataset(), serviceKey: env("COMPANY_API_KEY"), url: env("COMPANY_API_URL") }),

  login: async () =>
    createLoginService({
      issuer: env("ISSUER"),
      resource: env("PUBLIC_MCP_URL"),
      people: readPeople(optional("PEOPLE_FILE")),
      password: optional("DEMO_PASSWORD") ?? "brindlecask-demo",
      signingKey: await newSigningKey(),
      console: { secret: env("CONSOLE_SECRET"), redirectUri: `${env("CONSOLE_URL")}/callback` },
      internalHosts: optional("INTERNAL_HOSTS")?.split(","),
    }),

  mcp: async () => {
    const db = await patiently("the database", () => openDatabase(env("DATABASE_URL")));
    const instance = await patiently("the login service", () =>
      createInstance({
        instance: instanceName,
        db,
        auditKey: env("AUDIT_KEY"),
        // One line of JSON per record on standard output, for whatever collects the container's logs.
        auditSink: process.env.AUDIT_STDOUT === "true" ? (line) => console.log(line) : undefined,
        tracer,
        api: companyApi(),
        policy: policy(),
        signer: new Signer(env("SIGNING_KEY")),
        readOnly,
        rateLimit: {
          perMinute: wholeNumber("RATE_LIMIT_PER_MINUTE", DEFAULT_RATE_LIMIT.perMinute),
          burst: wholeNumber("RATE_LIMIT_BURST", DEFAULT_RATE_LIMIT.burst),
        },
        callLogDays: wholeNumber("CALL_LOG_DAYS", 90),
        consoleUrl: env("CONSOLE_URL"),
        publicUrl: env("PUBLIC_MCP_URL"),
        issuer: env("ISSUER"),
        issuerReachableAt: optional("ISSUER_REACHABLE_AT"),
      }),
    );
    return instance.app;
  },

  console: async () => {
    const db = await patiently("the database", () => openDatabase(env("DATABASE_URL")));
    const ledger = new Ledger(db);
    const rules = policy();
    return createConsole({
      consoleUrl: env("CONSOLE_URL"),
      issuer: env("ISSUER"),
      issuerReachableAt: optional("ISSUER_REACHABLE_AT"),
      clientSecret: env("CONSOLE_SECRET"),
      signer: new Signer(env("CONSOLE_SIGNING_KEY")),
      policy: rules,
      ledger,
      approvals: new Approvals({ ledger, api: companyApi(), policy: rules, readOnly }),
      log: new CallLog(db, "console", env("AUDIT_KEY")),
    });
  },

  proxy: async () => createProxy(env("TARGETS").split(",")),
};

const name = process.argv[2] ?? "";
const build = Object.hasOwn(SERVICES, name) ? SERVICES[name] : undefined;
if (!build) throw new Error(`Usage: service.ts <${Object.keys(SERVICES).join(" | ")}>`);
const server = await listen(wholeNumber("PORT", 8270), optional("HOST"));
server.serve(await build());
console.log(`${name} is ready on port ${server.port}`);
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(
    signal,
    () =>
      void server
        .close()
        .then(() => tracer.flush())
        .then(() => process.exit(0)),
  );
}
