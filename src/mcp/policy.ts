import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import * as z from "zod";
import { REGIONS, type Region } from "../company-api/types.ts";
import type { CallLog } from "../store/call-log.ts";

export const TOOL_NAMES = [
  "find_customers",
  "get_customer",
  "list_orders",
  "get_order",
  "sales_summary",
  "add_customer_note",
  "issue_order_credit",
  "check_action",
] as const;
export type ToolName = (typeof TOOL_NAMES)[number];
export const WRITE_TOOLS: readonly ToolName[] = ["add_customer_note", "issue_order_credit"];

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
        /** The most that may be credited on one order, all its credits together. */
        max_credit_percent: z.int().min(0).max(100),
        sees_call_log: z.boolean(),
      }),
    ),
    people: z.record(z.string(), z.strictObject({ role: z.string(), regions: z.array(z.enum(REGIONS)) })),
    /**
     * For people whom the company's identity system places: a group there gives a role and regions here. Somebody
     * listed under people is not looked up here.
     */
    groups: z.record(z.string(), z.strictObject({ role: z.string(), regions: z.array(z.enum(REGIONS)) })).default({}),
    /**
     * Programs that work without a person in front of them. They sign in with a key, and whatever they want to
     * change waits for a person's approval.
     */
    agents: z
      .record(
        z.string().regex(/^[a-z][a-z0-9-]{1,30}$/),
        z.strictObject({ role: z.string(), regions: z.array(z.enum(REGIONS)), owner: z.string() }),
      )
      .default({}),
  })
  .superRefine((policy, ctx) => {
    const problem = (path: string[], message: string) => ctx.addIssue({ code: "custom", path, message });
    for (const section of ["people", "groups", "agents"] as const) {
      for (const [name, { role, regions }] of Object.entries(policy[section])) {
        const entry = Object.hasOwn(policy.roles, role) ? policy.roles[role] : undefined;
        if (!entry) problem([section, name, "role"], `No such role: ${role}`);
        // No regions could be taken for "no limit", so it is only accepted where there is nothing to limit.
        else if (!regions.length && entry.tools.length) problem([section, name, "regions"], "Name at least one region");
      }
    }
    for (const [name, { owner }] of Object.entries(policy.agents)) {
      if (!Object.hasOwn(policy.people, owner)) problem(["agents", name, "owner"], "The owner must be a person");
    }
    for (const [name, role] of Object.entries(policy.roles)) {
      const writes = role.tools.some((tool) => WRITE_TOOLS.includes(tool));
      if (writes !== role.tools.includes("check_action")) {
        problem(["roles", name, "tools"], "check_action goes together with the tools that change something");
      }
      if (role.tools.includes("issue_order_credit") !== role.max_credit_percent > 0) {
        problem(["roles", name, "max_credit_percent"], "Must be above 0 with issue_order_credit, and 0 without it");
      }
    }
  });
export type Policy = z.infer<typeof policySchema>;

/** What one person may do and see, looked up again for every request. */
export const AGENT_PREFIX = "agent:";

export interface Access {
  /** A person's address, or "agent:" and the name of an agent. */
  person: string;
  /** True for a program. Nothing it prepares can be confirmed by itself. */
  isAgent: boolean;
  role: string;
  regions: readonly Region[];
  tools: ReadonlySet<ToolName>;
  hidden: ReadonlySet<ProtectedField>;
  maxCreditPercent: number;
  seesCallLog: boolean;
}

export const parsePolicy = (value: unknown): Policy => policySchema.parse(value);

/** What the groups of the identity system give somebody: the role of the first group that the policy lists. */
function fromGroups(policy: Policy, groups: readonly string[]) {
  const matching = Object.entries(policy.groups).filter(([name]) => groups.includes(name));
  const role = matching[0]?.[1].role;
  if (role === undefined) return undefined;
  // Regions add up over the groups with that role. A group with another role adds nothing.
  const regions = REGIONS.filter((region) =>
    matching.some(([, group]) => group.role === role && group.regions.includes(region)),
  );
  return { role, regions };
}

/**
 * Null for somebody the policy does not place: signing in proves who somebody is, not that they may come in.
 * `groups` are the ones that the identity system reported for this person.
 */
export function accessFor(
  policy: Policy,
  person: string,
  { readOnly = false, groups = [] }: { readOnly?: boolean; groups?: readonly string[] } = {},
): Access | null {
  const isAgent = person.startsWith(AGENT_PREFIX);
  const name = person.slice(AGENT_PREFIX.length);
  const entry = isAgent
    ? Object.hasOwn(policy.agents, name)
      ? policy.agents[name]
      : undefined
    : Object.hasOwn(policy.people, person)
      ? policy.people[person]
      : fromGroups(policy, groups);
  const role = entry && policy.roles[entry.role];
  if (!entry || !role) return null;
  return {
    person,
    isAgent,
    role: entry.role,
    regions: entry.regions,
    tools: new Set(role.tools.filter((tool) => !readOnly || !WRITE_TOOLS.includes(tool))),
    hidden: new Set(role.hidden_fields),
    maxCreditPercent: role.max_credit_percent,
    seesCallLog: role.sees_call_log,
  };
}

/** What differs between two versions of the policy, in names only. */
function differences(before: Policy, after: Policy) {
  const compare = (a: Record<string, unknown>, b: Record<string, unknown>) => ({
    added: Object.keys(b).filter((key) => !Object.hasOwn(a, key)),
    removed: Object.keys(a).filter((key) => !Object.hasOwn(b, key)),
    changed: Object.keys(a).filter((key) => Object.hasOwn(b, key) && JSON.stringify(a[key]) !== JSON.stringify(b[key])),
  });
  const people = compare(before.people, after.people);
  const roles = compare(before.roles, after.roles);
  return {
    people_added: people.added,
    people_removed: people.removed,
    people_changed: people.changed,
    roles_changed: [...roles.added, ...roles.removed, ...roles.changed],
  };
}
const digest = (policy: Policy) => createHash("sha256").update(JSON.stringify(policy)).digest("hex").slice(0, 16);

/**
 * Writes every change of the policy into the call log, with what changed. Who edited the file is not known here:
 * that is in the history of wherever the file is kept.
 */
export function announceChanges(policy: () => Policy, log: Pick<CallLog, "admin">): () => Policy {
  let seen: Policy | undefined;
  return () => {
    const now = policy();
    if (seen && seen !== now && digest(seen) !== digest(now)) {
      const details = { before: digest(seen), after: digest(now), ...differences(seen, now) };
      const by = { person: "policy file", role: "-" };
      void log
        .admin(by, "policy changed", details, `policy ${details.before} ${details.after}`)
        .catch((err) => console.error("policy change not recorded:", err.message));
    }
    seen = now;
    return now;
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
