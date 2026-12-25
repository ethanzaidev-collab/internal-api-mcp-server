import * as fc from "fast-check";
import { expect, test } from "vitest";
import { Signer } from "../src/shared/signer.ts";
import { ANA, ask, FIONA, refusal, useStack } from "./support/harness.ts";

const context = useStack();
const KEY = "k".repeat(32);
const signer = new Signer(KEY);
const REFUSED = "not valid or has expired";

test("a signed value comes back as it was, on any instance with the same key", () => {
  fc.assert(
    fc.property(fc.string(), fc.jsonValue(), (purpose, value) => {
      expect(new Signer(KEY).open(purpose, signer.sign(purpose, value, 1000))).toEqual(
        JSON.parse(JSON.stringify(value)),
      );
    }),
  );
});

test("changing any character makes it worthless", () => {
  const token = signer.sign("page", { status: "open" }, 1000);
  for (let i = 0; i < token.length; i++) {
    for (const char of ["A", "z", "-", "."]) {
      if (token[i] === char) continue;
      expect(signer.open("page", token.slice(0, i) + char + token.slice(i + 1)), `position ${i}`).toBeNull();
    }
  }
});

test("arbitrary text is refused, never a crash", () => {
  fc.assert(
    fc.property(fc.string({ unit: "binary" }), (text) => {
      expect(signer.open("page", text)).toBeNull();
    }),
  );
});

test("it is good for one purpose, one key and its lifetime", () => {
  let time = 1_000_000;
  const clocked = new Signer(KEY, () => time);
  const token = clocked.sign("page list_orders ana", 1, 1000);
  for (const purpose of ["page list_orders sam", "page find_customers ana", "page list_orders an", ""]) {
    expect(clocked.open(purpose, token)).toBeNull();
  }
  expect(new Signer("x".repeat(32), () => time).open("page list_orders ana", token)).toBeNull();
  time += 999;
  expect(clocked.open("page list_orders ana", token)).toBe(1);
  time += 1;
  expect(clocked.open("page list_orders ana", token)).toBeNull();
});

test("a short signing key is refused at start", () => {
  expect(() => new Signer("short")).toThrow("32");
});

test("a page handle is of no use to another person or another tool", async () => {
  const [fiona, ana] = [await context.signIn(FIONA), await context.signIn(ANA)];
  const { next_page_handle } = await ask(fiona, "list_orders");
  expect(await refusal(ana, "list_orders", { page_handle: next_page_handle })).toContain(REFUSED);
  expect(await refusal(fiona, "find_customers", { page_handle: next_page_handle })).toContain(REFUSED);
});

test("an incomplete result says so, and the last page does not offer another", async () => {
  const session = await context.signIn(ANA);
  const first = await ask(session, "find_customers", { region: "North" });
  expect(first).toMatchObject({ total: 20, complete: true });
  expect(first).not.toHaveProperty("next_page_handle");
  let page = await ask(session, "list_orders");
  expect(page).toMatchObject({ total: 157, complete: false });
  expect(page.notice).toContain("1 to 25 of 157");
  while (page.next_page_handle) page = await ask(session, "list_orders", { page_handle: page.next_page_handle });
  expect(page.orders).toHaveLength(7);
  // The last page is the end of the list but not the whole of it.
  expect(page.complete).toBe(false);
});

test("a handle together with other filters is explained, not silently half-applied", async () => {
  const session = await context.signIn(ANA);
  const { next_page_handle } = await ask(session, "list_orders");
  const both = await refusal(session, "list_orders", { page_handle: next_page_handle, status: "open" });
  expect(both).toContain("Send page_handle on its own");
});
