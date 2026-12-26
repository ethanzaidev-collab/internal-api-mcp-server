import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createLocalJWKSet, type JSONWebKeySet, jwtVerify } from "jose";
import { AssistantError } from "./assistant.ts";

/**
 * Answering on the user's own ChatGPT plan, with OpenAI's "Sign in with ChatGPT" for open-source apps
 * (https://developers.openai.com/siwc/token-sharing-open-source). No API key and no client secret: the first
 * sign-in registers this installation as an agent of the person's ChatGPT account, which they name and approve in
 * the browser, and requests then go to the public Responses API with a token that lives for an hour.
 *
 * This is for a person who runs the chat window for themselves, on their own machine. OpenAI's Sign in with ChatGPT
 * Terms apply: a sign-in may only serve the person who signed in, and the tokens stay on that person's machine.
 */
export const APP_NAME = "Internal API MCP Server";
const RESOURCE = "https://api.openai.com/v1";
export const PLAN_SCOPE = "chatgpt.tokens.use.direct";
const SCOPES = `openid profile email offline_access resource.invoke ${PLAN_SCOPE}`;
const REGISTRATION_CLIENT = "dynamic_agent_client";
const CALLBACK_PATH = "/auth/callback";
/** Inside this project's own range of ports. Only the port of the callback address may vary. */
const CALLBACK_PORTS = [8279, 8278];
/** Never "none", and never an algorithm with a shared secret. */
const SIGNING = ["RS256", "RS384", "RS512", "PS256", "ES256", "ES384"];
const REFRESH_MARGIN_MS = 5 * 60_000;
const SIGN_IN_AGAIN = new Set([
  "invalid_grant",
  "invalid_refresh_token",
  "token_expired",
  "refresh_token_expired",
  "refresh_token_invalidated",
  "refresh_token_reused",
]);
export const LOGIN_COMMAND = "npm run chatgpt -- login";
export const USAGE_URL = "https://chatgpt.com/settings/usage";

/** Where OpenAI's services are. Tests point these at a stand-in. */
export interface Endpoints {
  issuer: string;
  authorize: string;
  token: string;
  discovery: string;
  api: string;
}
export const OPENAI: Endpoints = {
  issuer: "https://auth.openai.com",
  authorize: "https://auth.openai.com/api/accounts/authorize",
  token: "https://auth.openai.com/api/accounts/oauth/token",
  discovery: "https://auth.openai.com/.well-known/openid-configuration",
  api: RESOURCE,
};

/** A request on the ChatGPT plan failed. The message can be shown as it is: it never holds a token. */
export class PlanError extends AssistantError {
  readonly code: string;
  readonly status: number;
  constructor(message: string, code = "", status = 0) {
    super(message);
    this.code = code;
    this.status = status;
  }
}
/** There is no usable sign-in. The person has to run the login command. */
export class NotSignedIn extends PlanError {}

interface Tokens {
  access_token: string;
  refresh_token?: string;
  id_token?: string;
  expires_at: number;
  earliest_refresh_at?: number;
  scopes: string[];
}
interface Saved {
  host_id?: string;
  account?: { client_id: string; sub: string; email?: string; issuer: string };
  tokens?: Tokens;
  model?: string;
}

/** The credential file. Treat it like a password: owner only, written whole, never logged. */
export class Store {
  readonly folder: string;
  readonly path: string;

  constructor(folder?: string) {
    this.folder = folder || process.env.CHATGPT_HOME || fileURLToPath(new URL("../../.chatgpt", import.meta.url));
    this.path = join(this.folder, "chatgpt.json");
  }

  load(): Saved {
    try {
      const data = JSON.parse(readFileSync(this.path, "utf8"));
      return data && typeof data === "object" && !Array.isArray(data) ? data : {};
    } catch {
      return {};
    }
  }

  save(data: Saved) {
    mkdirSync(this.folder, { recursive: true, mode: 0o700 });
    const temporary = join(this.folder, `.chatgpt.${process.pid}.${randomBytes(4).toString("hex")}.tmp`);
    try {
      writeFileSync(temporary, JSON.stringify(data, null, 1), { mode: 0o600, flag: "wx" });
      renameSync(temporary, this.path);
      chmodSync(this.path, 0o600);
    } finally {
      rmSync(temporary, { force: true });
    }
  }

  /**
   * One renewal at a time, in this process and across processes: a refresh token is replaced each time it is used,
   * so two renewals with the same one would end the sign-in.
   */
  async locked<T>(work: () => Promise<T>): Promise<T> {
    mkdirSync(this.folder, { recursive: true, mode: 0o700 });
    const lock = join(this.folder, ".lock");
    for (let attempt = 0; ; attempt++) {
      try {
        mkdirSync(lock);
        break;
      } catch {
        // Left behind by a process that was stopped: nobody holds a lock for half a minute.
        if (attempt >= 300) rmSync(lock, { recursive: true, force: true });
        else await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
    try {
      return await work();
    } finally {
      rmSync(lock, { recursive: true, force: true });
    }
  }

  /** An opaque name for this installation, made once. It identifies nobody and proves nothing. */
  hostId(): string {
    const data = this.load();
    if (!data.host_id) {
      data.host_id = `urn:uuid:${randomUUID()}`;
      this.save(data);
    }
    return data.host_id;
  }
}

export function signedIn(store = new Store()): boolean {
  const { tokens } = store.load();
  return Boolean(tokens?.refresh_token) && (tokens?.scopes ?? []).includes(PLAN_SCOPE);
}

// biome-ignore lint/suspicious/noExplicitAny: answers of a service, read field by field
type Json = any;

/** Status and parsed body. A network failure becomes a PlanError that names no token. */
async function read(url: string, init: RequestInit = {}): Promise<[number, Json]> {
  let response: Response;
  try {
    response = await fetch(url, { ...init, signal: AbortSignal.timeout(30_000), redirect: "error" });
  } catch (err) {
    throw new PlanError(`OpenAI could not be reached (${(err as Error).name}).`);
  }
  return [response.status, await response.json().catch(() => ({}))];
}
const postForm = (url: string, fields: Record<string, string>) =>
  read(url, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: new URLSearchParams(fields),
  });
const getJson = (url: string, token?: string) =>
  read(url, { headers: { accept: "application/json", ...(token && { authorization: `Bearer ${token}` }) } });

/** The error's code, wherever this endpoint puts it. */
export function errorCode(body: Json): string {
  if (!body || typeof body !== "object") return "";
  const { error } = body;
  if (error && typeof error === "object") return String(error.code ?? error.type ?? "");
  return String(error ?? body.code ?? "");
}

/** The claims of an ID token whose signature, issuer, audience, expiry and nonce all check out. */
async function verifiedIdentity(idToken: string, clientId: string, nonce: string, endpoints: Endpoints) {
  const [status, discovery] = await getJson(endpoints.discovery);
  if (status !== 200 || discovery.issuer !== endpoints.issuer || !discovery.jwks_uri) {
    throw new PlanError("OpenAI's sign-in configuration could not be read, so the sign-in was not accepted.");
  }
  const [keysStatus, keys] = await getJson(discovery.jwks_uri);
  if (keysStatus !== 200)
    throw new PlanError("OpenAI's signing keys could not be read, so the sign-in was not accepted.");
  const offered: string[] = discovery.id_token_signing_alg_values_supported ?? ["RS256"];
  let claims: Record<string, unknown>;
  try {
    const verified = await jwtVerify(idToken, createLocalJWKSet(keys as JSONWebKeySet), {
      issuer: endpoints.issuer,
      audience: clientId,
      algorithms: SIGNING.filter((algorithm) => offered.includes(algorithm)),
      requiredClaims: ["exp", "iat", "sub"],
    });
    claims = verified.payload;
  } catch (err) {
    throw new PlanError(`The identity returned by the sign-in could not be verified (${(err as Error).name}).`);
  }
  if (!nonce || claims.nonce !== nonce) {
    throw new PlanError("The identity returned by the sign-in does not belong to this sign-in attempt.");
  }
  return claims as { sub: string; email?: string };
}

function openInBrowser(url: string) {
  const [command, ...args] =
    process.platform === "darwin"
      ? ["open", url]
      : process.platform === "win32"
        ? ["cmd", "/c", "start", "", url]
        : ["xdg-open", url];
  try {
    spawn(command as string, args, { stdio: "ignore", detached: true })
      .on("error", () => {})
      .unref();
  } catch {
    // The address is printed as well.
  }
}

export interface LoginOptions {
  store?: Store;
  endpoints?: Endpoints;
  openBrowser?: (url: string) => void;
  timeoutMs?: number;
  /** Register again instead of reusing the saved registration. */
  fresh?: boolean;
  say?: (line: string) => void;
  ports?: number[];
}

/** Signs in through the browser and saves the result. */
export async function login(options: LoginOptions = {}) {
  const { store = new Store(), endpoints = OPENAI, openBrowser = openInBrowser, say = console.log } = options;
  const hostId = store.hostId();
  const saved = options.fresh ? undefined : store.load().account;
  const state = randomBytes(32).toString("base64url");
  const nonce = randomBytes(32).toString("base64url");
  const verifier = randomBytes(64).toString("base64url");

  // The listener is up before the browser opens. It is on this machine only, by address and not by the name localhost.
  let answer: (result: URLSearchParams) => void = () => {};
  const answered = new Promise<URLSearchParams>((resolve) => {
    answer = resolve;
  });
  const server = createServer((req, res) => {
    const target = new URL(req.url ?? "/", "http://127.0.0.1");
    if (target.pathname !== CALLBACK_PATH) {
      res.writeHead(404).end();
      return;
    }
    res
      .writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" })
      .end(
        `<html><body style="font-family:sans-serif"><p>${APP_NAME}: you can close this tab and go back to the terminal.</p></body></html>`,
      );
    answer(target.searchParams);
  });
  let port = 0;
  for (const candidate of options.ports ?? CALLBACK_PORTS) {
    const free = await new Promise<boolean>((resolve) => {
      server.once("error", () => resolve(false));
      server.listen(candidate, "127.0.0.1", () => resolve(true));
    });
    if (free) {
      port = (server.address() as { port: number }).port;
      break;
    }
  }
  if (!port)
    throw new PlanError(
      `None of the ports ${CALLBACK_PORTS.join(", ")} is free for the sign-in. Stop what uses them and try again.`,
    );
  const redirectUri = `http://127.0.0.1:${port}${CALLBACK_PATH}`;

  const query = new URLSearchParams({
    client_id: saved?.client_id ?? REGISTRATION_CLIENT,
    response_type: "code",
    redirect_uri: redirectUri,
    scope: SCOPES,
    resource: RESOURCE,
    ext_agent_host_id: hostId,
    state,
    nonce,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
  });
  if (!saved) query.set("agent_name_hint", APP_NAME);
  // Says which account is meant. It proves nothing.
  else if (store.load().tokens?.id_token) query.set("id_token_hint", store.load().tokens?.id_token as string);
  const url = `${endpoints.authorize}?${query}`;

  let result: URLSearchParams | undefined;
  try {
    say(`${APP_NAME} will receive your ChatGPT name, email and an account id, to show who is signed in,`);
    say(`and keeps them with the sign-in in ${store.path} on this computer only.\n`);
    say("Continue with ChatGPT in your browser. If it does not open, visit:\n");
    say(`${url}\n`);
    openBrowser(url);
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), options.timeoutMs ?? 300_000);
    });
    result = await Promise.race([answered, late]);
    clearTimeout(timer);
  } finally {
    server.close();
    server.closeAllConnections();
  }

  if (!result) throw new PlanError(`No answer came back from the browser in time. Run the login again.`);
  const refused = result.get("error");
  if (refused) {
    throw new PlanError(
      refused === "access_denied"
        ? "The sign-in was declined in the browser."
        : `The sign-in failed: ${refused.slice(0, 80)}`,
    );
  }
  const given = Buffer.from(result.get("state") ?? "");
  if (given.length !== state.length || !timingSafeEqual(given, Buffer.from(state)) || !result.get("code")) {
    throw new PlanError("The answer from the browser does not belong to this sign-in attempt. Nothing was saved.");
  }
  const issued = result.get("client_id");
  if (!saved && (!issued || issued === REGISTRATION_CLIENT)) {
    throw new PlanError("The registration did not complete: no client was issued. Nothing was saved.");
  }
  if (saved && issued && issued !== saved.client_id) {
    throw new PlanError(`The browser answered for a different registration. Run: ${LOGIN_COMMAND} --new`);
  }
  const clientId = saved?.client_id ?? (issued as string);

  const [status, body] = await postForm(endpoints.token, {
    grant_type: "authorization_code",
    client_id: clientId,
    code: result.get("code") as string,
    code_verifier: verifier,
    redirect_uri: redirectUri,
    resource: RESOURCE,
  });
  if (status !== 200 || !body.access_token || !body.id_token) {
    throw new PlanError(
      `The sign-in could not be completed (HTTP ${status} ${errorCode(body).slice(0, 60)}). Run the login again.`,
    );
  }
  const claims = await verifiedIdentity(body.id_token, clientId, nonce, endpoints);
  const scopes = [
    ...new Set(
      String(body.scope ?? "")
        .split(" ")
        .filter(Boolean),
    ),
  ].sort();
  const record = store.load();
  record.host_id = hostId;
  record.account = { client_id: clientId, sub: claims.sub, email: claims.email, issuer: endpoints.issuer };
  record.tokens = {
    access_token: body.access_token,
    refresh_token: body.refresh_token,
    id_token: body.id_token,
    expires_at: Date.now() + Number(body.expires_in ?? 3600) * 1000,
    earliest_refresh_at: body.earliest_refresh_at,
    scopes,
  };
  store.save(record);
  return {
    email: claims.email,
    planUsage: scopes.includes(PLAN_SCOPE) && Boolean(body.refresh_token),
    registered: !saved,
  };
}

/** Revokes the sign-in at OpenAI and forgets the tokens. The registration is kept for the next login. */
export async function logout(store = new Store(), endpoints = OPENAI): Promise<boolean> {
  return store.locked(async () => {
    const record = store.load();
    const { tokens, account } = record;
    record.tokens = undefined;
    let confirmed = false;
    if (tokens?.refresh_token && account?.client_id) {
      try {
        const [status, discovery] = await getJson(endpoints.discovery);
        if (status === 200 && discovery.revocation_endpoint) {
          const fields = {
            token: tokens.refresh_token,
            token_type_hint: "refresh_token",
            client_id: account.client_id,
          };
          confirmed = (await postForm(discovery.revocation_endpoint, fields))[0] === 200;
        }
      } catch {
        // Forgotten here whatever OpenAI answers.
      }
    }
    store.save(record);
    return confirmed;
  });
}

/** A valid access token for plan usage, renewed when it is about to end. */
export async function accessToken(store = new Store(), endpoints = OPENAI, force = false): Promise<string> {
  return store.locked(async () => {
    const record = store.load();
    const { tokens, account } = record;
    if (!tokens?.access_token || !account?.client_id) {
      throw new NotSignedIn(`Not signed in with ChatGPT. Run: ${LOGIN_COMMAND}`);
    }
    if (!tokens.scopes.includes(PLAN_SCOPE)) {
      throw new NotSignedIn(
        "ChatGPT plan use is not enabled for this sign-in. Run the login again and allow it, or use an API key.",
      );
    }
    const now = Date.now();
    const fresh = now < tokens.expires_at - REFRESH_MARGIN_MS;
    const tooEarly = now < Number(tokens.earliest_refresh_at ?? 0) * 1000 && now < tokens.expires_at;
    if ((fresh && !force) || tooEarly) return tokens.access_token;
    if (!tokens.refresh_token) throw new NotSignedIn(`The ChatGPT sign-in has expired. Run: ${LOGIN_COMMAND}`);
    const [status, body] = await postForm(endpoints.token, {
      grant_type: "refresh_token",
      client_id: account.client_id,
      refresh_token: tokens.refresh_token,
      resource: RESOURCE,
    });
    if (status === 200 && body.access_token) {
      // The values change together and the refresh token is used up: saved before anything else happens.
      record.tokens = {
        ...tokens,
        access_token: body.access_token,
        refresh_token: body.refresh_token ?? tokens.refresh_token,
        id_token: body.id_token ?? tokens.id_token,
        expires_at: Date.now() + Number(body.expires_in ?? 3600) * 1000,
        earliest_refresh_at: body.earliest_refresh_at,
        scopes: body.scope ? [...new Set(String(body.scope).split(" "))].sort() : tokens.scopes,
      };
      store.save(record);
      if (!record.tokens.scopes.includes(PLAN_SCOPE)) {
        throw new NotSignedIn("ChatGPT plan use is not enabled for this sign-in any more. Run the login again.");
      }
      return record.tokens.access_token;
    }
    if (SIGN_IN_AGAIN.has(errorCode(body))) {
      record.tokens = undefined;
      store.save(record);
      throw new NotSignedIn(`The ChatGPT sign-in is no longer valid. Run: ${LOGIN_COMMAND}`);
    }
    throw new PlanError(
      `The ChatGPT sign-in could not be renewed just now (HTTP ${status}). Try again in a moment.`,
      "",
      status,
    );
  });
}

/** The models this account may use on its plan, as the service lists them. */
export async function models(store = new Store(), endpoints = OPENAI): Promise<string[]> {
  const [status, body] = await getJson(`${endpoints.api}/models`, await accessToken(store, endpoints));
  if (status !== 200) {
    throw new PlanError(
      `The list of models could not be read (HTTP ${status} ${errorCode(body).slice(0, 60)}).`,
      "",
      status,
    );
  }
  const entries: Json[] = body.models ?? body.data ?? [];
  return entries
    .filter((entry) => entry && (entry.visibility ?? "list") === "list" && (entry.slug || entry.id))
    .map((entry) => String(entry.slug ?? entry.id));
}

/**
 * The model to use when none was chosen: the newest middle tier, not the first one listed. The list starts with the
 * flagship, which draws on a plan several times faster, and this is somebody's own allowance.
 */
export function defaultModel(available: string[]): string {
  for (const tier of ["-sol", "-terra"]) {
    const match = available.find((name) => name.endsWith(tier));
    if (match) return match;
  }
  if (!available[0]) throw new PlanError("This ChatGPT account lists no model for plan usage. Set CHATGPT_MODEL.");
  return available[0];
}

/** CHATGPT_MODEL, or the model chosen at the first use and kept with the sign-in. */
export async function chosenModel(store = new Store(), endpoints = OPENAI, wanted?: string): Promise<string> {
  if (wanted) return wanted;
  const saved = store.load().model;
  if (saved) return saved;
  const model = defaultModel(await models(store, endpoints));
  await store.locked(async () => store.save({ ...store.load(), model }));
  return model;
}
