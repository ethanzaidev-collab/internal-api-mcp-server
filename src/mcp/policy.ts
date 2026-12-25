import { readFileSync, statSync } from "node:fs";
import * as z from "zod";
import { REGIONS, type Region } from "../company-api/types.ts";

export const TOOL_NAMES = ["find_customers", "list_orders"] as const;
export type ToolName = (typeof TOOL_NAMES)[number];

/** Fields that a role can be kept from seeing. A name that is not in this list is a mistake in the policy file. */
export const PROTECTED_FIELDS = ["tax_id", "bank_account", "credit_limit"] as const;
export type ProtectedField = (typeof PROTECTED_FIELDS)[number];

const policySchema = z
  .strictObject({
    roles: z.record(
      z.string(),
      z.strictObject({
        title: z.string(),
        tools: z.array(z.enum(TOOL_NAMES)),
        hidden_fields: z.array(z.enum(PROTECTED_FIELDS)),
      }),
    ),
    people: z.record(z.string(), z.strictObject({ role: z.string(), regions: z.array(z.enum(REGIONS)).min(1) })),
  })
  .superRefine((policy, ctx) => {
    for (const [person, { role }] of Object.entries(policy.people)) {
      if (!Object.hasOwn(policy.roles, role)) {
        ctx.addIssue({ code: "custom", path: ["people", person, "role"], message: `No such role: ${role}` });
      }
    }
  });
export type Policy = z.infer<typeof policySchema>;

/** What one person may do and see, looked up again for every request. */
export interface Access {
  person: string;
  role: string;
  regions: readonly Region[];
  tools: ReadonlySet<ToolName>;
  hidden: ReadonlySet<ProtectedField>;
}

export const parsePolicy = (value: unknown): Policy => policySchema.parse(value);

/** Null for a person the policy does not mention: signing in proves who somebody is, not that they may come in. */
export function accessFor(policy: Policy, person: string): Access | null {
  const entry = Object.hasOwn(policy.people, person) ? policy.people[person] : undefined;
  const role = entry && policy.roles[entry.role];
  if (!entry || !role) return null;
  return {
    person,
    role: entry.role,
    regions: entry.regions,
    tools: new Set(role.tools),
    hidden: new Set(role.hidden_fields),
  };
}

/**
 * Reads the policy file and reads it again when it changes, so that access taken away is gone on the next request.
 * A file that cannot be read or does not make sense is an error, never a reason to go on with the old rules.
 */
export function policyFromFile(path: string | URL): () => Policy {
  let loaded: { version: string; policy: Policy } | undefined;
  return () => {
    const { mtimeMs, size, ino } = statSync(path);
    const version = `${ino}:${size}:${mtimeMs}`;
    if (loaded?.version !== version) {
      loaded = { version, policy: parsePolicy(JSON.parse(readFileSync(path, "utf8"))) };
    }
    return loaded.policy;
  };
}
