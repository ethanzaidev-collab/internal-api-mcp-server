import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";

/** Writes .env from .env.example and fills in the secrets. An existing .env is left alone. */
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
