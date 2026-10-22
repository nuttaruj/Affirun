/** Shared by the Gemini and OpenRouter clients: request + timeout + redaction, the download rule, and the poll loop. */
export const JSON_TIMEOUT_MS = 60_000;
export const BYTES_TIMEOUT_MS = 300_000;
const MAX_ERROR_TEXT = 500;
const MAX_REDIRECTS = 5;

export type FetchLike = typeof fetch;

export class HttpError extends Error {
  constructor(readonly status: number, readonly body: string, message: string, readonly retryAfterMs?: number) {
    super(message);
    this.name = "HttpError";
  }
}
/** The request never produced an HTTP answer: the provider may or may not have acted on it. */
export class NetworkError extends Error {
  /** The request ran into its own timeout: it may have been processed, so it is not a fast failure. */
  constructor(message: string, readonly timeout = false) {
    super(message);
    this.name = "NetworkError";
  }
}

/** 4xx other than 408: the provider refused, nothing was created. */
export const isRejection = (e: unknown) => e instanceof HttpError && e.status >= 400 && e.status < 500 && e.status !== 408;
export const isRateLimit = (e: unknown) => e instanceof HttpError && e.status === 429;
/** Worth retrying while a paid job may still be running: network, timeout, 408, 429, 5xx. */
export const isTransient = (e: unknown) => !(e instanceof HttpError) || e.status === 408 || e.status === 429 || e.status >= 500;
/** AbortSignal.timeout rejects with a DOMException named TimeoutError. */
const isTimeoutError = (e: unknown) => e instanceof Error && e.name === "TimeoutError";

/** `Retry-After` as ms: delta-seconds or an HTTP date; undefined when absent or unreadable. */
export function parseRetryAfter(v: string | null, now: number = Date.now()): number | undefined {
  if (!v) return undefined;
  const t = v.trim();
  if (/^\d+(\.\d+)?$/.test(t)) return Math.round(Number(t) * 1000);
  const d = Date.parse(t);
  return Number.isNaN(d) ? undefined : Math.max(0, d - now);
}
export const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

export interface HttpOptions {
  apiKey: string;
  /** https base URL of the provider API; its host must pass `isKeyHost`. */
  base: string;
  authHeader: (key: string) => Record<string, string>;
  /** The exact host that may ever see the key. */
  isKeyHost: (hostname: string) => boolean;
  /** Hosts a keyed download may END on after redirects (default: no check, for providers whose key header is dropped cross-origin). */
  isFinalHostOk?: (hostname: string) => boolean;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
  bytesTimeoutMs?: number;
}

export interface Http {
  /** Masks the API key in text that came from the server or from an error. */
  redact(s: string): string;
  json<T>(method: "GET" | "POST", path: string, body?: unknown, opts?: { timeoutMs?: number }): Promise<T>;
  /** Downloads an https URL (see the rule on createHttp). */
  download(url: string): Promise<Uint8Array>;
}

/**
 * The key travels in a header to the provider host only, never in a URL, and every error text is redacted.
 * No request ever carries cookies (`credentials: "omit"`).
 * API calls use `redirect: "error"`. Downloads: see `download`.
 */
export function createHttp(opts: HttpOptions): Http {
  const { apiKey } = opts;
  const doFetch: FetchLike = opts.fetchImpl ?? ((...a) => fetch(...a));
  const baseUrl = new URL(opts.base);
  if (baseUrl.protocol !== "https:" || !opts.isKeyHost(baseUrl.hostname)) throw new Error(`base URL must be https on the provider host (got ${baseUrl.origin})`);
  const redact = (s: string) => (apiKey ? s.split(apiKey).join("[redacted]") : s);
  const jsonMs = opts.timeoutMs ?? JSON_TIMEOUT_MS;
  const bytesMs = opts.bytesTimeoutMs ?? BYTES_TIMEOUT_MS;

  async function request(method: string, url: string, label: string, timeout: number, sendKey: boolean, redirect: "error" | "manual", body?: unknown): Promise<Response> {
    const headers: Record<string, string> = sendKey ? opts.authHeader(apiKey) : {};
    if (body !== undefined) headers["Content-Type"] = "application/json";
    let res: Response;
    try {
      res = await doFetch(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(timeout), redirect, credentials: "omit" });
    } catch (e) {
      throw new NetworkError(redact(`${method} ${label} failed: ${errMsg(e)}`), isTimeoutError(e));
    }
    const hop = redirect === "manual" && res.status >= 300 && res.status < 400;
    if (!res.ok && !hop) {
      const text = redact(await res.text().catch(() => "")).slice(0, MAX_ERROR_TEXT);
      throw new HttpError(res.status, text, `${method} ${label} -> HTTP ${res.status}: ${text}`, parseRetryAfter(res.headers?.get("retry-after") ?? null));
    }
    return res;
  }

  const readBody = async <T>(label: string, read: () => Promise<T>): Promise<T> => {
    try {
      return await read();
    } catch (e) {
      throw new NetworkError(redact(`${label} body unreadable: ${errMsg(e)}`), isTimeoutError(e));
    }
  };

  return {
    redact,
    async json<T>(method: "GET" | "POST", path: string, body?: unknown, o?: { timeoutMs?: number }): Promise<T> {
      const res = await request(method, `${opts.base}${path}`, path, o?.timeoutMs ?? jsonMs, true, "error", body);
      return readBody(path, async () => (await res.json()) as T);
    },
    async download(url: string): Promise<Uint8Array> {
      let u: URL;
      try {
        u = new URL(url);
      } catch {
        throw new Error("video uri is not a valid URL");
      }
      if (u.protocol !== "https:") throw new Error(`video uri must be https (got ${u.protocol})`);
      // The query string is dropped from the label: a signed uri may carry a credential.
      const label = `${u.origin}${u.pathname}`;
      const sendKey = opts.isKeyHost(u.hostname);
      // Redirects are followed by hand, one hop at a time: the key header goes only to a hop whose host is the provider host (isKeyHost),
      // and a keyed download may only ever land on a host `isFinalHostOk` accepts. Every hop must be https. A timeout is never retried keyless.
      let current = url;
      let r: Response;
      for (let hops = 0; ; hops++) {
        const here = new URL(current);
        r = await request("GET", current, label, bytesMs, opts.isKeyHost(here.hostname), "manual");
        if (r.status < 300 || r.status >= 400) break;
        await r.body?.cancel().catch(() => undefined);
        const loc = r.headers?.get("location");
        let next: URL;
        try {
          next = new URL(loc ?? "", current);
        } catch {
          throw new Error("video download redirect had no usable location");
        }
        if (hops >= MAX_REDIRECTS) throw new Error("video download redirected too many times");
        if (next.protocol !== "https:") throw new Error("video download redirected to a non-https URL; not followed");
        if (sendKey && opts.isFinalHostOk && !opts.isFinalHostOk(next.hostname)) throw new Error(`video download redirected to an unexpected host (${next.hostname}); key not forwarded`);
        current = next.toString();
      }
      if (sendKey && opts.isFinalHostOk) {
        // Fail closed: an empty or unparsable final URL is not trusted, and the body is not read.
        let finalHost = "";
        try {
          finalHost = r.url ? new URL(r.url).hostname : "";
        } catch {
          // stays empty
        }
        if (!finalHost || !opts.isFinalHostOk(finalHost)) {
          await r.body?.cancel().catch(() => undefined);
          throw new Error(`video download ended on an unexpected host (${finalHost || "unknown"}); body not read`);
        }
      }
      return readBody(label, async () => new Uint8Array(await r.arrayBuffer()));
    },
  };
}

export interface PollLoop<T> {
  fetchStatus: () => Promise<T>;
  isTerminal: (t: T) => boolean;
  statusOf: (t: T) => string;
  /** e.g. `video abc`, used in error text. */
  label: string;
  redact: (s: string) => string;
  intervalMs: number;
  timeoutMs: number;
  sleep?: (ms: number) => Promise<void>;
}

/** Polls until terminal. Transient errors retry with backoff until the overall timeout, then throw; other errors throw at once. */
export async function pollUntilTerminal<T>(o: PollLoop<T>): Promise<T> {
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const start = Date.now();
  // Slept time counts as elapsed even when `sleep` is injected, so the timeout always ends the loop.
  let slept = 0;
  const elapsed = () => Math.max(Date.now() - start, slept);
  const wait = async (ms: number) => {
    slept += ms;
    await sleep(ms);
  };
  let errors = 0;
  for (;;) {
    let st: T;
    try {
      st = await o.fetchStatus();
      errors = 0;
    } catch (e) {
      if (!isTransient(e)) throw e;
      const delay = Math.min(Math.max(o.intervalMs, 1000) * 2 ** errors, 60_000);
      errors++;
      if (elapsed() + delay > o.timeoutMs) throw new Error(o.redact(`${o.label} poll kept failing until timeout: ${errMsg(e)}`));
      await wait(delay);
      continue;
    }
    if (o.isTerminal(st)) return st;
    if (elapsed() + o.intervalMs > o.timeoutMs) throw new Error(`${o.label} still ${o.statusOf(st)} after timeout`);
    await wait(o.intervalMs);
  }
}

export interface BytesOptions {
  maxBytes: number;
  timeoutMs: number;
  fetchImpl?: FetchLike;
}

/** A plain GET for bytes: no headers, no cookies, no redirects, a size cap. The caller decides which URLs are allowed. */
export async function getBytes(url: string, o: BytesOptions): Promise<Uint8Array> {
  const doFetch: FetchLike = o.fetchImpl ?? ((...a) => fetch(...a));
  const res = await doFetch(url, { method: "GET", redirect: "error", credentials: "omit", signal: AbortSignal.timeout(o.timeoutMs) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > o.maxBytes) throw new Error("too large");
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (bytes.length > o.maxBytes) throw new Error("too large");
  return bytes;
}
