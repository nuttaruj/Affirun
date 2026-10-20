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

export interface ClientOptions {
  apiKey: string;
  fetchImpl?: FetchLike;
  baseUrl?: string;
}

export interface OpenRouterClient {
  json<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T>;
  bytes(path: string): Promise<Buffer>;
  postBytes(path: string, body: unknown): Promise<{ bytes: Buffer; headers: Headers }>;
}

export function createClient(opts: ClientOptions): OpenRouterClient {
  const { apiKey } = opts;
  const doFetch = opts.fetchImpl ?? fetch;
  const base = opts.baseUrl ?? OPENROUTER_BASE;
  const redact = (s: string) => (apiKey ? s.split(apiKey).join("[redacted]") : s);

  async function request(method: string, path: string, body?: unknown): Promise<Response> {
    const headers: Record<string, string> = { Authorization: `Bearer ${apiKey}` };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    let res: Response;
    try {
      res = await doFetch(`${base}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch (e) {
      throw new Error(redact(`${method} ${path} failed: ${e instanceof Error ? e.message : String(e)}`));
    }
    if (!res.ok) {
      const text = redact(await res.text().catch(() => ""));
      throw new HttpError(res.status, text, `${method} ${path} -> HTTP ${res.status}: ${text}`);
    }
    return res;
  }

  return {
    async json<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
      return (await (await request(method, path, body)).json()) as T;
    },
    async bytes(path: string): Promise<Buffer> {
      return Buffer.from(await (await request("GET", path)).arrayBuffer());
    },
    async postBytes(path: string, body: unknown) {
      const res = await request("POST", path, body);
      return { bytes: Buffer.from(await res.arrayBuffer()), headers: res.headers };
    },
  };
}
