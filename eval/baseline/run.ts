import { randomUUID } from "node:crypto";
import { ROUTES, type Route } from "../../src/company-api/routes.ts";
import baseline from "./tools.json" with { type: "json" };

export const BASELINE_TOOLS = baseline.tools;

export interface ToolReply {
  text: string;
  isError: boolean;
}

/**
 * Does what a FastMCP server made from the OpenAPI document does with a call, so that the comparison runs without
 * Python: the same requests and the same error texts, checked against FastMCP 4.2.11. The one addition is the
 * Idempotency-Key, which is new for every call.
 */
export async function callBaseline(
  companyApi: { url: string; serviceKey: string },
  name: string,
  args: Record<string, unknown>,
): Promise<ToolReply> {
  const route = ROUTES.find((r) => r.operationId === name);
  const tool = BASELINE_TOOLS.find((t) => t.name === name);
  if (!route || !tool) return { text: `Unknown tool: '${name}'`, isError: true };
  const missing = tool.inputSchema.required.filter((field) => args[field] === undefined);
  if (missing.length > 0) return { text: `Missing required arguments: ${missing.join(", ")}`, isError: true };

  const fields = (part: "query" | "body") => Object.keys(route[part]?.shape ?? {}).filter((f) => args[f] !== undefined);
  const url = new URL(
    route.path.replace(/\{(\w+)\}/g, (_, field: string) => encodeURIComponent(String(args[field]))),
    companyApi.url,
  );
  for (const field of fields("query")) {
    for (const value of [args[field]].flat()) url.searchParams.append(field, String(value));
  }
  const response = await fetch(url, {
    method: route.method.toUpperCase(),
    headers: {
      authorization: `Bearer ${companyApi.serviceKey}`,
      ...(route.body && { "content-type": "application/json", "idempotency-key": randomUUID() }),
    },
    body: route.body && JSON.stringify(Object.fromEntries(fields("body").map((field) => [field, args[field]]))),
  });
  const text = await response.text();
  if (response.ok) return { text, isError: false };
  const status = `HTTP error ${response.status}: ${response.statusText}`;
  return { text: `Error calling tool '${name}': ${status} - ${text}`, isError: true };
}

export const isBaselineWrite = (name: string) =>
  (ROUTES.find((r) => r.operationId === name) as Route | undefined)?.method === "post";
