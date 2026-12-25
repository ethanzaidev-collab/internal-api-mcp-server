import { calculateJwkThumbprint, exportJWK, generateKeyPair, type JWK } from "jose";

/** A new key on every start. Its id comes from the key itself, so nobody mistakes it for the one before. */
export async function newSigningKey(): Promise<JWK> {
  const { privateKey } = await generateKeyPair("ES256", { extractable: true });
  const jwk = await exportJWK(privateKey);
  return { ...jwk, kid: await calculateJwkThumbprint(jwk), alg: "ES256", use: "sig" };
}
