import type { FetchLike } from "../openrouter/http.js";
import { createOpenRouterProvider } from "./openrouter.js";
import type { Provider, ProviderName } from "./types.js";

export * from "./types.js";

/** Throws before any HTTP request for a provider that is not built yet. */
export function createProvider(name: ProviderName, opts: { apiKey: string; fetchImpl?: FetchLike }): Provider {
  if (name === "openrouter") return createOpenRouterProvider(opts);
  throw new Error(`provider ${name} is not implemented yet; use --provider openrouter`);
}
