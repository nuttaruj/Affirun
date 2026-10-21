export const SHOPEE_ORIGIN = "https://affiliate.shopee.co.th";
export const PAGE_LIMIT = 20;
export const DEFAULT_PAGES = 5;
export const MAX_PAGES = 20;
export const MIN_DELAY_MS = 2000;
export const MAX_DELAY_MS = 5000;

export type StopReason =
  | "done"
  | "http"
  | "not-json"
  | "api-code"
  | "empty"
  | "login-redirect"
  | "network"
  | "cancelled";

export interface CollectResult {
  items: unknown[];
  pages: number;
  stopped: StopReason;
  detail?: string;
}

export interface CollectOptions {
  /** null = all categories. */
  catId: number | null;
  pages?: number;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  onProgress?: (page: number, total: number) => void;
  /** Called with each page's items. Resolving false stops the run (the sink could not keep them). */
  onPage?: (items: unknown[], page: number) => Promise<boolean | void>;
  /** Checked between pages and after each delay. */
  signal?: AbortSignal;
}

/** 1..MAX_PAGES; a non-finite value is rejected rather than guessed. */
export function clampPages(n: number): number {
  if (typeof n !== "number" || !Number.isFinite(n)) throw new RangeError("pages must be a finite number");
  return Math.min(MAX_PAGES, Math.max(1, Math.floor(n)));
}

export function buildUrl(catId: number | null, pageIndex: number, origin = SHOPEE_ORIGIN): string {
  const q = new URLSearchParams(
    catId === null
      ? { list_type: "0", sort_type: "1" }
      : { list_type: "3", match_type: "2", match_id: String(catId) },
  );
  q.set("page_offset", String(pageIndex * PAGE_LIMIT));
  q.set("page_limit", String(PAGE_LIMIT));
  q.set("client_type", "1");
  return `${origin}/api/v3/offer/product/list?${q.toString()}`;
}

export const isLoginUrl = (url: string): boolean => /\/(login|verify|captcha|authenticate)|[?&]is_captcha|anti_?bot/i.test(url);

export const delayMs = (random: () => number): number =>
  Math.round(MIN_DELAY_MS + random() * (MAX_DELAY_MS - MIN_DELAY_MS));

const realSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Collects up to N pages in order. The first failed condition ends the run: no retry, no workaround. */
export async function collect(opts: CollectOptions): Promise<CollectResult> {
  const total = clampPages(opts.pages ?? DEFAULT_PAGES);
  const doFetch = opts.fetchImpl ?? fetch;
  const sleep = opts.sleep ?? realSleep;
  const random = opts.random ?? Math.random;
  const items: unknown[] = [];
  let pages = 0;
  const stop = (stopped: StopReason, detail?: string): CollectResult => ({ items, pages, stopped, ...(detail ? { detail } : {}) });

  for (let i = 0; i < total; i++) {
    if (opts.signal?.aborted) return stop("cancelled");
    if (i > 0) {
      await sleep(delayMs(random));
      if (opts.signal?.aborted) return stop("cancelled");
    }
    opts.onProgress?.(i + 1, total);
    let res: Response;
    try {
      res = await doFetch(buildUrl(opts.catId, i), { credentials: "include", redirect: "follow" });
    } catch {
      return stop("network");
    }
    if (res.redirected && isLoginUrl(res.url)) return stop("login-redirect");
    if (res.status !== 200) return stop(isLoginUrl(res.url ?? "") ? "login-redirect" : "http", String(res.status));
    if (isLoginUrl(res.url ?? "")) return stop("login-redirect");
    let json: unknown;
    try {
      json = await res.json();
    } catch {
      return stop("not-json");
    }
    const body = json as { code?: unknown; data?: { list?: unknown } } | null;
    if (!body || typeof body !== "object") return stop("not-json");
    if (body.code !== 0) return stop("api-code", String(body.code));
    const list = body.data?.list;
    if (!Array.isArray(list) || list.length === 0) return stop("empty");
    items.push(...list);
    pages++;
    if (opts.onPage && (await opts.onPage(list, i + 1)) === false) return stop("cancelled");
  }
  return stop("done");
}
