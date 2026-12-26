import {
  Client,
  type ElicitResult,
  type OAuthClientInformationMixed,
  type OAuthClientProvider,
  type OAuthDiscoveryState,
  type OAuthTokens,
  StreamableHTTPClientTransport,
  UnauthorizedError,
} from "@modelcontextprotocol/client";

const CALLBACK = "http://127.0.0.1:8279/callback";

/** Follows redirects and fills in forms the way a person with a browser would, so that sign-in needs no browser. */
export class ScriptedBrowser {
  readonly #cookies = new Map<string, string>();
  /** The Origin header that a browser sends along with a form from the page that is open now. */
  #formOrigin = "null";

  /** What this browser would send as its Cookie header, for requests that a page's script makes. */
  get cookies(): string {
    return [...this.#cookies].map(([name, value]) => `${name}=${value}`).join("; ");
  }

  /** A second browser with the same cookies, as somebody would have who copied them. */
  copy(): ScriptedBrowser {
    const other = new ScriptedBrowser();
    for (const [name, value] of this.#cookies) other.#cookies.set(name, value);
    return other;
  }

  async open(
    url: string | URL,
    form?: Record<string, string> | URLSearchParams,
  ): Promise<{ url: URL; status: number; body: string }> {
    let next = new URL(url);
    let body = form && new URLSearchParams(form);
    for (let hop = 0; hop < 12; hop++) {
      const response = await fetch(next, {
        method: body ? "POST" : "GET",
        body,
        redirect: "manual",
        headers: {
          cookie: this.cookies,
          ...(body && { origin: this.#formOrigin }),
        },
      });
      for (const line of response.headers.getSetCookie()) {
        const [, name = "", value = ""] = /^([^=]+)=([^;]*)/.exec(line) ?? [];
        if (value) this.#cookies.set(name, value);
        else this.#cookies.delete(name);
      }
      const location = response.headers.get("location");
      this.#formOrigin = response.headers.get("referrer-policy") === "no-referrer" ? "null" : next.origin;
      if (!location) return { url: next, status: response.status, body: await response.text() };
      next = new URL(location, next);
      body = undefined;
      // Nothing listens on the callback address: the answer is in the address itself.
      if (next.href.startsWith(CALLBACK)) return { url: next, status: 302, body: "" };
    }
    throw new Error("Too many redirects");
  }
}

export interface SignInOptions {
  person: string;
  password: string;
  /** Scopes to leave ticked on the consent page. */
  allow?: string[];
}

/** The address that the first form on a page is sent to. */
export function formAction(page: { url: URL; status: number; body: string }): URL {
  const path = /<form[^>]* action="(?!\/logout)([^"]+)"/.exec(page.body)?.[1];
  if (!path) throw new Error(`Expected a form, got status ${page.status} at ${page.url}`);
  return new URL(path, page.url);
}

/** Signs in on the login page and answers the consent page. Returns what the client gets back. */
export async function signInAt(
  authorizationUrl: URL,
  { person, password, allow }: SignInOptions,
  browser = new ScriptedBrowser(),
) {
  let page = await browser.open(authorizationUrl);
  if (page.body.includes('name="password"')) {
    page = await browser.open(formAction(page), { login: person, password });
    if (page.status === 401 || page.status === 429) throw new Error("The login service refused the sign-in");
  }
  if (page.body.includes('name="scope"')) {
    // The form repeats the field "scope", which a plain object cannot express.
    const fields = new URLSearchParams({ decision: "allow" });
    const offered = [...page.body.matchAll(/name="scope" value="([^"]+)"/g)].map((match) => match[1] as string);
    for (const scope of allow ?? offered) fields.append("scope", scope);
    page = await browser.open(formAction(page), fields);
  }
  return page.url.searchParams;
}

class MemoryProvider implements OAuthClientProvider {
  readonly redirectUrl = CALLBACK;
  readonly clientMetadata = {
    client_name: "Scripted client",
    redirect_uris: [CALLBACK],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  };
  authorizationUrl?: URL;
  #client?: OAuthClientInformationMixed;
  #tokens?: OAuthTokens;
  #verifier = "";
  #discovery?: OAuthDiscoveryState;

  clientInformation = () => this.#client;
  saveClientInformation = (client: OAuthClientInformationMixed) => {
    this.#client = client;
  };
  tokens = () => this.#tokens;
  saveTokens = (tokens: OAuthTokens) => {
    this.#tokens = tokens;
  };
  codeVerifier = () => this.#verifier;
  saveCodeVerifier = (verifier: string) => {
    this.#verifier = verifier;
  };
  discoveryState = () => this.#discovery;
  saveDiscoveryState = (state: OAuthDiscoveryState) => {
    this.#discovery = state;
  };
  redirectToAuthorization = (url: URL) => {
    this.authorizationUrl = url;
  };
}

/** Plays the person in front of a confirmation form. */
export type FormFiller = (question: string) => ElicitResult | Promise<ElicitResult>;

export interface SessionOptions extends SignInOptions {
  mcpUrl: string;
  /** "auto" speaks the 2026-07-28 revision when the server does. "legacy" opens with the 2025 handshake. */
  protocol?: "auto" | "legacy";
  /** With it, the client tells the server that it can show forms. */
  onForm?: FormFiller;
  /** Plays the person on the pages of another login service than this repository's. */
  signInWith?: (authorizationUrl: URL, browser: ScriptedBrowser) => Promise<URLSearchParams>;
}

export type Session = Awaited<ReturnType<typeof connectAs>>;

/**
 * Connects as one person, starting from nothing but the server's URL: the refusal, the discovery documents,
 * registration, sign-in, consent, the code exchange, and only then the first real request.
 */
export async function connectAs({ mcpUrl, protocol = "auto", onForm, signInWith, ...signIn }: SessionOptions) {
  const provider = new MemoryProvider();
  const browser = new ScriptedBrowser();
  const client = new Client(
    { name: "scripted-client", version: "0.2.0" },
    { versionNegotiation: { mode: protocol }, capabilities: onForm ? { elicitation: { form: {} } } : {} },
  );
  if (onForm) client.setRequestHandler("elicitation/create", ({ params }) => onForm(params.message));

  const authorize = async (transport: StreamableHTTPClientTransport) => {
    if (!provider.authorizationUrl) throw new Error("The client was not sent to sign in");
    const url = provider.authorizationUrl;
    await transport.finishAuth(await (signInWith ? signInWith(url, browser) : signInAt(url, signIn, browser)));
    provider.authorizationUrl = undefined;
  };
  const newTransport = () => new StreamableHTTPClientTransport(new URL(mcpUrl), { authProvider: provider });
  const first = newTransport();
  try {
    await client.connect(first);
    throw new Error("The server let a client in without a token");
  } catch (err) {
    if (!(err instanceof UnauthorizedError)) throw err;
  }
  await authorize(first);
  const transport = newTransport();
  await client.connect(transport);

  return {
    client,
    browser,
    accessToken: () => provider.tokens()?.access_token as string,
    /** Calls a tool. When the server asks for a wider permission, goes back to the person for it and tries again. */
    async call(name: string, args: Record<string, unknown> = {}) {
      try {
        return await client.callTool({ name, arguments: args });
      } catch (err) {
        if (!(err instanceof UnauthorizedError) || !provider.authorizationUrl) throw err;
        await authorize(transport);
        return client.callTool({ name, arguments: args });
      }
    },
  };
}
