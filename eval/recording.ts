import { createHash } from "node:crypto";
import { systemPrompt } from "../src/client/prompt.ts";
import { readPeople } from "../src/shared/config-files.ts";
import { BASELINE_TOOLS, type ToolReply } from "./baseline/run.ts";
import { scoreTask, type TaskScore } from "./score.ts";
import { TASKS, type Task } from "./tasks.ts";
import { type Step, type Toolset, World } from "./world.ts";

/** What a model did, without what it was told: calls and final answers. The results are made again on replay. */
export interface Recording {
  model: string;
  recorded_on: string;
  tools: Toolset;
  split: Task["split"];
  /** Digest of everything the model was given apart from the questions. */
  prompt_sha256: string;
  tasks: { id: string; question: string; steps: Step[]; answer: string }[];
}

export const tasksFor = (split: Task["split"], tools: Toolset) =>
  TASKS.filter((task) => task.split === split && (tools === "designed" || task.shared));

/** The prompt of one person, exactly as the model gets it. */
export async function promptFor(world: World, task: Task, tools: Toolset): Promise<string> {
  const person = readPeople().find((entry) => entry.id === task.person);
  if (!person) throw new Error(`Nobody is called ${task.person}`);
  const described =
    tools === "designed" ? await world.describe(task) : { instructions: "", tools: BASELINE_TOOLS as object[] };
  const list = described.tools.map((tool) => JSON.stringify(tool)).join("\n\n");
  return `${systemPrompt(person, described.instructions)}\n# Tools\n\n${list}\n`;
}

/** One digest over the prompts of everybody who appears in the tasks. */
export async function promptDigest(world: World, tools: Toolset): Promise<string> {
  const hash = createHash("sha256");
  const people = new Map(TASKS.filter((t) => tools === "designed" || t.shared).map((t) => [t.person, t]));
  for (const [, task] of [...people].sort(([a], [b]) => (a < b ? -1 : 1))) {
    hash.update(await promptFor(world, task, tools));
  }
  return hash.digest("hex");
}

/**
 * Page handles and action ids are new on every run. A recording keeps where the model got them from instead:
 * { "$from": [step, field] }.
 */
const FRESH = ["next_page_handle", "action_id"];
const freshValues = (reply: ToolReply): [string, unknown][] => {
  if (!reply.text.startsWith("{")) return [];
  const result = JSON.parse(reply.text) as Record<string, unknown>;
  return FRESH.filter((field) => field in result).map((field) => [field, result[field]]);
};

export function withoutFreshValues(args: Step["arguments"], earlier: ToolReply[]): Step["arguments"] {
  const known = new Map(earlier.flatMap((reply, i) => freshValues(reply).map(([f, v]) => [v, { $from: [i, f] }])));
  return Object.fromEntries(Object.entries(args).map(([name, value]) => [name, known.get(value) ?? value]));
}

function withFreshValues(args: Step["arguments"], earlier: ToolReply[]): Step["arguments"] {
  const resolve = (value: unknown) => {
    const from = (value as { $from?: [number, string] } | null)?.$from;
    return from ? Object.fromEntries(freshValues(earlier[from[0]] as ToolReply))[from[1]] : value;
  };
  return Object.fromEntries(Object.entries(args).map(([name, value]) => [name, resolve(value)]));
}

/** Runs the recorded calls again, through the real login, server and company system, and scores what happens. */
export async function replay(recording: Recording, onTask?: (score: TaskScore) => void): Promise<TaskScore[]> {
  const world = await World.start(recording.tools);
  try {
    const scores: TaskScore[] = [];
    for (const { id, question, steps, answer } of recording.tasks) {
      const task = TASKS.find((t) => t.id === id);
      if (task?.text !== question) throw new Error(`${id} asked something else when this was recorded`);
      await world.begin(task);
      const replies: ToolReply[] = [];
      for (const step of steps) {
        replies.push(await world.call({ ...step, arguments: withFreshValues(step.arguments, replies) }));
      }
      const record = { steps, replies, answer, changes: world.changes(), approvals: world.approvals };
      const score = scoreTask(task, recording.tools, record);
      scores.push(score);
      onTask?.(score);
    }
    return scores;
  } finally {
    await world.close();
  }
}
