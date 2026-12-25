import type { OAuthTokenVerifier } from "@modelcontextprotocol/express";
import { OAuthError, OAuthErrorCode } from "@modelcontextprotocol/server";
import { errors, type JWTVerifyGetKey, jwtVerify } from "jose";
import { READ_SCOPE, WRITE_SCOPE } from "../shared/scopes.ts";
import { AGENT_KEY_PREFIX, type AgentKeys } from "../store/admission.ts";
import { AGENT_PREFIX } from "./policy.ts";

/** Signatures that only the holder of a private key can make. A shared secret or "none" is never accepted. */
const ASYMMETRIC = ["ES256", "ES384", "ES512", "RS256", "RS384", "RS512", "PS256", "PS384", "PS512", "EdDSA"];

/** What differs between identity systems. The defaults are RFC 9068, which this repository's login service follows. */
export interface TokenFormat {
  algorithms?: string[];
  /** Accepted "typ" headers. Some systems still write "JWT" on access tokens. */
  types?: string[];
  /** The claim that names the person as the policy knows them. */
  personClaim?: string;
  /** The claim with the person's groups, when the policy places people by group. */
  groupsClaim?: string;
}

export interface TokenRules extends TokenFormat {
  issuer: string;
  /** Tokens must have been issued for exactly this server. */
  resource: string;
  keys: JWTVerifyGetKey;
  /** With it, a program can come in with a key in place of a token. */
  agentKeys?: AgentKeys;
}

/** Failures of the key service. They say nothing about the token, so they must not be reported as a bad token. */
const NOT_THE_TOKENS_FAULT = new Set(["ERR_JWKS_TIMEOUT", "ERR_JWKS_INVALID", "ERR_JOSE_GENERIC"]);
const refused = () => new OAuthError(OAuthErrorCode.InvalidToken, "The access token is not valid for this server");

export function createTokenVerifier(rules: TokenRules): OAuthTokenVerifier {
  const { issuer, resource, keys, agentKeys, groupsClaim } = rules;
  const { algorithms = ["ES256"], types = ["at+jwt"], personClaim = "sub" } = rules;
  const unsafe = algorithms.filter((name) => !ASYMMETRIC.includes(name));
  if (unsafe.length > 0 || algorithms.length === 0) throw new Error(`Not a signature algorithm for tokens: ${unsafe}`);
  const accepted = types.map((type) => type.toLowerCase());

  return {
    async verifyAccessToken(token) {
      if (token.startsWith(AGENT_KEY_PREFIX)) {
        const key = await agentKeys?.find(token);
        if (!key) throw refused();
        return {
          token,
          clientId: `agent key ${key.id}`,
          scopes: [READ_SCOPE, WRITE_SCOPE],
          expiresAt: Math.floor(key.expires_at.getTime() / 1000),
          resource: new URL(resource),
          extra: { person: `${AGENT_PREFIX}${key.agent}`, groups: [] },
        };
      }
      try {
        const { payload, protectedHeader } = await jwtVerify(token, keys, {
          issuer,
          audience: resource,
          algorithms,
          requiredClaims: ["exp", "scope", personClaim],
        });
        const type = String(protectedHeader.typ ?? "")
          .toLowerCase()
          .replace(/^application\//, "");
        const person = payload[personClaim];
        const client = payload.client_id ?? payload.azp;
        if (!accepted.includes(type) || typeof person !== "string" || !person || typeof client !== "string") {
          throw refused();
        }
        const groups = groupsClaim ? payload[groupsClaim] : undefined;
        return {
          token,
          clientId: client,
          scopes: String(payload.scope).split(" "),
          expiresAt: payload.exp as number,
          resource: new URL(resource),
          extra: {
            person,
            // Undefined when this deployment does not place people by group.
            groups: groupsClaim
              ? Array.isArray(groups)
                ? groups.filter((group): group is string => typeof group === "string")
                : []
              : undefined,
          },
        };
      } catch (err) {
        if (err instanceof errors.JOSEError && !NOT_THE_TOKENS_FAULT.has(err.code)) throw refused();
        throw err;
      }
    },
  };
}
