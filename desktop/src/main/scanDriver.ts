import { SHOPEE_ORIGIN } from "../core/capture/guard";
import type { ClickResult, PageDriver, PageKind } from "./scan";

export const OFFER_URL = `${SHOPEE_ORIGIN}/offer/product_offer`;

/** The slice of Electron's `webContents` this file uses. */
export interface PageLike {
  loadURL(url: string): Promise<void>;
  getURL(): string;
  executeJavaScript(code: string): Promise<unknown>;
}

/** A login or verification page by its address (Shopee redirects there). Anything off the affiliate site is "other". */
export function classifyUrl(url: string): PageKind {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return "other";
  }
  const where = `${u.pathname}${u.search}`;
  if (/captcha|verify|anti[_-]?(bot|crawler)/i.test(where)) return "captcha";
  if (/login|signin/i.test(where)) return "login";
  return u.origin === SHOPEE_ORIGIN ? "ok" : "other";
}

/**
 * ASSUMPTION (live DOM not seen): a visible password field means a login form, and an element or frame with "captcha"
 * in its class, id or src means a verification challenge. Edit this one string if the real page differs.
 */
export const PAGE_STATE_SCRIPT = `(() => {
  const shown = (el) => !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length);
  const q = (s) => Array.from(document.querySelectorAll(s)).some(shown);
  if (q('iframe[src*="captcha" i], [class*="captcha" i], [id*="captcha" i], [class*="anti-crawler" i], [class*="anti_crawler" i]')) return "captcha";
  if (q('input[type="password"]')) return "login";
  return "ok";
})()`;

/**
 * ASSUMPTION (live DOM not seen): the product list uses a pager whose next control matches one of these selectors, or is
 * a button/list item labelled next. This is the one place to change when the real next button is known.
 * Returns "clicked" | "disabled" | "missing". It presses the page's own button; it sends nothing itself.
 */
export const NEXT_BUTTON_SCRIPT = `(() => {
  if (location.origin !== "${SHOPEE_ORIGIN}") return "offsite";
  // The affiliate offer page's own pager (seen live 2026-10-22): <span class="page-item page-next">, "disabled" on the last page.
  const SELECTORS = ['.PaginationNoTotal__wrap .page-item.page-next', '.ant-pagination-next'];
  const shown = (el) => !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length);
  let el = null;
  for (const s of SELECTORS) {
    el = Array.from(document.querySelectorAll(s)).find(shown) || null;
    if (el) break;
  }
  if (!el) return "missing";
  const target = el.querySelector('button') || el;
  const off = (n) => n.disabled === true || n.getAttribute('aria-disabled') === 'true' || /disabled/i.test(n.className || '');
  if (off(target) || off(el)) return "disabled";
  target.click();
  return "clicked";
})()`;

const LOAD_LIMIT_MS = 60_000;
const SCRIPT_LIMIT_MS = 15_000;
/** A page that never answers ends the round instead of holding the scanner for ever. */
function within<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let t: ReturnType<typeof setTimeout>;
  return Promise.race([p, new Promise<never>((_, no) => (t = setTimeout(() => no(new Error(`${what} timed out`)), ms)))]).finally(() => clearTimeout(t));
}

export function createPageDriver(wc: PageLike): PageDriver {
  return {
    async load() {
      // A redirect to the login page can abort the first load (ERR_ABORTED); the address is checked right after.
      await within(wc.loadURL(OFFER_URL).catch(() => undefined), LOAD_LIMIT_MS, "load");
    },
    async inspect(): Promise<PageKind> {
      const byUrl = classifyUrl(wc.getURL());
      if (byUrl !== "ok") return byUrl;
      try {
        const r = await within(wc.executeJavaScript(PAGE_STATE_SCRIPT), SCRIPT_LIMIT_MS, "inspect");
        return r === "captcha" || r === "login" ? r : "ok";
      } catch {
        return "other";
      }
    },
    async clickNext(): Promise<ClickResult> {
      try {
        const r = await within(wc.executeJavaScript(NEXT_BUTTON_SCRIPT), SCRIPT_LIMIT_MS, "click");
        return r === "clicked" || r === "disabled" ? r : "missing";
      } catch {
        return "missing";
      }
    },
  };
}
