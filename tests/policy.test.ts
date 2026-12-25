import { mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, test } from "vitest";
import people from "../config/people.json" with { type: "json" };
import policy from "../config/policy.json" with { type: "json" };
import { accessFor, parsePolicy, policyFromFile } from "../src/mcp/policy.ts";
import { ANA } from "./support/harness.ts";

// biome-ignore lint/suspicious/noExplicitAny: these policies are broken on purpose
type Broken = Record<string, any>;
const copy = () => structuredClone(policy) as Broken;
const directory = mkdtempSync(join(tmpdir(), "policy-"));
afterAll(() => rmSync(directory, { recursive: true }));

test("the sample policy is valid and covers exactly the people who can sign in", () => {
  expect(Object.keys(parsePolicy(policy).people).sort()).toEqual(people.map((p) => p.id).sort());
});

test.each<[string, (p: Broken) => void]>([
  ["a role nobody defined", (p) => (p.people[ANA].role = "boss")],
  ["a role name that every object has", (p) => (p.people[ANA].role = "constructor")],
  ["a misspelt region", (p) => (p.people[ANA].regions = ["Nroth"])],
  ["no regions, which could be read as all of them", (p) => (p.people[ANA].regions = [])],
  ["a tool that does not exist", (p) => p.roles.sales.tools.push("drop_tables")],
  ["a hidden field that does not exist", (p) => p.roles.sales.hidden_fields.push("tax_ids")],
  ["a tool that changes something, without the tool that reports on it", (p) => p.roles.support.tools.pop()],
  ["credits for a role that has no limit for them", (p) => (p.roles.sales.max_credit_percent = 0)],
  ["a credit limit for a role that cannot give credits", (p) => (p.roles.support.max_credit_percent = 5)],
  ["a limit above the whole order", (p) => (p.roles.finance.max_credit_percent = 101)],
  ["a misspelt setting", (p) => (p.roles.sales.hiden_fields = [])],
  ["a missing setting", (p) => delete p.roles.sales.hidden_fields],
])("refuses %s", (_, damage) => {
  const broken = copy();
  damage(broken);
  expect(() => parsePolicy(broken)).toThrow();
});

test("a person the policy does not mention has no access", () => {
  const parsed = parsePolicy(policy);
  for (const person of ["", "nobody@brindlecask.example", "ANA@brindlecask.example", "__proto__", "constructor"]) {
    expect(accessFor(parsed, person)).toBeNull();
  }
});

test("an edited file takes effect at once, and a broken one stops everything", () => {
  const path = join(directory, "policy.json");
  const replace = (text: string) => {
    writeFileSync(`${path}.new`, text);
    renameSync(`${path}.new`, path);
  };
  replace(JSON.stringify(policy));
  const current = policyFromFile(path);
  expect(accessFor(current(), ANA)?.regions).toEqual(["North"]);
  const changed = copy();
  delete changed.people[ANA];
  replace(JSON.stringify(changed));
  expect(accessFor(current(), ANA)).toBeNull();
  replace("{");
  expect(() => current()).toThrow();
  expect(() => current()).toThrow();
});
