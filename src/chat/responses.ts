import { type Assistant, AssistantError, type Question } from "./assistant.ts";
import { errorCode, LOGIN_COMMAND, PlanError, USAGE_URL } from "./chatgpt-plan.ts";
import { SUGGESTIONS } from "./script.ts";

export interface ResponsesOptions {
  /** For the page: which model, and whose account pays. */
  label: string;
  model: string;
  /** "https://api.openai.com/v1", or a stand-in. */
  api: string;
  /** The credential for one request. Asked again with `true` after the service refused the last one. */
  token: (renewed: boolean) => Promise<string>;
}

// biome-ignore lint/suspicious/noExplicitAny: items of the API are passed on as they came
type Item = Record<string, any>;

const ROUNDS = 8;
const TRY_LATER = new Set(["subscription_sharing_usage_unavailable", "subscription_sharing_user_unavailable"]);
const SIGN_IN_REFUSED = `OpenAI did not accept the credential. With a ChatGPT sign-in, run: ${LOGIN_COMMAND}. With an API key, check OPENAI_API_KEY in .env.`;
const MESSAGES: Record<string, string> = {
  subscription_sharing_usage_limit_exceeded: `The usage limit of the ChatGPT plan is reached. Review the plan or this app's limit in ChatGPT settings: ${USAGE_URL}`,
  subscription_sharing_user_not_eligible:
    "ChatGPT plan usage is not available for this account or workspace. Use an API key instead.",
  subscription_sharing_usage_unavailable: "ChatGPT plan usage could not be checked just now. Ask again in a moment.",
  subscription_sharing_user_unavailable: "ChatGPT plan usage could not be checked just now. Ask again in a moment.",
  subscription_sharing_invalid_user: SIGN_IN_REFUSED,
  subscription_sharing_unsupported_capability:
    "ChatGPT plan usage does not support this request or model. See: npm run chatgpt -- models",
};

/**
 * A model behind OpenAI's Responses API, as documented in December 2026: function tools at the top level of `tools`,
 * the model's calls as `function_call` items, their results as `function_call_output` items. Nothing is stored at
 * OpenAI between requests, so every request carries the conversation, the model's own items included.
 */
export function responses({ label, model, api, token }: ResponsesOptions): Assistant {
  /** One streamed request. Only a reply that the service marked as completed counts. */
  async function request(body: object, credential: string): Promise<Item[]> {
    let response: Response;
    try {
      response = await fetch(`${api}/responses`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${credential}`,
          "content-type": "application/json",
          accept: "text/event-stream",
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(180_000),
      });
    } catch (err) {
      throw new PlanError(`OpenAI could not be reached (${(err as Error).name}). Ask again in a moment.`);
    }
    if (!response.ok || !response.body) {
      // The body may repeat parts of the request. Only its error code leaves this function.
      const code = errorCode(await response.json().catch(() => ({}))) || `http_${response.status}`;
      const fallback =
        response.status === 401
          ? SIGN_IN_REFUSED
          : `OpenAI refused the request (HTTP ${response.status} ${code.slice(0, 60)}).`;
      throw new PlanError(MESSAGES[code] ?? fallback, code, response.status);
    }
    const items: Item[] = [];
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      for await (const chunk of response.body) {
        buffer += decoder.decode(chunk as Uint8Array, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          if (!line.startsWith("data:") || ["", "[DONE]"].includes(line.slice(5).trim())) continue;
          let event: Item;
          try {
            event = JSON.parse(line.slice(5));
          } catch {
            continue;
          }
          if (event.type === "response.output_item.done" && event.item) items.push(event.item);
          else if (event.type === "response.completed") {
            const output = event.response?.output;
            return Array.isArray(output) && output.length > 0 ? output : items;
          } else if (["response.failed", "response.incomplete", "error"].includes(event.type)) {
            const error = event.response?.error ?? event.error ?? event;
            const code = String(error?.code ?? event.type);
            throw new PlanError(MESSAGES[code] ?? `The model did not finish its reply (${code.slice(0, 60)}).`, code);
          }
        }
      }
    } catch (err) {
      if (err instanceof PlanError) throw err;
      throw new PlanError("The connection to OpenAI broke off in the middle of the reply. Ask again.", "interrupted");
    }
    throw new PlanError("The reply was cut off before it was complete. Ask again.", "interrupted");
  }

  /** With one new credential after a refused one, and a short wait when the service asks for patience. */
  async function send(body: object): Promise<Item[]> {
    let renewed = false;
    for (const wait of [1500, 3000, 0]) {
      try {
        return await request(body, await token(renewed));
      } catch (err) {
        if (!(err instanceof PlanError)) throw err;
        if ((err.status === 401 || err.code === "subscription_sharing_invalid_user") && !renewed) renewed = true;
        else if ((err.status === 503 || TRY_LATER.has(err.code)) && wait) await new Promise((r) => setTimeout(r, wait));
        else throw err;
      }
    }
    throw new PlanError("OpenAI is not answering. Ask again in a moment.");
  }

  return {
    label,
    scripted: false,
    suggestions: (tools) => SUGGESTIONS.filter((s) => s.fits(tools)).map((s) => s.question),
    async answer({ system, tools, memory, question, call }: Question) {
      // Kept only when the question was answered, so that a failure half-way leaves no call without its result.
      const input: Item[] = [...(memory as Item[]), { role: "user", content: question }];
      for (let round = 0; round < ROUNDS; round++) {
        const output = await send({
          model,
          // A system message is refused on the plan route. This field is where the prompt goes.
          instructions: system,
          input,
          tools: tools.map(({ name, description, inputSchema }) => ({
            type: "function",
            name,
            description,
            parameters: inputSchema,
            // The schemas have optional fields, which strict mode would turn into required ones.
            strict: false,
          })),
          // Required on the plan route, and enough everywhere else.
          store: false,
          stream: true,
          // Without storage, the model's reasoning has to travel with the conversation to be of use in the next round.
          include: ["reasoning.encrypted_content"],
        });
        input.push(...output);
        const calls = output.filter((item) => item.type === "function_call");
        if (calls.length === 0) {
          memory.splice(0, memory.length, ...input);
          return output
            .filter((item) => item.type === "message")
            .flatMap((item) => (item.content ?? []) as Item[])
            .filter((part) => part.type === "output_text")
            .map((part) => String(part.text ?? ""))
            .join("\n")
            .trim();
        }
        for (const item of calls) {
          let reply: { text: string; isError: boolean };
          try {
            reply = await call(String(item.name), JSON.parse(item.arguments || "{}"));
          } catch (err) {
            if (!(err instanceof SyntaxError)) throw err;
            reply = { text: "The arguments were not valid JSON. Call the tool again with valid JSON.", isError: true };
          }
          // This API has no flag for a failed call. The blind test marked failures in the same way.
          input.push({
            type: "function_call_output",
            call_id: item.call_id,
            output: `${reply.isError ? "ERROR: " : ""}${reply.text}`,
          });
        }
      }
      throw new AssistantError(
        `The model was still calling tools after ${ROUNDS} rounds, so it was stopped. Ask in smaller steps.`,
      );
    },
  };
}
