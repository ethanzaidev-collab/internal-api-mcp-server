/** A tool as the model is told about it. */
export interface ToolSpec {
  name: string;
  description: string;
  inputSchema: object;
}

/** What a tool call came to, as text for the model. The same text that the blind test gave its model. */
export interface ToolReply {
  text: string;
  isError: boolean;
  /** The parsed result, when the tool returned one. For the script and for what the page says about the call. */
  data?: Record<string, unknown>;
}

export interface Question {
  system: string;
  tools: ToolSpec[];
  /** Whatever the assistant wants to remember between the questions of one conversation. */
  memory: unknown[];
  question: string;
  /** Calls a tool on the MCP server, for the signed-in person, and shows the call on the page. */
  call: (name: string, input: Record<string, unknown>) => Promise<ToolReply>;
}

/** Whatever answers in the chat window: a model, or the script that stands in when there is no key. */
export interface Assistant {
  /** For the page, so that nobody takes a script for a model. */
  label: string;
  scripted: boolean;
  /** Questions to offer under the box, for somebody with these tools. */
  suggestions(tools: readonly string[]): string[];
  answer(question: Question): Promise<string>;
}

/** A failure that the person can do something about. The message is shown as it is. */
export class AssistantError extends Error {}
