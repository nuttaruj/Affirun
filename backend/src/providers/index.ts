import type { FetchLike } from "../openrouter/http.js";
import { createGeminiProvider } from "./gemini.js";
import { createOpenRouterProvider } from "./openrouter.js";
import type { Provider, ProviderName } from "./types.js";

export * from "./types.js";

export function createProvider(name: ProviderName, opts: { apiKey: string; fetchImpl?: FetchLike; baseSeconds?: number; extendSeconds?: number }): Provider {
  if (name === "openrouter") return createOpenRouterProvider(opts);
  return createGeminiProvider(opts);
}
