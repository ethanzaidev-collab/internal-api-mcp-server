import { randomBytes } from "node:crypto";
import type { Request, Response } from "express";
import * as oidc from "openid-client";
import { CONSOLE_CLIENT } from "../login/app.ts";
import type { Signer } from "../shared/signer.ts";
import type { Database } from "../store/database.ts";

const SESSION_MS = 60 * 60_000;
const SIGN_IN_MS = 10 * 60_000;
const SESSION_COOKIE = "console_session";
const SIGN_IN_COOKIE = "console_sign_in";

export interface SessionOptions {
  db: Database;
  /** The claims of the ID token that name the person and their groups. Defaults: "sub", and no groups. */
  personClaim?: string;
  groupsClaim?: string;
  issuer: string;
  /** The issuer's address as seen from this process, when that differs. */
  issuerReachableAt?: string;
  clientSecret: string;
  /** How the login service signs ID tokens. Default: ES256. */
  idTokenAlgorithm?: string;
  /** The console's name at the login service. Default: "console". */
  clientId?: string;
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
  typeof path === "string" &&
  /^\/((actions|approvals)(\/act_[\w-]{22})?|calls|usage|connections|people|agents|measured)?$/.test(path)
    ? path
    : "/";

/**
 * Sign-in for the console with the company's login service. The cookie holds the signed number of a session that is
 * kept in the database, so that signing out, or being suspended, ends it everywhere at once. The protocol work,
 * including the checks on the ID token, is openid-client's.
 */
export function createSessions(options: SessionOptions) {
  const { db, issuer, issuerReachableAt, clientSecret, consoleUrl, signer, personClaim = "sub", groupsClaim } = options;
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
        options.clientId ?? CONSOLE_CLIENT,
        { client_secret: clientSecret, id_token_signed_response_alg: options.idTokenAlgorithm ?? "ES256" },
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
    /** The signed-in person with the groups that the login service reported, or null. */
    async current(req: Request): Promise<{ person: string; groups: string[] } | null> {
      const id = signer.open<string>("console session", readCookie(req, SESSION_COOKIE));
      if (!id) return null;
      const [session] = await db.query<{ person: string; groups: string[] }>(
        "SELECT person, groups FROM console_sessions WHERE id = $1 AND expires_at > now()",
        [id],
      );
      return session ?? null;
    },

    async begin(req: Request, res: Response) {
      const signIn: SignIn = {
        verifier: oidc.randomPKCECodeVerifier(),
        state: oidc.randomState(),
        nonce: oidc.randomNonce(),
        returnTo: safeReturn(req.query.to),
      };
      const url = oidc.buildAuthorizationUrl(await configuration(), {
        redirect_uri: `${consoleUrl}/callback`,
        scope: groupsClaim ? "openid profile email" : "openid",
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
      const claims = tokens.claims() as Record<string, unknown> | undefined;
      const person = claims?.[personClaim];
      if (typeof person !== "string" || !person) return null;
      const reported = groupsClaim ? claims?.[groupsClaim] : undefined;
      const groups = Array.isArray(reported) ? reported.filter((group) => typeof group === "string") : [];
      const id = randomBytes(24).toString("base64url");
      await db.query(
        `INSERT INTO console_sessions (id, person, groups, expires_at)
         VALUES ($1, $2, $3::jsonb, now() + make_interval(secs => $4))`,
        [id, person, JSON.stringify(groups), SESSION_MS / 1000],
      );
      // Sessions that ran out are of no use to anybody.
      void db.queryRelaxed("DELETE FROM console_sessions WHERE expires_at < now()").catch(() => {});
      res.cookie(SESSION_COOKIE, signer.sign("console session", id, SESSION_MS), { ...cookie, maxAge: SESSION_MS });
      return signIn.returnTo;
    },

    async end(req: Request, res: Response) {
      const id = signer.open<string>("console session", readCookie(req, SESSION_COOKIE));
      if (id) await db.query("DELETE FROM console_sessions WHERE id = $1", [id]);
      res.clearCookie(SESSION_COOKIE, cookie);
    },
  };
}
