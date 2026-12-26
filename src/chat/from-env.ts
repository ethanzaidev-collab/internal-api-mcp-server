import { anthropic } from "./anthropic.ts";
import type { Assistant } from "./assistant.ts";
import { scripted } from "./script.ts";

/**
 * LLM_PROVIDER is "anthropic" or "offline". Without it: Anthropic when there is a key, the script when there is
 * none. The key is read here and nowhere else, and it is never logged.
 */
export function assistantFromEnv(env: NodeJS.ProcessEnv = process.env): Assistant {
  const provider = env.LLM_PROVIDER || (env.ANTHROPIC_API_KEY ? "anthropic" : "offline");
  if (provider === "offline") return scripted;
  if (provider !== "anthropic")
    throw new Error(`LLM_PROVIDER is ${provider}. This window knows "anthropic" and "offline"`);
  if (!env.ANTHROPIC_API_KEY) throw new Error("LLM_PROVIDER is anthropic, but ANTHROPIC_API_KEY is not set");
  return anthropic({ apiKey: env.ANTHROPIC_API_KEY, model: env.ANTHROPIC_MODEL || undefined });
}
