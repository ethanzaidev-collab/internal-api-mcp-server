import type { Express } from "express";
import { webhookAnnouncer } from "../actions/announce.ts";
import { Approvals } from "../actions/approvals.ts";
import { Ledger } from "../actions/ledger.ts";
import type { Signer } from "../shared/signer.ts";
import { NO_TRACING, type Tracer } from "../shared/tracing.ts";
import { Admission, AgentKeys } from "../store/admission.ts";
import { CallLog } from "../store/call-log.ts";
import type { Database } from "../store/database.ts";
import { type RateLimit, RateLimiter } from "../store/rate-limiter.ts";
import { createMcpApp, fetchOAuthMetadata } from "./app.ts";
import type { CompanyApi } from "./company-api.ts";
import { Metrics } from "./metrics.ts";
import { announceChanges, type Policy } from "./policy.ts";
import type { Services } from "./server.ts";
import type { TokenFormat } from "./tokens.ts";

const RESUME_EVERY_MS = 5_000;
const SEAL_EVERY_MS = 30_000;
const DAY_MS = 86_400_000;

export interface ServiceOptions {
  /** Shown in the call log. */
  instance: string;
  db: Database;
  api: CompanyApi;
  policy: () => Policy;
  /** Built from one key that all instances share. Otherwise one instance could not go on where another left off. */
  signer: Signer;
  /** Signs the call log. Shared by everything that writes to it or checks it. */
  auditKey: string;
  /** Gets every finished record of the call log as one line of JSON. */
  auditSink?: (line: string) => void;
  tracer?: Tracer;
  consoleUrl?: string;
  /** Where to announce changes that wait for somebody's approval. */
  approvalWebhook?: string;
  readOnly?: boolean;
  rateLimit?: RateLimit;
}

/** The pages of the console that other parts link to. */
export const consolePages = (consoleUrl: string) => ({
  ownAction: (id: string) => `${consoleUrl}/actions/${id}`,
  approval: (id: string) => `${consoleUrl}/approvals/${id}`,
});

export function announcerFor({ consoleUrl, approvalWebhook }: Pick<ServiceOptions, "consoleUrl" | "approvalWebhook">) {
  return consoleUrl && approvalWebhook
    ? webhookAnnouncer(approvalWebhook, consolePages(consoleUrl).approval)
    : undefined;
}

export const DEFAULT_RATE_LIMIT: RateLimit = { perMinute: 60, burst: 30 };

export function createServices(options: ServiceOptions): Services {
  const { db, api, policy, signer, consoleUrl, readOnly } = options;
  const ledger = new Ledger(db);
  const admission = new Admission(db);
  return {
    admission,
    api,
    signer,
    ledger,
    approvals: new Approvals({
      ledger,
      api,
      policy,
      readOnly,
      announce: announcerFor(options),
      groupsOf: (person) => admission.groupsOf(person),
    }),
    log: new CallLog(db, options.instance, options.auditKey, options.auditSink),
    metrics: new Metrics(),
    tracer: options.tracer ?? NO_TRACING,
    limiter: new RateLimiter(db, options.rateLimit ?? DEFAULT_RATE_LIMIT),
    approvalUrl: consoleUrl ? consolePages(consoleUrl).ownAction : undefined,
  };
}

export interface InstanceOptions extends ServiceOptions {
  publicUrl: string;
  issuer: string;
  issuerReachableAt?: string;
  callLogDays?: number;
  tokenFormat?: TokenFormat;
  signInScopes?: string[];
}

/** One server instance: the web application and the housekeeping that goes with it. */
export async function createInstance(options: InstanceOptions): Promise<{ app: Express; stop(): void }> {
  const { issuer, issuerReachableAt = issuer, publicUrl, readOnly, callLogDays = 90 } = options;
  const services = createServices(options);
  const policy = announceChanges(options.policy, services.log);
  const oauthMetadata = await fetchOAuthMetadata(issuer, issuerReachableAt);
  const app = createMcpApp({
    publicUrl,
    oauthMetadata,
    jwksUrl: String(oauthMetadata.jwks_uri).replace(issuer, issuerReachableAt),
    policy,
    services,
    readOnly,
    tokenFormat: options.tokenFormat,
    signInScopes: options.signInScopes,
    agentKeys: new AgentKeys(options.db),
  });
  const every = (ms: number, what: string, job: () => Promise<unknown>) =>
    setInterval(() => void job().catch((err) => console.error(`${what}:`, err.message)), ms).unref();
  const timers = [
    every(RESUME_EVERY_MS, "resuming approved changes", () => services.approvals.resumeLost()),
    every(SEAL_EVERY_MS, "sealing the call log", () => services.log.seal()),
    every(DAY_MS, "clearing the call log", () => services.log.forgetOlderThan(callLogDays)),
  ];
  return {
    app,
    stop: () => {
      for (const timer of timers) clearInterval(timer);
      services.tracer.stop();
    },
  };
}
