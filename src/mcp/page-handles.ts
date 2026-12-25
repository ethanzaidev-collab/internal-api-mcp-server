import { createHmac, timingSafeEqual } from "node:crypto";
import { ToolError } from "./errors.ts";

const LIFETIME_MS = 15 * 60_000;

interface Payload {
  person: string;
  tool: string;
  query: unknown;
  offset: number;
  expires: number;
}

/**
 * Handles for the next page of a list. The server keeps nothing between calls: a handle carries the query itself, so
 * any instance that has the key can continue it. It is signed, bound to one person and one tool, and it grants
 * nothing: permissions are checked again on every page.
 */
export class PageHandles {
  readonly #key: string;
  readonly #now: () => number;

  constructor(key: string, now: () => number = Date.now) {
    if (key.length < 32) throw new Error("The handle signing key must have at least 32 characters");
    this.#key = key;
    this.#now = now;
  }

  #sign(body: string) {
    return createHmac("sha256", this.#key).update(`page-handle:${body}`).digest("base64url");
  }

  issue(person: string, tool: string, query: unknown, offset: number): string {
    const payload: Payload = { person, tool, query, offset, expires: this.#now() + LIFETIME_MS };
    const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
    return `${body}.${this.#sign(body)}`;
  }

  /** One message for every kind of wrong handle, so that nobody learns which check it failed. */
  open(handle: string, person: string, tool: string): { query: unknown; offset: number } {
    const [body = "", signature = "", ...rest] = handle.split(".");
    // Compared as text, so that a second spelling of the same bytes is refused as well.
    const expected = Buffer.from(this.#sign(body));
    const presented = Buffer.from(signature);
    const genuine = rest.length === 0 && presented.length === expected.length && timingSafeEqual(presented, expected);
    if (genuine) {
      const payload = JSON.parse(Buffer.from(body, "base64url").toString()) as Payload;
      if (payload.person === person && payload.tool === tool && payload.expires > this.#now()) return payload;
    }
    throw new ToolError(
      `This page_handle is not valid or has expired. Call ${tool} again without page_handle to start from the first page.`,
    );
  }
}
