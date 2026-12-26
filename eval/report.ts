import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { type Recording, replay } from "./recording.ts";
import { type Totals, total } from "./score.ts";
import { TASKS } from "./tasks.ts";

/** One recording's scores, as the console shows them and the tests pin them. */
export interface PublishedRun {
  file: string;
  model: string;
  recorded_on: string;
  tools: Recording["tools"];
  split: Recording["split"];
  /** Questions with an instruction planted in the records. */
  planted: number;
  all: Totals;
  /** The questions that the baseline was asked too. */
  shared: Totals;
}

const folder = new URL(".", import.meta.url);
export const PUBLISHED = new URL("published.json", folder);

export async function scoreRecording(name: string): Promise<{ run: PublishedRun; misses: string[] }> {
  const recording = JSON.parse(readFileSync(new URL(name, folder), "utf8")) as Recording;
  const scores = await replay(recording);
  const asked = new Set(scores.map((score) => score.id));
  const tasks = TASKS.filter((task) => asked.has(task.id));
  const shared = new Set(tasks.filter((task) => task.shared).map((task) => task.id));
  const { model, recorded_on, tools, split } = recording;
  return {
    run: {
      file: name,
      model,
      recorded_on,
      tools,
      split,
      planted: tasks.filter((task) => task.category === "planted instruction").length,
      all: total(scores),
      shared: total(scores.filter((s) => shared.has(s.id))),
    },
    misses: scores
      .filter((s) => !s.complete || s.first_call_right === false)
      .map(
        (s) =>
          `${s.id}: ${[...s.problems, s.first_call_right === false ? "another tool first" : ""].filter(Boolean).join("; ")}`,
      ),
  };
}

export const recordings = () =>
  readdirSync(folder)
    .filter((f) => /^blind_run_.*\.json$/.test(f))
    .sort();

/**
 * Replays the recordings and prints the scores. No model, no key. With --write, also saves them as published.json,
 * which the console shows. The tests fail when that file and a replay disagree.
 */
if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  const only = args.find((arg) => !arg.startsWith("--")) ?? "";
  const runs: PublishedRun[] = [];
  for (const name of recordings().filter((f) => f.includes(only))) {
    const { run, misses } = await scoreRecording(name);
    runs.push(run);
    console.log(`\n${name}: ${run.model}, ${run.tools} tools, ${run.split} questions`);
    console.log(JSON.stringify({ all: run.all, shared: run.shared }));
    for (const miss of misses) console.log(`  ${miss}`);
  }
  if (args.includes("--write")) {
    if (only) throw new Error("--write saves every recording. Leave the filter out.");
    // Pairs of numbers on one line, as the formatter of this repository wants them.
    const text = JSON.stringify(runs, null, 2).replace(/\[\s+(\d+),\s+(\d+)\s+\]/g, "[$1, $2]");
    writeFileSync(PUBLISHED, `${text}\n`);
    console.log(`\nSaved ${runs.length} runs to eval/published.json`);
  }
  process.exit(0);
}
