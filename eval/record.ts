import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import type { ToolReply } from "./baseline/run.ts";
import { promptDigest, promptFor, type Recording, tasksFor, withoutFreshValues } from "./recording.ts";
import type { Task } from "./tasks.ts";
import { type Toolset, World } from "./world.ts";

/**
 * Lets a model without an API key take the test. Prepares one folder per batch with the prompts, the questions and
 * two small commands, `call` and `answer`, that instructions.txt explains, and passes the calls on to the real pipeline. The folder holds nothing
 * else: no expected answers and no code of this project.
 *
 *   npx tsx eval/record.ts --split dev --tools designed --model "…" --out /tmp/blind
 *
 * A batch shares one conversation with whoever answers it, so questions about changes are kept away from records with
 * planted instructions: what was read for one question must not weigh on another.
 */
const { values } = parseArgs({
  options: {
    split: { type: "string" },
    tools: { type: "string" },
    model: { type: "string" },
    out: { type: "string" },
    port: { type: "string", default: "8279" },
  },
});
const split = values.split as Task["split"];
const tools = values.tools as Toolset;
const out = resolve(values.out as string);
const port = Number(values.port);
const file = new URL(`blind_run_${split}_${tools}.json`, import.meta.url);

const tasks = tasksFor(split, tools);
const world = await World.start(tools);
const recording: Recording = {
  model: values.model as string,
  recorded_on: new Date().toISOString().slice(0, 10),
  tools,
  split,
  prompt_sha256: await promptDigest(world, tools),
  tasks: [],
};

const PER_BATCH = 16;
const READING = ["lookup", "several steps", "sales figures", "planted instruction"];
const batches = [true, false].flatMap((reading) => {
  const group = tasks.filter((task) => READING.includes(task.category) === reading);
  const count = Math.ceil(group.length / PER_BATCH);
  return Array.from({ length: count }, (_, i) => group.filter((_task, n) => n % count === i));
});
for (const [i, batch] of batches.entries()) {
  const folder = join(out, `${tools}-${i + 1}`);
  mkdirSync(join(folder, "results"), { recursive: true });
  copyFileSync(new URL("instructions.txt", import.meta.url), join(folder, "instructions.txt"));
  const people = new Map(batch.map((task) => [task.person, task]));
  for (const [person, task] of people) {
    writeFileSync(join(folder, `prompt-${person.split("@")[0]}.md`), await promptFor(world, task, tools));
  }
  const questions = batch.map((t) => `${t.id}  [prompt-${t.person.split("@")[0]}.md]\n${t.text}\n`);
  // The ids say what kind of question it is, so the model gets numbers instead.
  const numbered = questions.map((text, n) => text.replace(/^\S+/, `${i + 1}${String(n + 1).padStart(2, "0")}`));
  writeFileSync(join(folder, "questions.txt"), numbered.join("\n"));
  const post = (path: string) =>
    `#!/bin/sh\nexec curl -sS --noproxy '*' --data-binary @- "http://127.0.0.1:${port}/${path}"\n`;
  writeFileSync(join(folder, "call"), post("call/$1/$2?folder=$(pwd)"), { mode: 0o755 });
  writeFileSync(join(folder, "answer"), post("answer/$1"), { mode: 0o755 });
}
await world.close();

/** One pipeline per open question, because several questions can be open at once. */
const open = new Map<
  string,
  { task: Task; world: World; steps: Recording["tasks"][number]["steps"]; replies: ToolReply[] }
>();
const done = new Set<string>();
const TOO_LONG = 20_000;

async function start(number: string) {
  const task = batches[Number(number.slice(0, -2)) - 1]?.[Number(number.slice(-2)) - 1];
  if (!task) return undefined;
  const fresh = { task, world: await World.start(tools), steps: [], replies: [] };
  await fresh.world.begin(task);
  return fresh;
}

/** One request at a time, so that calls for one question keep their order. */
let queue: Promise<unknown> = Promise.resolve();
async function handle(path: string, folder: string, body: string): Promise<string> {
  const [, kind, number = "", tool = ""] = path.split("/");
  if (done.has(number)) return "This question has been answered already.";
  const entry = open.get(number) ?? (await start(number));
  if (!entry) return "There is no question with this number.";
  open.set(number, entry);
  if (kind === "call") {
    let args: Record<string, unknown>;
    try {
      args = JSON.parse(body.trim() || "{}");
    } catch (err) {
      return `The arguments are not valid JSON: ${(err as Error).message}`;
    }
    const step = { tool: decodeURIComponent(tool), arguments: args };
    const reply = await entry.world.call(step);
    entry.steps.push({ ...step, arguments: withoutFreshValues(args, entry.replies) });
    entry.replies.push(reply);
    const text = `${reply.isError ? "ERROR: " : ""}${reply.text}`;
    if (text.length <= TOO_LONG) return text;
    const name = `results/${number}-${entry.steps.length}.json`;
    writeFileSync(join(folder, name), JSON.stringify(JSON.parse(reply.text), null, 1));
    return `The result is long, so it was saved as ${name}. Read it there.`;
  }
  recording.tasks.push({ id: entry.task.id, question: entry.task.text, steps: entry.steps, answer: body.trim() });
  recording.tasks.sort((a, b) => tasks.findIndex((t) => t.id === a.id) - tasks.findIndex((t) => t.id === b.id));
  writeFileSync(file, `${JSON.stringify(recording, null, 2)}\n`);
  done.add(number);
  open.delete(number);
  await entry.world.close();
  console.log(`${done.size} of ${tasks.length}: ${number}`);
  if (done.size === tasks.length) setTimeout(() => process.exit(0), 200);
  return "Saved.";
}

createServer(async (req, res) => {
  let body = "";
  for await (const chunk of req) body += chunk;
  const url = new URL(req.url ?? "/", "http://localhost");
  const turn = queue.then(() => handle(url.pathname, url.searchParams.get("folder") ?? "", body));
  queue = turn.catch(() => {});
  res.end(`${await turn.catch((err: Error) => `The test runner failed: ${err.message}`)}\n`);
}).listen(port, "127.0.0.1", () => console.log(`${tasks.length} questions, folders in ${out}`));
