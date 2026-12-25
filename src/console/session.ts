import type { Request, Response } from "express";
import * as oidc from "openid-client";
import { CONSOLE_CLIENT } from "../login/app.ts";
import type { Signer } from "../shared/signer.ts";

const SESSION_MS = 60 * 60_000;
const SIGN_IN_MS = 10 * 60_000;
const SESSION_COOKIE = "console_session";
const SIGN_IN_COOKIE = "console_sign_in";

export interface SessionOptions {
  issuer: string;
  /** The issuer's address as seen from this process, when that differs. */
  issuerReachableAt?: string;
  clientSecret: string;
  consoleUrl: string;
  signer: Signer;
}

interface SignIn {
  verifier: string;
  state: string;
  nonce: string;
  returnTo: string;
}

function readCookie(req: Request, name: string): string {
  const pair = (req.headers.cookie ?? "").split("; ").find((c) => c.startsWith(`${name}=`));
  return pair?.slice(name.length + 1) ?? "";
}

/** Only pages of the console itself, so that a link cannot use the sign-in to send somebody elsewhere. */
const safeReturn = (path: unknown) =>
  typeof path === "string" && /^\/(actions(\/act_[\w-]{22})?|calls|usage)?$/.test(path) ? path : "/";

/**
 * Sign-in for the console with the company's login service. The session is a signed cookie, so it needs no storage.
 * The protocol work, including the checks on the ID token, is openid-client's.
 */
export function createSessions({ issuer, issuerReachableAt, clientSecret, consoleUrl, signer }: SessionOptions) {
  const secure = consoleUrl.startsWith("https:");
  const cookie = { httpOnly: true, sameSite: "lax", secure, path: "/" } as const;
  let config: Promise<oidc.Configuration> | undefined;

  /** Asked for on first use, so that the console can start before the login service does. */
  const configuration = () => {
    const internalFetch: oidc.CustomFetch = (url, init) =>
      fetch(issuerReachableAt ? url.replace(issuer, issuerReachableAt) : url, init as RequestInit);
    config ??= oidc
      .discovery(
        new URL(issuer),
        CONSOLE_CLIENT,
        { client_secret: clientSecret, id_token_signed_response_alg: "ES256" },
        undefined,
        {
          [oidc.customFetch]: internalFetch,
          ...(issuer.startsWith("http:") && { execute: [oidc.allowInsecureRequests] }),
        },
      )
      .catch((err) => {
        config = undefined;
        throw err;
      });
    return config;
  };

  return {
    /** The signed-in person, or null. */
    person: (req: Request) => signer.open<string>("console session", readCookie(req, SESSION_COOKIE)),

    async begin(req: Request, res: Response) {
      const signIn: SignIn = {
        verifier: oidc.randomPKCECodeVerifier(),
        state: oidc.randomState(),
        nonce: oidc.randomNonce(),
        returnTo: safeReturn(req.query.to),
      };
      const url = oidc.buildAuthorizationUrl(await configuration(), {
        redirect_uri: `${consoleUrl}/callback`,
        scope: "openid",
        state: signIn.state,
        nonce: signIn.nonce,
        code_challenge: await oidc.calculatePKCECodeChallenge(signIn.verifier),
        code_challenge_method: "S256",
        // The login service may still know this browser. After signing out here, it has to ask again.
        ...(req.query.switch && { prompt: "login" }),
      });
      res.cookie(SIGN_IN_COOKIE, signer.sign("console sign-in", signIn, SIGN_IN_MS), { ...cookie, maxAge: SIGN_IN_MS });
      res.redirect(url.href);
    },

    /** Returns where to go next, or null when this answer does not belong to a sign-in started in this browser. */
    async complete(req: Request, res: Response): Promise<string | null> {
      const signIn = signer.open<SignIn>("console sign-in", readCookie(req, SIGN_IN_COOKIE));
      res.clearCookie(SIGN_IN_COOKIE, cookie);
      if (!signIn) return null;
      const tokens = await oidc.authorizationCodeGrant(await configuration(), new URL(req.originalUrl, consoleUrl), {
        pkceCodeVerifier: signIn.verifier,
        expectedState: signIn.state,
        expectedNonce: signIn.nonce,
        idTokenExpected: true,
      });
      const person = tokens.claims()?.sub;
      if (!person) return null;
      res.cookie(SESSION_COOKIE, signer.sign("console session", person, SESSION_MS), { ...cookie, maxAge: SESSION_MS });
      return signIn.returnTo;
    },

    end: (res: Response) => res.clearCookie(SESSION_COOKIE, cookie),
  };
}
