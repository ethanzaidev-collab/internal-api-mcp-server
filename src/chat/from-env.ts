import { anthropic } from "./anthropic.ts";
import type { Assistant } from "./assistant.ts";
import { accessToken, chosenModel, LOGIN_COMMAND, OPENAI, Store, signedIn } from "./chatgpt-plan.ts";
import { responses } from "./responses.ts";
import { scripted } from "./script.ts";

/**
 * LLM_PROVIDER is "anthropic", "openai", "chatgpt" or "offline". Without it: an API key if there is one, else a
 * ChatGPT sign-in if there is one, else the script. Keys and tokens are read here and in chatgpt-plan.ts and
 * nowhere else, and they are never logged.
 */
export async function assistantFromEnv(env: NodeJS.ProcessEnv = process.env, store = new Store()): Promise<Assistant> {
  const provider =
    env.LLM_PROVIDER ||
    (env.ANTHROPIC_API_KEY ? "anthropic" : env.OPENAI_API_KEY ? "openai" : signedIn(store) ? "chatgpt" : "offline");
  if (provider === "offline") return scripted;
  if (provider === "anthropic") {
    if (!env.ANTHROPIC_API_KEY) throw new Error("LLM_PROVIDER is anthropic, but ANTHROPIC_API_KEY is not set");
    return anthropic({ apiKey: env.ANTHROPIC_API_KEY, model: env.ANTHROPIC_MODEL || undefined });
  }
  if (provider === "openai") {
    const { OPENAI_API_KEY: key, OPENAI_MODEL: model } = env;
    if (!key || !model) throw new Error("LLM_PROVIDER is openai: set OPENAI_API_KEY and OPENAI_MODEL");
    return responses({ label: `${model}, over OpenAI's API`, model, api: OPENAI.api, token: async () => key });
  }
  if (provider === "chatgpt") {
    if (!signedIn(store)) throw new Error(`LLM_PROVIDER is chatgpt, but nobody is signed in. Run: ${LOGIN_COMMAND}`);
    const model = await chosenModel(store, OPENAI, env.CHATGPT_MODEL || undefined);
    return responses({
      label: `${model}, on your ChatGPT plan`,
      model,
      api: OPENAI.api,
      token: (renewed) => accessToken(store, OPENAI, renewed),
    });
  }
  throw new Error(`LLM_PROVIDER is ${provider}. This window knows "anthropic", "openai", "chatgpt" and "offline"`);
}
