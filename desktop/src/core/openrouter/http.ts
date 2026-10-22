import { createHttp, type FetchLike, type Http } from "../http/core";

export { BYTES_TIMEOUT_MS, HttpError, JSON_TIMEOUT_MS, NetworkError, isRateLimit, isRejection, type FetchLike } from "../http/core";

export const OPENROUTER_ORIGIN = "https://openrouter.ai";
export const OPENROUTER_BASE = `${OPENROUTER_ORIGIN}/api/v1`;
export const isOpenRouterHost = (h: string) => h === "openrouter.ai";

export interface OpenRouterClientOptions {
  apiKey: string;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
  bytesTimeoutMs?: number;
}

/** Downloads send `Authorization` and follow redirects: the fetch spec strips Authorization on a cross-origin redirect, so the key stays on openrouter.ai. */
export interface OpenRouterClient {
  redact: Http["redact"];
  json: Http["json"];
  bytes(path: string): Promise<Uint8Array>;
}

/** The key travels in `Authorization: Bearer` to https://openrouter.ai only (never in a URL); every error text is redacted. */
export function createOpenRouterClient(opts: OpenRouterClientOptions): OpenRouterClient {
  const http = createHttp({ ...opts, base: OPENROUTER_BASE, authHeader: (k) => ({ Authorization: `Bearer ${k}` }), isKeyHost: isOpenRouterHost });
  return { redact: http.redact, json: http.json, bytes: (path) => http.download(`${OPENROUTER_BASE}${path}`) };
}
