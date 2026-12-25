import { createHash, timingSafeEqual } from "node:crypto";

/** Compares two secrets without revealing through timing where they differ. */
export function sameSecret(a: string, b: string): boolean {
  const digest = (value: string) => createHash("sha256").update(value).digest();
  return timingSafeEqual(digest(a), digest(b));
}
