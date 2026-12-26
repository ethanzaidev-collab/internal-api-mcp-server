import { type Assistant, AssistantError, type Question } from "./assistant.ts";
import { SUGGESTIONS } from "./script.ts";

export interface AnthropicOptions {
  apiKey: string;
  /** Default: the model that the blind test was run with. */
  model?: string;
  /** For tests, which put a stand-in here. */
  baseUrl?: string;
}

interface Block {
  type: string;
  text?: string;
  id?: string;
  name?: string;
  input?: Record<string, unknown>;
}

const ROUNDS = 8;
const ADVICE: Record<number, string> = {
  401: "The API key was not accepted. Check ANTHROPIC_API_KEY in .env and start again.",
  403: "The API key may not use this model. Check ANTHROPIC_MODEL in .env.",
  404: "The model was not found. Check ANTHROPIC_MODEL in .env.",
  429: "The model's rate limit or spending limit was reached. Wait a moment and ask again.",
  529: "The model's service is overloaded. Wait a moment and ask again.",
};

/**
 * Claude, over Anthropic's Messages API as documented in December 2026 (version 2026-10-21): tools are passed with
 * their JSON schema, the model answers with `tool_use` blocks, and their results go back as `tool_result` blocks in
 * the next user message.
 */
export function anthropic({
  apiKey,
  model = "claude-sonnet-5-6",
  baseUrl = "https://api.anthropic.com",
}: AnthropicOptions): Assistant {
  async function send(body: object): Promise<{ content: Block[]; stop_reason: string }> {
    let response: Response;
    try {
      response = await fetch(`${baseUrl}/v1/messages`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${apiKey}`,
          "anthropic-version": "2026-10-21",
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(120_000),
      });
    } catch {
      throw new AssistantError("The model could not be reached. Check the network connection and ask again.");
    }
    if (response.ok) return (await response.json()) as { content: Block[]; stop_reason: string };
    // The body may repeat parts of the request. Only the status and the kind of error leave this function.
    const kind = await response.json().then(
      (problem) => String((problem as { error?: { type?: string } })?.error?.type ?? ""),
      () => "",
    );
    throw new AssistantError(
      ADVICE[response.status] ?? `The model's service answered ${response.status} ${kind}. Ask again in a moment.`,
    );
  }

  return {
    label: `${model}, over Anthropic's API`,
    scripted: false,
    suggestions: (tools) => SUGGESTIONS.filter((s) => s.fits(tools)).map((s) => s.question),
    async answer({ system, tools, memory, question, call }: Question) {
      // Kept only when the question was answered, so that a failure half-way leaves no tool call without its result.
      const messages = [...memory, { role: "user", content: question }];
      for (let round = 0; round < ROUNDS; round++) {
        const { content } = await send({
          model,
          max_tokens: 2048,
          system,
          tools: tools.map(({ name, description, inputSchema }) => ({ name, description, input_schema: inputSchema })),
          messages,
        });
        // Passed back exactly as it came, as the API asks.
        messages.push({ role: "assistant", content });
        const calls = content.filter((block) => block.type === "tool_use");
        if (calls.length === 0) {
          memory.splice(0, memory.length, ...messages);
          return content
            .filter((block) => block.type === "text")
            .map((block) => block.text)
            .join("\n")
            .trim();
        }
        const results = [];
        for (const { id, name = "", input = {} } of calls) {
          const reply = await call(name, input);
          results.push({
            type: "tool_result",
            tool_use_id: id,
            content: reply.text,
            ...(reply.isError && { is_error: true }),
          });
        }
        messages.push({ role: "user", content: results });
      }
      throw new AssistantError(
        `The model was still calling tools after ${ROUNDS} rounds, so it was stopped. Ask in smaller steps.`,
      );
    },
  };
}
