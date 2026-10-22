/** Same guard as extension/lib/capture.ts, applied to a response body read through CDP. Nothing here sends a request. */
export const SHOPEE_ORIGIN = "https://affiliate.shopee.co.th";
export const LIST_PATH = "/api/v3/offer/product/list";
export const MAX_BODY_CHARS = 2 * 1024 * 1024;
export const MAX_ITEMS = 500;

/** True only for the product-list endpoint on the affiliate origin. */
export function isListUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return u.origin === SHOPEE_ORIGIN && u.pathname === LIST_PATH;
  } catch {
    return false;
  }
}

/** Validates one response (url + body text) and returns its item list; anything off returns null. Page content is untrusted. */
export function parseListResponse(url: string, body: string): unknown[] | null {
  try {
    if (!isListUrl(url) || body.length > MAX_BODY_CHARS) return null;
    const json = JSON.parse(body) as { code?: unknown; data?: { list?: unknown } } | null;
    if (!json || typeof json !== "object" || json.code !== 0) return null;
    const list = json.data?.list;
    if (!Array.isArray(list) || list.length > MAX_ITEMS) return null;
    return list;
  } catch {
    return null;
  }
}
