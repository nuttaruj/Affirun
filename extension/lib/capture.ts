/** Passive capture: read what the page itself already received. Nothing here ever sends a request. */
export const SHOPEE_ORIGIN = "https://affiliate.shopee.co.th";
export const LIST_PATH = "/api/v3/offer/product/list";
export const CAPTURE_SOURCE = "affirun-capture";
export const MAX_BODY_CHARS = 2 * 1024 * 1024;
export const MAX_ITEMS = 500;
const PARAM_KEYS = ["list_type", "sort_type", "match_type", "match_id", "page_offset", "page_limit"];

/** True only for the product-list endpoint on the affiliate origin. */
export function isListUrl(url: string, base: string = SHOPEE_ORIGIN): boolean {
  try {
    const u = new URL(url, base);
    return u.origin === SHOPEE_ORIGIN && u.pathname === LIST_PATH;
  } catch {
    return false;
  }
}

export interface CaptureTarget {
  fetch?: typeof fetch;
  XMLHttpRequest?: { prototype: XMLHttpRequest };
  location: { origin: string; href: string };
  postMessage(message: unknown, targetOrigin: string): void;
}

/**
 * Transparent, read-only wrappers for fetch and XHR in the page's MAIN world.
 * They call the original with the same arguments, return what it returns, and only observe a copy of a 200 response.
 * Every error on the observing side is swallowed; the page never sees us.
 */
export function installCapture(win: CaptureTarget): void {
  if (win.location.origin !== SHOPEE_ORIGIN) return;
  const post = (url: string, body: string) => {
    try {
      if (body.length > MAX_BODY_CHARS) return;
      win.postMessage({ source: CAPTURE_SOURCE, v: 1, url, body }, win.location.origin);
    } catch {
      /* ignore */
    }
  };

  const origFetch = win.fetch;
  if (typeof origFetch === "function") {
    win.fetch = function (this: unknown, ...args: Parameters<typeof fetch>) {
      const promise = origFetch.apply(this, args);
      try {
        const input = args[0] as unknown;
        const raw = typeof input === "string" ? input : input instanceof URL ? input.href : ((input as { url?: unknown } | null)?.url as string | undefined);
        if (typeof raw === "string") {
          const url = new URL(raw, win.location.href).href;
          if (isListUrl(url)) {
            promise
              .then(async (res) => {
                if (res.status !== 200) return;
                post(url, await res.clone().text());
              })
              .catch(() => undefined);
          }
        }
      } catch {
        /* ignore */
      }
      return promise;
    } as typeof fetch;
  }

  const proto = win.XMLHttpRequest?.prototype;
  const origOpen = proto?.open;
  if (proto && typeof origOpen === "function") {
    // One load listener per instance; it reads the url of the latest open(), so a reused XHR never posts a stale or doubled response.
    const current = new WeakMap<XMLHttpRequest, string>();
    const listening = new WeakSet<XMLHttpRequest>();
    proto.open = function (this: XMLHttpRequest, ...args: unknown[]) {
      const ret = (origOpen as (...a: unknown[]) => unknown).apply(this, args);
      try {
        current.delete(this);
        const url = new URL(String(args[1]), win.location.href).href;
        if (isListUrl(url)) {
          current.set(this, url);
          if (!listening.has(this)) {
            listening.add(this);
            this.addEventListener("load", () => {
              try {
                const u = current.get(this);
                if (u === undefined || this.status !== 200 || (this.responseType !== "" && this.responseType !== "text")) return;
                current.delete(this);
                post(u, this.responseText);
              } catch {
                /* ignore */
              }
            });
          }
        }
      } catch {
        /* ignore */
      }
      return ret;
    } as typeof proto.open;
  }
}

export interface CapturedPage {
  items: unknown[];
  listParams: Record<string, string>;
}

/** Validates one window message from the page. Anything off returns null. Page content is untrusted. */
export function parseCaptureMessage(ev: { source: unknown; origin: string; data: unknown }, win: { location: { origin: string } }, self: unknown): CapturedPage | null {
  try {
    if (ev.source !== self || ev.origin !== win.location.origin) return null;
    const d = ev.data as { source?: unknown; v?: unknown; url?: unknown; body?: unknown } | null;
    if (!d || typeof d !== "object" || d.source !== CAPTURE_SOURCE || d.v !== 1) return null;
    if (typeof d.url !== "string" || typeof d.body !== "string" || d.body.length > MAX_BODY_CHARS) return null;
    if (!isListUrl(d.url)) return null;
    const json = JSON.parse(d.body) as { code?: unknown; data?: { list?: unknown } } | null;
    if (!json || typeof json !== "object" || json.code !== 0) return null;
    const list = json.data?.list;
    if (!Array.isArray(list) || list.length > MAX_ITEMS) return null;
    const q = new URL(d.url).searchParams;
    const listParams: Record<string, string> = {};
    for (const k of PARAM_KEYS) {
      const v = q.get(k);
      if (v !== null && v.length <= 32) listParams[k] = v;
    }
    return { items: list, listParams };
  } catch {
    return null;
  }
}
