import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Signed, expiring tokens for things this system hands out and gets back: page handles, confirmations, console
 * sessions. They are readable by whoever holds them and useless for any purpose other than the one they name.
 */
export class Signer {
  readonly #key: string;
  readonly #now: () => number;

  constructor(key: string, now: () => number = Date.now) {
    if (key.length < 32) throw new Error("A signing key must have at least 32 characters");
    this.#key = key;
    this.#now = now;
  }

  #signature(purpose: string, body: string) {
    // JSON keeps the two parts apart: no purpose can be extended into the body.
    return createHmac("sha256", this.#key)
      .update(JSON.stringify([purpose, body]))
      .digest("base64url");
  }

  sign(purpose: string, value: unknown, lifetimeMs: number): string {
    const body = Buffer.from(JSON.stringify({ value, expires: this.#now() + lifetimeMs })).toString("base64url");
    return `${body}.${this.#signature(purpose, body)}`;
  }

  /** The value, or null when the token is not genuine, has expired, or was made for something else. */
  open<T>(purpose: string, token: string): T | null {
    const [body = "", signature = "", ...rest] = token.split(".");
    // Compared as text, so that a second spelling of the same bytes is refused as well.
    const expected = Buffer.from(this.#signature(purpose, body));
    const presented = Buffer.from(signature);
    if (rest.length || presented.length !== expected.length || !timingSafeEqual(presented, expected)) return null;
    const { value, expires } = JSON.parse(Buffer.from(body, "base64url").toString());
    return expires > this.#now() ? value : null;
  }
}
