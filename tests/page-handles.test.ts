import * as fc from "fast-check";
import { expect, test } from "vitest";
import { PageHandles } from "../src/mcp/page-handles.ts";
import { ANA, ask, FIONA, SAM, useStack } from "./support/harness.ts";

const context = useStack();
const KEY = "k".repeat(32);
const REFUSED = "not valid or has expired";
const handles = new PageHandles(KEY);

test("a handle gives back what was put in, on any instance with the same key", () => {
  fc.assert(
    fc.property(fc.dictionary(fc.string(), fc.string()), fc.nat(), (query, offset) => {
      const opened = new PageHandles(KEY).open(handles.issue(ANA, "list_orders", query, offset), ANA, "list_orders");
      expect(opened).toMatchObject({ query: JSON.parse(JSON.stringify(query)), offset });
    }),
  );
});

test("changing any character makes it worthless", () => {
  const handle = handles.issue(ANA, "list_orders", { status: "open" }, 25);
  for (let i = 0; i < handle.length; i++) {
    for (const char of ["A", "z", "-", "."]) {
      if (handle[i] === char) continue;
      const changed = handle.slice(0, i) + char + handle.slice(i + 1);
      expect(() => handles.open(changed, ANA, "list_orders"), `position ${i}`).toThrow(REFUSED);
    }
  }
});

test("arbitrary text is refused, never a crash", () => {
  fc.assert(
    fc.property(fc.string({ unit: "binary" }), (text) => {
      expect(() => handles.open(text, ANA, "list_orders")).toThrow(REFUSED);
    }),
  );
});

test("it belongs to one person, one tool, one key and 15 minutes", () => {
  let time = 1_000_000;
  const clocked = new PageHandles(KEY, () => time);
  const handle = clocked.issue(ANA, "list_orders", {}, 25);
  expect(() => clocked.open(handle, SAM, "list_orders")).toThrow(REFUSED);
  expect(() => clocked.open(handle, ANA, "find_customers")).toThrow(REFUSED);
  expect(() => new PageHandles("x".repeat(32), () => time).open(handle, ANA, "list_orders")).toThrow(REFUSED);
  time += 15 * 60_000 - 1;
  expect(clocked.open(handle, ANA, "list_orders").offset).toBe(25);
  time += 1;
  expect(() => clocked.open(handle, ANA, "list_orders")).toThrow(REFUSED);
});

test("a short signing key is refused at start", () => {
  expect(() => new PageHandles("short")).toThrow("32");
});

test("Fiona sees every region, and her handle is of no use to Ana", async () => {
  const { next_page_handle } = await ask(await context.signIn(FIONA), "list_orders");
  const ana = await context.signIn(ANA);
  await expect(ask(ana, "list_orders", { page_handle: next_page_handle })).rejects.toThrow(REFUSED);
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
  const both = ask(session, "list_orders", { page_handle: next_page_handle, status: "open" });
  await expect(both).rejects.toThrow("Send page_handle on its own");
});
