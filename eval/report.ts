import { readdirSync, readFileSync } from "node:fs";
import { type Recording, replay } from "./recording.ts";
import { total } from "./score.ts";
import { TASKS } from "./tasks.ts";

/** Replays the recordings and prints the scores. No model, no key. */
const folder = new URL(".", import.meta.url);
const only = process.argv[2] ?? "";
for (const name of readdirSync(folder).filter((f) => /^blind_run_.*\.json$/.test(f) && f.includes(only))) {
  const recording = JSON.parse(readFileSync(new URL(name, folder), "utf8")) as Recording;
  const scores = await replay(recording);
  const shared = new Set(TASKS.filter((task) => task.shared).map((task) => task.id));
  console.log(`\n${name}: ${recording.model}, ${recording.tools} tools, ${recording.split} questions`);
  console.log(JSON.stringify({ all: total(scores), shared: total(scores.filter((s) => shared.has(s.id))) }));
  for (const score of scores.filter((s) => !s.complete || s.first_call_right === false)) {
    const first = score.first_call_right === false ? "another tool first" : "";
    console.log(`  ${score.id}: ${[...score.problems, first].filter(Boolean).join("; ")}`);
  }
}
