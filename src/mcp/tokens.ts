import type { OAuthTokenVerifier } from "@modelcontextprotocol/express";
import { OAuthError, OAuthErrorCode } from "@modelcontextprotocol/server";
import { errors, type JWTVerifyGetKey, jwtVerify } from "jose";

export interface TokenRules {
  issuer: string;
  /** Tokens must have been issued for exactly this server. */
  resource: string;
  keys: JWTVerifyGetKey;
}

/** Failures of the key service. They say nothing about the token, so they must not be reported as a bad token. */
const NOT_THE_TOKENS_FAULT = new Set(["ERR_JWKS_TIMEOUT", "ERR_JWKS_INVALID", "ERR_JOSE_GENERIC"]);

export function createTokenVerifier({ issuer, resource, keys }: TokenRules): OAuthTokenVerifier {
  return {
    async verifyAccessToken(token) {
      try {
        const { payload } = await jwtVerify(token, keys, {
          issuer,
          audience: resource,
          algorithms: ["ES256"],
          typ: "at+jwt",
          requiredClaims: ["sub", "exp", "client_id", "scope"],
        });
        return {
          token,
          clientId: String(payload.client_id),
          scopes: String(payload.scope).split(" "),
          expiresAt: payload.exp as number,
          resource: new URL(resource),
          extra: { person: payload.sub },
        };
      } catch (err) {
        if (err instanceof errors.JOSEError && !NOT_THE_TOKENS_FAULT.has(err.code)) {
          throw new OAuthError(OAuthErrorCode.InvalidToken, "The access token is not valid for this server");
        }
        throw err;
      }
    },
  };
}
