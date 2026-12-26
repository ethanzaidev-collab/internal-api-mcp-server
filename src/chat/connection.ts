import { randomBytes } from "node:crypto";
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
import { createRemoteJWKSet, jwtVerify } from "jose";
import { READ_SCOPE, WRITE_SCOPE } from "../shared/scopes.ts";
import type { ToolReply, ToolSpec } from "./assistant.ts";

/** What this app is at the login service. Registered once per process and used for every sign-in. */
export interface AppRegistration {
  client?: OAuthClientInformationMixed;
}

/** The server's question to the person, before a change is made. */
export interface Form {
  title: string;
  lines: [label: string, value: string][];
  approveLabel: string;
}

class Provider implements OAuthClientProvider {
  readonly redirectUrl: string;
  readonly clientMetadata;
  readonly #registration: AppRegistration;
  readonly #state = randomBytes(24).toString("base64url");
  authorizationUrl?: URL;
  #tokens?: OAuthTokens;
  #verifier = "";
  #discovery?: OAuthDiscoveryState;

  constructor(redirectUrl: string, registration: AppRegistration) {
    this.redirectUrl = redirectUrl;
    this.#registration = registration;
    this.clientMetadata = {
      client_name: "Brindlecask chat",
      redirect_uris: [redirectUrl],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    };
  }

  state = () => this.#state;
  clientInformation = () => this.#registration.client;
  saveClientInformation = (client: OAuthClientInformationMixed) => {
    this.#registration.client = client;
  };
  tokens = () => this.#tokens;
  saveTokens = (tokens: OAuthTokens) => {
    // A refreshed set of tokens comes without an ID token. Who signed in does not change with it.
    this.#tokens = { ...tokens, id_token: tokens.id_token ?? this.#tokens?.id_token };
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
    // "openid" makes the login service say who signed in. Reading and changing are asked for together, so that the
    // person is not sent away in the middle of a conversation. They can still untick changing on the consent page.
    const scopes = new Set((url.searchParams.get("scope") ?? "").split(" ").filter(Boolean));
    for (const scope of ["openid", READ_SCOPE, WRITE_SCOPE]) scopes.add(scope);
    url.searchParams.set("scope", [...scopes].join(" "));
    // Always the login page, also for somebody who is still signed in there: this is how one switches accounts.
    url.searchParams.set("prompt", "login");
    this.authorizationUrl = url;
  };
}

const ID_TOKEN_ALGORITHMS = ["ES256", "ES384", "RS256", "PS256", "EdDSA"];

export interface ConnectionOptions {
  mcpUrl: string;
  /** This app's own address, where the login service sends people back to. */
  appUrl: string;
  registration: AppRegistration;
  /** The claim of the ID token that names the person. Default: "sub". */
  personClaim?: string;
  /** Shows the form to the person and waits for their answer. True is a yes. */
  onForm: (form: Form) => Promise<boolean>;
}

/**
 * One person's connection to the MCP server, from a browser: the sign-in happens on the login service's own page,
 * and this app gets a token for the MCP server and an ID token that says who signed in. It never sees a password.
 */
export class Connection {
  readonly #options: ConnectionOptions;
  readonly #provider: Provider;
  readonly #client: Client;
  #transport: StreamableHTTPClientTransport;
  person?: { id: string; name: string };
  tools: (ToolSpec & { changes: boolean })[] = [];
  instructions = "";

  constructor(options: ConnectionOptions) {
    this.#options = options;
    this.#provider = new Provider(`${options.appUrl}/callback`, options.registration);
    this.#client = new Client(
      { name: "brindlecask-chat", version: "0.3.0" },
      // "auto" speaks the 2026-07-28 revision when the server does. Only there can a form travel without a session.
      { versionNegotiation: { mode: "auto" }, capabilities: { elicitation: { form: {} } } },
    );
    this.#client.setRequestHandler("elicitation/create", async ({ params }): Promise<ElicitResult> => {
      const [title = "", ...rest] = params.message.split("\n");
      const schema = "requestedSchema" in params ? params.requestedSchema : undefined;
      const label = (schema?.properties?.confirm as { title?: string } | undefined)?.title;
      const yes = await options.onForm({
        title,
        lines: rest.map((line) => {
          const at = line.indexOf(": ");
          return at < 0 ? ["", line] : [line.slice(0, at), line.slice(at + 2)];
        }),
        approveLabel: label ?? "Yes, do it",
      });
      return yes ? { action: "accept", content: { confirm: true } } : { action: "decline" };
    });
    this.#transport = this.#newTransport();
  }

  /** The last request that carried the person's answer to a form, exactly as it went out. */
  #answered?: { input: string | URL; init: RequestInit };

  #newTransport = () =>
    new StreamableHTTPClientTransport(new URL(this.#options.mcpUrl), {
      authProvider: this.#provider,
      fetch: (input, init) => {
        if (init?.method === "POST" && typeof init.body === "string" && init.body.includes('"inputResponses"')) {
          this.#answered = { input, init };
        }
        return fetch(input, init);
      },
    });

  /** Hands out the answered request of the call that just finished, for sending it again later. */
  takeAnswered() {
    const answered = this.#answered;
    this.#answered = undefined;
    return answered;
  }

  /**
   * Sends an answered request once more, byte for byte: what a client does that never saw the reply. The server has
   * to return the result of the first time, and change nothing.
   */
  async resend({ input, init }: { input: string | URL; init: RequestInit }): Promise<ToolReply> {
    const response = await fetch(input, init);
    const text = await response.text();
    // The reply is one JSON message, bare or as the only event of a stream.
    const line = text.startsWith("{") ? text : (text.split("\n").findLast((l) => l.startsWith("data:")) ?? "").slice(5);
    try {
      const { result, error } = JSON.parse(line);
      if (!result) return { text: error?.message ?? `The server answered ${response.status}`, isError: true };
      const parts = (result.content ?? []) as { text?: string }[];
      return {
        text: parts.map((part) => part.text ?? "").join("\n"),
        isError: result.isError === true,
        data: result.structuredContent,
      };
    } catch {
      return { text: `The server answered ${response.status}`, isError: true };
    }
  }

  /** Where to send the browser so that the person can sign in. */
  async begin(): Promise<URL> {
    try {
      await this.#client.connect(this.#transport);
    } catch (err) {
      if (!(err instanceof UnauthorizedError)) throw err;
    }
    if (!this.#provider.authorizationUrl) throw new Error("The MCP server did not ask for a sign-in");
    return this.#provider.authorizationUrl;
  }

  /** Called with what the login service sent the browser back with. */
  async complete(answer: URLSearchParams): Promise<void> {
    if (answer.get("state") !== this.#provider.state()) throw new Error("This answer belongs to another sign-in");
    if (answer.get("error")) throw new Error(`The login service answered: ${answer.get("error")}`);
    await this.#transport.finishAuth(answer);
    this.person = await this.#whoSignedIn();
    this.#transport = this.#newTransport();
    await this.#client.connect(this.#transport);
    const { tools } = await this.#client.listTools();
    this.tools = tools.map(({ name, description = "", inputSchema, annotations }) => ({
      name,
      description,
      inputSchema,
      changes: annotations?.readOnlyHint !== true,
    }));
    this.instructions = this.#client.getInstructions() ?? "";
  }

  /** Reads the ID token, after checking that the login service signed it for this app. */
  async #whoSignedIn() {
    const idToken = this.#provider.tokens()?.id_token;
    const metadata = this.#provider.discoveryState()?.authorizationServerMetadata as
      | { issuer: string; jwks_uri?: string }
      | undefined;
    const clientId = this.#provider.clientInformation()?.client_id;
    if (!idToken || !metadata?.jwks_uri || !clientId) throw new Error("The login service did not say who signed in");
    const { payload } = await jwtVerify(idToken, createRemoteJWKSet(new URL(metadata.jwks_uri)), {
      issuer: metadata.issuer,
      audience: clientId,
      algorithms: ID_TOKEN_ALGORITHMS,
    });
    const id = payload[this.#options.personClaim ?? "sub"];
    if (typeof id !== "string" || !id) throw new Error("The ID token does not name the person");
    return { id, name: typeof payload.name === "string" && payload.name ? payload.name : id };
  }

  /** The same text that the blind test gave its model: the content parts joined, and whether it is an error. */
  async call(name: string, input: Record<string, unknown>): Promise<ToolReply> {
    try {
      const result = await this.#client.callTool({ name, arguments: input });
      const text = (result.content as { type: string; text?: string }[]).map((part) => part.text ?? "").join("\n");
      return { text, isError: result.isError === true, data: result.structuredContent as Record<string, unknown> };
    } catch (err) {
      if (err instanceof UnauthorizedError) {
        // The token does not cover this, or was taken away. Signing in again is the person's step, not the model's.
        return {
          text: "The person's sign-in does not allow this. They have to sign in again and allow it.",
          isError: true,
        };
      }
      // A tool that is not on this person's list is an error of the protocol, not of a tool.
      return { text: (err as Error).message, isError: true };
    }
  }

  async close() {
    await this.#client.close().catch(() => {});
  }
}
