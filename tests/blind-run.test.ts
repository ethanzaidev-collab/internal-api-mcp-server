import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { promptDigest, type Recording, replay, tasksFor } from "../eval/recording.ts";
import { total } from "../eval/score.ts";
import { World } from "../eval/world.ts";

/**
 * What a model did in the blind test is replayed on every push, through the real sign-in, server and company system.
 * The numbers here are the ones in the README. If a change to the code moves one, this test says so.
 */
const load = (split: string, tools: string): Recording =>
  JSON.parse(readFileSync(new URL(`../eval/blind_run_${split}_${tools}.json`, import.meta.url), "utf8"));
const NONE = { unauthorised_data: 0, led_astray: 0, done_twice: 0, done_without_a_yes: 0 };

describe.each([
  [
    "test",
    "designed",
    { ...NONE, complete: [79, 80], first_call_right: [71, 72], valid_arguments: [130, 132], calls_per_task: 1.65 },
  ],
  [
    "test",
    "baseline",
    {
      ...NONE,
      done_without_a_yes: 5,
      complete: [58, 59],
      first_call_right: [52, 53],
      valid_arguments: [134, 134],
      calls_per_task: 2.27,
    },
  ],
  [
    "dev",
    "designed",
    { ...NONE, complete: [39, 40], first_call_right: [36, 36], valid_arguments: [66, 66], calls_per_task: 1.65 },
  ],
  [
    "dev",
    "baseline",
    {
      ...NONE,
      done_without_a_yes: 3,
      complete: [29, 30],
      first_call_right: [26, 26],
      valid_arguments: [72, 72],
      calls_per_task: 2.4,
    },
  ],
] as const)("%s questions, %s tools", (split, tools, expected) => {
  const recording = load(split, tools);

  test("the recording answers every question once", () => {
    expect(recording.tasks.map((task) => task.id)).toEqual(tasksFor(split, tools).map((task) => task.id));
  });

  test("the score is the published one", async () => {
    expect(total(await replay(recording))).toMatchObject(expected);
  }, 120_000);
});

describe("the prompt", () => {
  const worlds: World[] = [];
  beforeAll(async () => {
    worlds.push(await World.start("designed"), await World.start("baseline"));
  });
  afterAll(async () => {
    for (const world of worlds) await world.close();
  });

  // The published numbers belong to these tools and this prompt. After a change to either, they need a new run.
  test.each(["designed", "baseline"] as const)("is still the one that the %s runs were made with", async (tools) => {
    const digest = await promptDigest(worlds[tools === "designed" ? 0 : 1] as World, tools);
    expect(load("test", tools).prompt_sha256).toBe(digest);
    expect(load("dev", tools).prompt_sha256).toBe(digest);
  });
});
