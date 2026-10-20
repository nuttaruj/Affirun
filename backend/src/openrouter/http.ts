export type FetchLike = typeof fetch;

export const OPENROUTER_BASE = "https://openrouter.ai/api/v1";

export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly body: string,
    message: string,
  ) {
    super(message);
    this.name = "HttpError";
  }
}

/** The request never produced an HTTP answer (connection failure or timeout): the provider may or may not have acted on it. */
export class NetworkError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NetworkError";
  }
}

/** A 4xx (except 408) means the provider refused the request: nothing was created or charged. */
export const isRejection = (e: unknown) =>
  e instanceof HttpError && e.status >= 400 && e.status < 500 && e.status !== 408;

export const isRateLimit = (e: unknown) => e instanceof HttpError && e.status === 429;

export const JSON_TIMEOUT_MS = 60_000;
export const BYTES_TIMEOUT_MS = 300_000;

export interface ClientOptions {
  apiKey: string;
  fetchImpl?: FetchLike;
  baseUrl?: string;
  /** Per-request timeout for JSON calls; default 60 s. */
  timeoutMs?: number;
  /** Per-request timeout for binary calls (video download, speech); default 300 s. */
  bytesTimeoutMs?: number;
}

export interface OpenRouterClient {
  /** `timeoutMs` overrides the client's JSON timeout for this call (e.g. a slow planner). */
  json<T>(method: "GET" | "POST", path: string, body?: unknown, opts?: { timeoutMs?: number }): Promise<T>;
  bytes(path: string): Promise<Buffer>;
  postBytes(path: string, body: unknown): Promise<{ bytes: Buffer; headers: Headers }>;
}

export function createClient(opts: ClientOptions): OpenRouterClient {
  const { apiKey } = opts;
  const doFetch = opts.fetchImpl ?? fetch;
  const base = opts.baseUrl ?? OPENROUTER_BASE;
  const redact = (s: string) => (apiKey ? s.split(apiKey).join("[redacted]") : s);

  async function request(method: string, path: string, timeout: number, body?: unknown): Promise<Response> {
    const headers: Record<string, string> = { Authorization: `Bearer ${apiKey}` };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    let res: Response;
    try {
      res = await doFetch(`${base}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeout),
      });
    } catch (e) {
      throw new NetworkError(redact(`${method} ${path} failed: ${e instanceof Error ? e.message : String(e)}`));
    }
    if (!res.ok) {
      const text = redact(await res.text().catch(() => ""));
      throw new HttpError(res.status, text, `${method} ${path} -> HTTP ${res.status}: ${text}`);
    }
    return res;
  }

  const jsonMs = opts.timeoutMs ?? JSON_TIMEOUT_MS;
  const bytesMs = opts.bytesTimeoutMs ?? BYTES_TIMEOUT_MS;
  // The body read shares the request signal, so a stalled body also ends as a NetworkError.
  const readBody = async <T>(path: string, read: () => Promise<T>): Promise<T> => {
    try {
      return await read();
    } catch (e) {
      throw new NetworkError(redact(`${path} body unreadable: ${e instanceof Error ? e.message : String(e)}`));
    }
  };

  return {
    async json<T>(method: "GET" | "POST", path: string, body?: unknown, callOpts?: { timeoutMs?: number }): Promise<T> {
      const res = await request(method, path, callOpts?.timeoutMs ?? jsonMs, body);
      return readBody(path, async () => (await res.json()) as T);
    },
    async bytes(path: string): Promise<Buffer> {
      const res = await request("GET", path, bytesMs);
      return readBody(path, async () => Buffer.from(await res.arrayBuffer()));
    },
    async postBytes(path: string, body: unknown) {
      const res = await request("POST", path, bytesMs, body);
      return readBody(path, async () => ({ bytes: Buffer.from(await res.arrayBuffer()), headers: res.headers }));
    },
  };
}
