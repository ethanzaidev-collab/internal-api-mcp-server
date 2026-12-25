import { spawnSync } from "node:child_process";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { expect, test } from "vitest";
import { ANA } from "./support/harness.ts";

const command = { command: process.execPath, args: ["--import", "tsx", "src/stdio.ts"] };
const env = (person: string) => ({ PATH: process.env.PATH ?? "", BRINDLECASK_USER: person });

test.each([
  ["auto", true, "2026-07-28"],
  ["auto", false, "2026-07-28"],
  ["legacy", true, "2025-11-25"],
  ["legacy", false, "2025-11-25"],
] as const)("protocol %s, forms %s", async (mode, forms, version) => {
  const client = new Client(
    { name: "desktop", version: "0" },
    { versionNegotiation: { mode }, capabilities: forms ? { elicitation: { form: {} } } : {} },
  );
  if (forms) client.setRequestHandler("elicitation/create", () => ({ action: "accept", content: { confirm: true } }));
  await client.connect(new StdioClientTransport({ ...command, env: env(ANA), stderr: "ignore" }));
  try {
    expect(client.getNegotiatedProtocolVersion()).toBe(version);
    const orders = await client.callTool({ name: "list_orders", arguments: {} });
    expect(orders.structuredContent).toMatchObject({ total: 157 });
    const args = { order_id: "SO-1042", percent: 5, reason: "Late" };
    const credit = await client.callTool({ name: "issue_order_credit", arguments: args });
    // Without forms and without an approval page there is no way to a yes, and the change stays undone.
    expect(credit.structuredContent).toMatchObject({ status: forms ? "done" : "pending" });
    expect(credit.structuredContent).not.toHaveProperty("approval_url");
  } finally {
    await client.close();
  }
});

test("it does not start for somebody the policy does not know", () => {
  for (const person of ["", "nobody@brindlecask.example"]) {
    const { status, stdout, stderr } = spawnSync(command.command, command.args, { env: env(person), encoding: "utf8" });
    expect([status, stdout]).toEqual([1, ""]);
    expect(stderr).toContain("BRINDLECASK_USER");
  }
});
