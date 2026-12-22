import { PLATFORMS, type Platform } from "./platforms";

export const PAGES = ["products", "clips", "autopilot", "account", "settings"] as const;
export type Page = (typeof PAGES)[number];

export const isPage = (v: unknown): v is Page => typeof v === "string" && (PAGES as readonly string[]).includes(v);

export const PAGE_LABEL: Record<Page, string> = { products: "สินค้า", clips: "คลิป", autopilot: "Autopilot", account: "บัญชี", settings: "ตั้งค่า" };

/** These three must equal --sidebar-w, --strip-h and --acctbar-h in renderer/style.css (a test checks it). */
export const SIDEBAR_WIDTH = 168;
export const STRIP_HEIGHT = 44;
export const ACCOUNT_BAR_HEIGHT = 44;

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Hidden views keep their full size (a zero-sized page has no layout to scroll or click) and sit this far to the left of the window. */
export const OFFSCREEN_X = -20000;

/** Where the embedded browser sits on the account page: full content width, under the status strip and the platform tabs. */
export function visibleBounds(win: { width: number; height: number }): Rect {
  const top = STRIP_HEIGHT + ACCOUNT_BAR_HEIGHT;
  return { x: SIDEBAR_WIDTH, y: top, width: Math.max(0, win.width - SIDEBAR_WIDTH), height: Math.max(0, win.height - top) };
}

export interface ViewPlan {
  platform: Platform;
  /** In the window's view tree at all (only the selected platform is). */
  attached: boolean;
  bounds: Rect;
}

/**
 * Which embedded views are in the window and where. Only the account page shows the browser; on every other page
 * the selected platform stays loaded (capture and scan keep working) but sits off-screen.
 */
export function planViews(page: Page, active: Platform, win: { width: number; height: number }): ViewPlan[] {
  const shown = visibleBounds(win);
  const hidden: Rect = { ...shown, x: OFFSCREEN_X };
  return PLATFORMS.map((platform) => ({ platform, attached: platform === active, bounds: platform === active && page === "account" ? shown : hidden }));
}
