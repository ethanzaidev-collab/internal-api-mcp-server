import { randomBytes } from "node:crypto";
import type { JWK } from "jose";
import { Approvals } from "./actions/approvals.ts";
import { Ledger } from "./actions/ledger.ts";
import { createChat } from "./chat/app.ts";
import type { Assistant } from "./chat/assistant.ts";
import { scripted } from "./chat/script.ts";
import { type CompanyApiOptions, createCompanyApi } from "./company-api/app.ts";
import { generateDataset } from "./company-api/dataset.ts";
import { createConsole } from "./console/app.ts";
import { createLoginService } from "./login/app.ts";
import type { ClientRules } from "./login/clients.ts";
import { newSigningKey } from "./login/keys.ts";
import { type CompanyApi, createCompanyApiClient } from "./mcp/company-api.ts";
import { announcerFor, createInstance } from "./mcp/instance.ts";
import { type Policy, policyFromFile } from "./mcp/policy.ts";
import type { TokenFormat } from "./mcp/tokens.ts";
import { createProxy } from "./proxy/app.ts";
import { configFile, type Person, readClients, readMeasured, readPeople } from "./shared/config-files.ts";
import { listen, type Tls } from "./shared/listen.ts";
import { Signer } from "./shared/signer.ts";
import { createTracer, NO_TRACING } from "./shared/tracing.ts";
import { Admission } from "./store/admission.ts";
import { CallLog } from "./store/call-log.ts";
import { type Database, openDatabase } from "./store/database.ts";
import type { RateLimit } from "./store/rate-limiter.ts";

const ANY_PORT = { proxy: 0, instances: [0, 0], companyApi: 0, login: 0, console: 0, chat: 0 };

export interface StackOptions {
  ports?: typeof ANY_PORT;
  password?: string;
  /** Without it, an embedded database that lives as long as this process. */
  databaseUrl?: string;
  policy?: () => Policy;
  readOnly?: boolean;
  rateLimit?: RateLimit;
  onUpstreamRequest?: CompanyApiOptions["onRequest"];
  /** How tokens look, when they are not the ones of this repository's login service. */
  tokenFormat?: TokenFormat;
  /** Replaces config/people.json, for tests that place people by group. */
  people?: Person[];
  /** Which apps may sign people in, and how the login service fetches their documents. */
  clients?: ClientRules;
  loginFetch?: typeof fetch;
  resolveHost?: (host: string) => Promise<string[]>;
  /** With it, the three addresses that people and their apps use speak HTTPS. */
  tls?: Tls;
  /** Where to announce changes that wait for somebody's approval. */
  approvalWebhook?: string;
  /** Where to send traces, as OTLP over HTTP. */
  otlpEndpoint?: string;
  /** What answers in the chat window. Default: the script that needs no model. */
  assistant?: Assistant;
  /** Lets tests put something between the server and the company API. */
  wrapApi?: (api: CompanyApi) => CompanyApi;
}

export interface Stack {
  /** The address people use. It belongs to the proxy. */
  mcpUrl: string;
  issuer: string;
  consoleUrl: string;
  /** The chat window, an MCP client like any other. */
  chatUrl: string;
  companyApiUrl: string;
  password: string;
  /** The login service's private key. Tests sign their forged tokens with it. */
  signingKey: JWK;
  db: Database;
  /** The call log, as the console writes and checks it. */
  log: CallLog;
  instances: { name: string; url: string; stop(): Promise<void> }[];
  close(): Promise<void>;
}

/**
 * Starts everything in one process, on loopback, with secrets made up for this run: the simulated company API, the
 * login service, two server instances behind a proxy, the console and the chat window. Each part still only knows the others by
 * URL, as it does when they run as separate containers.
 */
export async function startStack(options: StackOptions = {}): Promise<Stack> {
  const ports = options.ports ?? ANY_PORT;
  const password = options.password ?? "brindlecask-demo";
  const secret = () => randomBytes(32).toString("base64url");
  const serviceKey = secret();
  const signingKey = await newSigningKey();
  const policy = options.policy ?? policyFromFile(configFile("policy.json"));

  const cleanup: (() => unknown)[] = [];
  const close = async () => {
    for (const step of cleanup.reverse()) await step();
  };
  const open = async (port: number, tls?: Tls) => {
    const listening = await listen(port, undefined, tls);
    cleanup.push(listening.close);
    return { ...listening, url: `${tls ? "https" : "http"}://127.0.0.1:${listening.port}` };
  };
  try {
    const db = await openDatabase(options.databaseUrl);
    cleanup.push(() => db.close());
    const companyApi = await open(ports.companyApi);
    const login = await open(ports.login, options.tls);
    const consoleServer = await open(ports.console, options.tls);
    const proxy = await open(ports.proxy, options.tls);
    const chat = await open(ports.chat, options.tls);
    const mcpUrl = `${proxy.url}/mcp`;

    companyApi.serve(
      createCompanyApi({
        data: generateDataset(),
        serviceKey,
        url: companyApi.url,
        onRequest: options.onUpstreamRequest,
      }),
    );
    const consoleSecret = secret();
    login.serve(
      createLoginService({
        issuer: login.url,
        resource: mcpUrl,
        people: options.people ?? readPeople(),
        clients: options.clients ?? readClients(),
        fetch: options.loginFetch,
        resolveHost: options.resolveHost,
        password,
        signingKey,
        console: { secret: consoleSecret, redirectUri: `${consoleServer.url}/callback` },
      }),
    );

    const tracer = options.otlpEndpoint
      ? createTracer({ endpoint: options.otlpEndpoint, service: "internal-api-mcp-server", instance: "stack" })
      : NO_TRACING;
    cleanup.push(() => tracer.flush());
    const auditKey = secret();
    const client = createCompanyApiClient(companyApi.url, serviceKey, { tracer });
    const api = options.wrapApi?.(client) ?? client;
    const { readOnly, rateLimit } = options;
    const signer = new Signer(secret());
    const instances: Stack["instances"] = [];
    for (const [i, port] of ports.instances.entries()) {
      const server = await open(port);
      const name = `mcp-${"ab"[i] ?? i}`;
      const instance = await createInstance({
        instance: name,
        db,
        api,
        policy,
        signer,
        auditKey,
        tracer,
        readOnly,
        rateLimit,
        consoleUrl: consoleServer.url,
        approvalWebhook: options.approvalWebhook,
        tokenFormat: options.tokenFormat,
        publicUrl: mcpUrl,
        issuer: login.url,
      });
      server.serve(instance.app);
      cleanup.push(instance.stop);
      let running = true;
      const stop = async () => {
        if (!running) return;
        running = false;
        instance.stop();
        cleanup.splice(cleanup.indexOf(server.close), 1);
        await server.close();
      };
      instances.push({ name, url: server.url, stop });
    }
    proxy.serve(createProxy(instances.map((i) => i.url)));

    const ledger = new Ledger(db);
    const log = new CallLog(db, "console", auditKey);
    consoleServer.serve(
      createConsole({
        db,
        groupsClaim: options.tokenFormat?.groupsClaim,
        consoleUrl: consoleServer.url,
        issuer: login.url,
        clientSecret: consoleSecret,
        signer: new Signer(secret()),
        policy,
        ledger,
        approvals: new Approvals({
          ledger,
          api,
          policy,
          readOnly,
          announce: announcerFor({ consoleUrl: consoleServer.url, approvalWebhook: options.approvalWebhook }),
          groupsOf: (person) => new Admission(db).groupsOf(person),
        }),
        log,
        measured: readMeasured(),
      }),
    );
    chat.serve(
      createChat({
        chatUrl: chat.url,
        mcpUrl,
        consoleUrl: consoleServer.url,
        assistant: options.assistant ?? scripted,
        personClaim: options.tokenFormat?.personClaim,
      }),
    );
    const { url: issuer } = login;
    return {
      mcpUrl,
      issuer,
      consoleUrl: consoleServer.url,
      chatUrl: chat.url,
      companyApiUrl: companyApi.url,
      password,
      signingKey,
      db,
      log,
      instances,
      close,
    };
  } catch (err) {
    await close();
    throw err;
  }
}
