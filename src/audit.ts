import { CallLog } from "./store/call-log.ts";
import { openDatabase } from "./store/database.ts";

/**
 * Checks the call log, or prints it for another system to keep.
 *
 *   DATABASE_URL=... AUDIT_KEY=... npm run log:verify
 *   DATABASE_URL=... AUDIT_KEY=... npm run --silent log:export -- 0 > calls.jsonl
 */
const [, , command, after = "0"] = process.argv;
const { DATABASE_URL, AUDIT_KEY } = process.env;
if (!DATABASE_URL || !AUDIT_KEY || (command !== "verify" && command !== "export")) {
  console.error("Usage: audit.ts <verify | export [after-id]>, with DATABASE_URL and AUDIT_KEY set");
  process.exit(2);
}
const db = await openDatabase(DATABASE_URL);
const log = new CallLog(db, "audit", AUDIT_KEY);
let failed = false;
if (command === "export") {
  for (let from = Number(after); ; ) {
    const { lines, last } = await log.export(from);
    for (const line of lines) console.log(line);
    if (last === from) break;
    from = last;
  }
} else {
  const { records, seals, unsealed, problems } = await log.verify();
  console.log(`${records} records, ${seals} seals, ${unsealed} records not sealed yet`);
  for (const problem of problems) console.log(`PROBLEM: ${problem}`);
  if (problems.length === 0) console.log("Every signature and every seal is intact.");
  failed = problems.length > 0;
}
await db.close();
process.exit(failed ? 1 : 0);
