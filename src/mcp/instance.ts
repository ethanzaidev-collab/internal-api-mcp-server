import type { Express } from "express";
import { Approvals } from "../actions/approvals.ts";
import { Ledger } from "../actions/ledger.ts";
import type { Signer } from "../shared/signer.ts";
import { CallLog } from "../store/call-log.ts";
import type { Database } from "../store/database.ts";
import { type RateLimit, RateLimiter } from "../store/rate-limiter.ts";
import { createMcpApp, fetchOAuthMetadata } from "./app.ts";
import type { CompanyApi } from "./company-api.ts";
import type { Policy } from "./policy.ts";
import type { Services } from "./server.ts";

const RESUME_EVERY_MS = 5_000;
const DAY_MS = 86_400_000;

export interface ServiceOptions {
  /** Shown in the call log. */
  instance: string;
  db: Database;
  api: CompanyApi;
  policy: () => Policy;
  /** Built from one key that all instances share. Otherwise one instance could not go on where another left off. */
  signer: Signer;
  consoleUrl?: string;
  readOnly?: boolean;
  rateLimit?: RateLimit;
}

export const DEFAULT_RATE_LIMIT: RateLimit = { perMinute: 60, burst: 30 };

export function createServices(options: ServiceOptions): Services {
  const { db, api, policy, signer, consoleUrl, readOnly } = options;
  const ledger = new Ledger(db);
  return {
    api,
    signer,
    ledger,
    approvals: new Approvals({ ledger, api, policy, readOnly }),
    log: new CallLog(db, options.instance),
    limiter: new RateLimiter(db, options.rateLimit ?? DEFAULT_RATE_LIMIT),
    approvalUrl: consoleUrl ? (id) => `${consoleUrl}/actions/${id}` : undefined,
  };
}

export interface InstanceOptions extends ServiceOptions {
  publicUrl: string;
  issuer: string;
  issuerReachableAt?: string;
  callLogDays?: number;
}

/** One server instance: the web application and the housekeeping that goes with it. */
export async function createInstance(options: InstanceOptions): Promise<{ app: Express; stop(): void }> {
  const { issuer, issuerReachableAt = issuer, publicUrl, policy, readOnly, callLogDays = 90 } = options;
  const services = createServices(options);
  const oauthMetadata = await fetchOAuthMetadata(issuer, issuerReachableAt);
  const app = createMcpApp({
    publicUrl,
    oauthMetadata,
    jwksUrl: String(oauthMetadata.jwks_uri).replace(issuer, issuerReachableAt),
    policy,
    services,
    readOnly,
  });
  const every = (ms: number, what: string, job: () => Promise<unknown>) =>
    setInterval(() => void job().catch((err) => console.error(`${what}:`, err.message)), ms).unref();
  const timers = [
    every(RESUME_EVERY_MS, "resuming approved changes", () => services.approvals.resumeLost()),
    every(DAY_MS, "clearing the call log", () => services.log.forgetOlderThan(callLogDays)),
  ];
  return {
    app,
    stop: () => {
      for (const timer of timers) clearInterval(timer);
    },
  };
}
