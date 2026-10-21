export const GEMINI_BASE = "https://generativelanguage.googleapis.com/v1beta";
export const JSON_TIMEOUT_MS = 60_000;
export const BYTES_TIMEOUT_MS = 300_000;
const MAX_REDIRECTS = 3;
const MAX_ERROR_TEXT = 500;

export type FetchLike = typeof fetch;

export class HttpError extends Error {
  constructor(readonly status: number, readonly body: string, message: string) {
    super(message);
    this.name = "HttpError";
  }
}
export class NetworkError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NetworkError";
  }
}

/** 4xx other than 408: the server refused, nothing was created. */
export const isRejection = (e: unknown) => e instanceof HttpError && e.status >= 400 && e.status < 500 && e.status !== 408;
export const isRateLimit = (e: unknown) => e instanceof HttpError && e.status === 429;

export const isGoogleHost = (h: string) => h === "googleapis.com" || h.endsWith(".googleapis.com");
const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

export interface GeminiClientOptions {
  apiKey: string;
  fetchImpl?: FetchLike;
  baseUrl?: string;
  timeoutMs?: number;
  bytesTimeoutMs?: number;
}

export interface GeminiClient {
  /** Masks the API key in text that came from the server or from an error. */
  redact(s: string): string;
  json<T>(method: "GET" | "POST", path: string, body?: unknown, opts?: { timeoutMs?: number }): Promise<T>;
  /** Downloads a video `uri`; the key header goes only to an https googleapis.com host. */
  bytesFromUri(uri: string): Promise<Uint8Array>;
}

/** The key travels in the x-goog-api-key header only (never in a URL); every error text is redacted. */
export function createGeminiClient(opts: GeminiClientOptions): GeminiClient {
  const { apiKey } = opts;
  const doFetch: FetchLike = opts.fetchImpl ?? ((...a) => fetch(...a));
  const base = opts.baseUrl ?? GEMINI_BASE;
  const baseUrl = new URL(base);
  if (baseUrl.protocol !== "https:" || !isGoogleHost(baseUrl.hostname)) throw new Error("gemini base URL must be https on googleapis.com");
  const redact = (s: string) => (apiKey ? s.split(apiKey).join("[redacted]") : s);
  const jsonMs = opts.timeoutMs ?? JSON_TIMEOUT_MS;
  const bytesMs = opts.bytesTimeoutMs ?? BYTES_TIMEOUT_MS;

  async function request(method: string, url: string, label: string, timeout: number, sendKey: boolean, body?: unknown): Promise<Response> {
    let res: Response;
    let current = url;
    // Redirects are followed by hand: after a hop to a non-Google host the key is dropped for good.
    for (let hop = 0; ; hop++) {
      const headers: Record<string, string> = {};
      if (sendKey) headers["x-goog-api-key"] = apiKey;
      if (body !== undefined) headers["Content-Type"] = "application/json";
      try {
        res = await doFetch(current, {
          method,
          headers,
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: AbortSignal.timeout(timeout),
          redirect: "manual",
        });
      } catch (e) {
        throw new NetworkError(redact(`${method} ${label} failed: ${errMsg(e)}`));
      }
      if (res.status < 300 || res.status > 399) break;
      const location = res.headers.get("location");
      if (method !== "GET" || !location) throw new HttpError(res.status, "", `${method} ${label} -> HTTP ${res.status}: unexpected redirect`);
      if (hop >= MAX_REDIRECTS) throw new NetworkError(`${method} ${label} followed more than ${MAX_REDIRECTS} redirects`);
      let next: URL;
      try {
        next = new URL(location, current);
      } catch {
        throw new NetworkError(`${method} ${label} redirected to an invalid location`);
      }
      if (next.protocol !== "https:") throw new NetworkError(`${method} ${label} redirected to a non-https location`);
      sendKey = sendKey && isGoogleHost(next.hostname);
      current = next.toString();
    }
    if (!res.ok) {
      const text = redact(await res.text().catch(() => "")).slice(0, MAX_ERROR_TEXT);
      throw new HttpError(res.status, text, `${method} ${label} -> HTTP ${res.status}: ${text}`);
    }
    return res;
  }

  const readBody = async <T>(label: string, read: () => Promise<T>): Promise<T> => {
    try {
      return await read();
    } catch (e) {
      throw new NetworkError(redact(`${label} body unreadable: ${errMsg(e)}`));
    }
  };

  return {
    redact,
    async json<T>(method: "GET" | "POST", path: string, body?: unknown, callOpts?: { timeoutMs?: number }): Promise<T> {
      const res = await request(method, `${base}${path}`, path, callOpts?.timeoutMs ?? jsonMs, true, body);
      return readBody(path, async () => (await res.json()) as T);
    },
    async bytesFromUri(uri: string): Promise<Uint8Array> {
      let u: URL;
      try {
        u = new URL(uri);
      } catch {
        throw new Error("video uri is not a valid URL");
      }
      if (u.protocol !== "https:") throw new Error(`video uri must be https (got ${u.protocol})`);
      // The query string is dropped from the label: a signed uri may carry a credential.
      const label = `${u.origin}${u.pathname}`;
      const res = await request("GET", uri, label, bytesMs, isGoogleHost(u.hostname));
      return readBody(label, async () => new Uint8Array(await res.arrayBuffer()));
    },
  };
}
