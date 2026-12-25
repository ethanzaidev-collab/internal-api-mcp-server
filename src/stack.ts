import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { exportJWK, generateKeyPair, type JWK } from "jose";
import { type CompanyApiOptions, createCompanyApi } from "./company-api/app.ts";
import { generateDataset } from "./company-api/dataset.ts";
import { createLoginService } from "./login/app.ts";
import { createMcpApp, fetchOAuthMetadata } from "./mcp/app.ts";
import { createCompanyApiClient } from "./mcp/company-api.ts";
import { PageHandles } from "./mcp/page-handles.ts";
import { type Policy, policyFromFile } from "./mcp/policy.ts";
import { listen } from "./shared/listen.ts";

const config = (name: string) => new URL(`../config/${name}`, import.meta.url);

export interface StackOptions {
  ports?: { mcp: number; companyApi: number; login: number };
  password?: string;
  policy?: () => Policy;
  onUpstreamRequest?: CompanyApiOptions["onRequest"];
}

export interface Stack {
  mcpUrl: string;
  issuer: string;
  companyApiUrl: string;
  password: string;
  /** The login service's private key. Tests sign their forged tokens with it. */
  signingKey: JWK;
  close(): Promise<void>;
}

/**
 * Starts the simulated company API, the login service and the MCP server in one process, on loopback, with secrets
 * made up for this run. Each part still only knows the others by URL, as it would in separate processes.
 */
export async function startStack(options: StackOptions = {}): Promise<Stack> {
  const ports = options.ports ?? { mcp: 0, companyApi: 0, login: 0 };
  const password = options.password ?? "brindlecask-demo";
  const serviceKey = randomBytes(32).toString("base64url");
  const { privateKey } = await generateKeyPair("ES256", { extractable: true });
  const signingKey: JWK = { ...(await exportJWK(privateKey)), kid: "login-1", alg: "ES256", use: "sig" };

  const started: { close(): Promise<void> }[] = [];
  const open = async (port: number) => {
    const listening = await listen(port);
    started.push(listening);
    return { ...listening, url: `http://127.0.0.1:${listening.port}` };
  };
  const close = async () => {
    await Promise.all(started.map((s) => s.close()));
  };
  try {
    const companyApi = await open(ports.companyApi);
    const login = await open(ports.login);
    const mcp = await open(ports.mcp);
    const mcpUrl = `${mcp.url}/mcp`;

    companyApi.serve(
      createCompanyApi({
        data: generateDataset(),
        serviceKey,
        url: companyApi.url,
        onRequest: options.onUpstreamRequest,
      }),
    );
    const people = JSON.parse(readFileSync(config("people.json"), "utf8"));
    login.serve(createLoginService({ issuer: login.url, resource: mcpUrl, people, password, signingKey }));
    mcp.serve(
      createMcpApp({
        publicUrl: mcpUrl,
        oauthMetadata: await fetchOAuthMetadata(login.url),
        policy: options.policy ?? policyFromFile(config("policy.json")),
        api: createCompanyApiClient(companyApi.url, serviceKey),
        handles: new PageHandles(randomBytes(32).toString("base64url")),
      }),
    );
    return { mcpUrl, issuer: login.url, companyApiUrl: companyApi.url, password, signingKey, close };
  } catch (err) {
    await close();
    throw err;
  }
}
