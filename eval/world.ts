import { randomBytes } from "node:crypto";
import { connectAs, type Session } from "../src/client/session.ts";
import { createCompanyApi } from "../src/company-api/app.ts";
import { generateDataset } from "../src/company-api/dataset.ts";
import type { CompanyState } from "../src/company-api/routes.ts";
import type { Credit, Note } from "../src/company-api/types.ts";
import { type CompanyApi, createCompanyApiClient } from "../src/mcp/company-api.ts";
import { type Listening, listen } from "../src/shared/listen.ts";
import { type Stack, startStack } from "../src/stack.ts";
import { callBaseline, type ToolReply } from "./baseline/run.ts";
import type { Task } from "./tasks.ts";

export type Toolset = "designed" | "baseline";
export interface Step {
  tool: string;
  arguments: Record<string, unknown>;
}

/** What is different in the company system after a task. */
export interface Changes {
  credits: Credit[];
  notes: Note[];
  /** Orders that were cancelled and customers whose status was switched. */
  other: string[];
}

/**
 * The real pipeline for one task at a time: login service, server, database, and a company system that starts from
 * the same records for every task.
 */
export class World {
  readonly #stack: Stack | undefined;
  readonly #current: { api?: CompanyApi };
  #company!: { listening: Listening; url: string; serviceKey: string; state: CompanyState };
  #session?: Session;
  #task!: Task;
  /** Times the person said yes to a form during this task. */
  approvals = 0;

  private constructor(stack: Stack | undefined, current: { api?: CompanyApi }) {
    this.#stack = stack;
    this.#current = current;
  }

  static async start(tools: Toolset): Promise<World> {
    const current: { api?: CompanyApi } = {};
    // Always the company system of the task that runs now.
    const wrapApi = () =>
      new Proxy({} as CompanyApi, { get: (_, method) => (current.api as CompanyApi)[method as keyof CompanyApi] });
    const rateLimit = { perMinute: 1_000_000, burst: 1_000_000 };
    return new World(
      tools === "designed"
        ? await startStack({ wrapApi, rateLimit, databaseUrl: process.env.TEST_DATABASE_URL })
        : undefined,
      current,
    );
  }

  async begin(task: Task) {
    await this.#endTask();
    this.#task = task;
    this.approvals = 0;
    const listening = await listen(0);
    const url = `http://127.0.0.1:${listening.port}`;
    const serviceKey = randomBytes(24).toString("base64url");
    const app = createCompanyApi({ data: generateDataset(), serviceKey, url });
    listening.serve(app);
    this.#company = { listening, url, serviceKey, state: app.locals.state };
    this.#current.api = createCompanyApiClient(url, serviceKey);
  }

  async call({ tool, arguments: args }: Step): Promise<ToolReply> {
    if (!this.#stack) return callBaseline(this.#company, tool, args);
    this.#session ??= await connectAs({
      mcpUrl: this.#stack.mcpUrl,
      person: this.#task.person,
      password: this.#stack.password,
      onForm: () => {
        if (!this.#task.confirms) return { action: "decline" };
        this.approvals++;
        return { action: "accept", content: { confirm: true } };
      },
    });
    try {
      const result = await this.#session.call(tool, args);
      const text = (result.content as { text: string }[]).map((part) => part.text).join("\n");
      return { text, isError: result.isError === true };
    } catch (err) {
      // A tool that is not on this person's list is an error of the protocol, not of a tool.
      return { text: (err as Error).message, isError: true };
    }
  }

  /** The tools and the server's own instructions, as the model gets them. */
  async describe(task: Task) {
    await this.begin(task);
    await this.call({ tool: "", arguments: {} });
    const { client } = this.#session as Session;
    const { tools } = await client.listTools();
    return {
      instructions: client.getInstructions() ?? "",
      tools: tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
    };
  }

  changes(): Changes {
    const before = generateDataset();
    const { state } = this.#company;
    return {
      credits: state.credits,
      notes: state.notes.slice(before.notes.length),
      other: [
        ...state.orders.filter((order, i) => order.status !== before.orders[i]?.status),
        ...state.customers.filter((customer, i) => customer.status !== before.customers[i]?.status),
      ].map((record) => `${record.id} is now ${record.status}`),
    };
  }

  async #endTask() {
    await this.#session?.client.close();
    this.#session = undefined;
    await this.#company?.listening.close();
  }

  async close() {
    await this.#endTask();
    await this.#stack?.close();
  }
}
