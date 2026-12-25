import { createHash } from "node:crypto";
import { expect, test } from "vitest";
import { FIONA, useStack } from "./support/harness.ts";

const context = useStack();

/**
 * What a model is told about each tool. A changed name, description or schema changes how models behave, so it has
 * to be a decision: update the digest on purpose, in the commit that explains why.
 */
const PINNED: Record<string, string> = { find_customers: "cb37baaaac490ad7", list_orders: "cc03f63266be9103" };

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
    expect(tool.annotations).toMatchObject({ readOnlyHint: true });
    for (const [name, property] of Object.entries(tool.inputSchema.properties ?? {})) {
      const { description, enum: values } = property as { description?: string; enum?: string[] };
      expect(description ?? values, `${tool.name}.${name}`).toBeTruthy();
    }
  }
});
