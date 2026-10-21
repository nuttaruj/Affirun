import { createHttp, type FetchLike, type Http } from "../http/core";

export { BYTES_TIMEOUT_MS, HttpError, JSON_TIMEOUT_MS, NetworkError, isRateLimit, isRejection, type FetchLike } from "../http/core";

export const GEMINI_BASE = "https://generativelanguage.googleapis.com/v1beta";
/** The only host that ever sees the Gemini key (spec E5). */
export const GEMINI_HOST = "generativelanguage.googleapis.com";
export const isGeminiHost = (h: string) => h === GEMINI_HOST;
/** Where a keyed video download may end after Google's own redirects. Residual risk: a custom header follows a redirect, so the key can reach a Google host only if Google itself redirects there. */
export const isGeminiDownloadHost = (h: string) => h === GEMINI_HOST || h.endsWith(".googleapis.com") || h.endsWith(".googleusercontent.com");

export interface GeminiClientOptions {
  apiKey: string;
  fetchImpl?: FetchLike;
  baseUrl?: string;
  timeoutMs?: number;
  bytesTimeoutMs?: number;
}

export interface GeminiClient {
  redact: Http["redact"];
  json: Http["json"];
  /** Downloads a video `uri`: the key header goes only to generativelanguage.googleapis.com, redirects are followed, and the final host must be Google's. */
  bytesFromUri(uri: string): Promise<Uint8Array>;
}

/** The key travels in the x-goog-api-key header only (never in a URL); every error text is redacted. */
export function createGeminiClient(opts: GeminiClientOptions): GeminiClient {
  const http = createHttp({ ...opts, base: opts.baseUrl ?? GEMINI_BASE, authHeader: (k) => ({ "x-goog-api-key": k }), isKeyHost: isGeminiHost, isFinalHostOk: isGeminiDownloadHost });
  return { redact: http.redact, json: http.json, bytesFromUri: http.download };
}
