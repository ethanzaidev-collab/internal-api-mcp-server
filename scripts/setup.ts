import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { makeCertificates } from "./certificates.ts";

/**
 * Writes .env from .env.example and fills in the secrets. An existing .env is left alone. With --tls it also makes
 * certificates for HTTPS on this machine, in certs/.
 */
if (process.argv.includes("--tls")) {
  if (existsSync("certs/server.pem"))
    console.log("certs/ exists already. Delete it first if you want new certificates.");
  else {
    const { ca } = makeCertificates("certs");
    console.log(`Wrote certs/. Programs on this machine trust them with NODE_EXTRA_CA_CERTS=${ca}`);
    console.log("Next: docker compose -f compose.yaml -f compose.tls.yaml up --build");
  }
}
if (existsSync(".env")) {
  console.log(".env exists already. Delete it first if you want new secrets.");
} else {
  const secret = () => randomBytes(32).toString("base64url");
  const text = readFileSync(".env.example", "utf8").replace(
    /^(\w+)=<generated>$/gm,
    (_, name) => `${name}=${secret()}`,
  );
  writeFileSync(".env", text, { mode: 0o600 });
  console.log("Wrote .env with new secrets. Next: docker compose up --build");
}
