import { createHash } from "node:crypto";
import { expect, test } from "vitest";
import { FIONA, useStack } from "./support/harness.ts";

const context = useStack();

/**
 * What a model is told about each tool. A changed name, description or schema changes how models behave, so it has
 * to be a decision: update the digest on purpose, in the commit that explains why.
 */
const PINNED: Record<string, string> = {
  find_customers: "caafcfd24fc030da",
  get_customer: "bf00eb66c9d43af1",
  list_orders: "f69c074b84a0e495",
  get_order: "e05fdf7cf03da5f6",
  sales_summary: "01ac156e5a1f9c45",
  add_customer_note: "60ef7b2b8aeca942",
  issue_order_credit: "513ab74bf8238e10",
  check_action: "975592e0ed5e68db",
};

test("the tool definitions are the reviewed ones", async () => {
  const { tools } = await (await context.signIn(FIONA)).client.listTools();
  const digests = tools.map((tool) => [
    tool.name,
    createHash("sha256").update(JSON.stringify(tool)).digest("hex").slice(0, 16),
  ]);
  expect(Object.fromEntries(digests)).toEqual(PINNED);
});

test("every argument is described, and unknown ones are refused", async () => {
  const { tools } = await (await context.signIn(FIONA)).client.listTools();
  for (const tool of tools) {
    expect(tool.inputSchema.additionalProperties).toBe(false);
    expect(tool.annotations?.readOnlyHint).toBe(!["add_customer_note", "issue_order_credit"].includes(tool.name));
    for (const [name, property] of Object.entries(tool.inputSchema.properties ?? {})) {
      const { description, enum: values } = property as { description?: string; enum?: string[] };
      expect(description ?? values, `${tool.name}.${name}`).toBeTruthy();
    }
  }
});
