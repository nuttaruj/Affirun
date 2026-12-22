import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { ClipPhase, ClipView } from "../src/core/clip/controller";
import type { ScanState } from "../src/core/ipc";
import { ACCOUNT_BAR_HEIGHT, OFFSCREEN_X, PAGES, SIDEBAR_WIDTH, STRIP_HEIGHT, isPage, planViews, visibleBounds } from "../src/core/layout";
import type { Product } from "../src/core/research/shopee";
import type { ProductRow } from "../src/core/store/productStore";
import { STOP_TEXT } from "../src/main/scan";
import { checklistOf, clipStatusOf, filterClips, lastScanAt, scanStopKind, statusOf, videoSources, visibleRows } from "../src/renderer/model";

const WIN = { width: 1440, height: 900 };

describe("page and browser layout (main owns the bounds)", () => {
  it("accepts only the known pages", () => {
    for (const p of PAGES) expect(isPage(p)).toBe(true);
    for (const bad of ["Account", "overview", "", "__proto__", null, undefined, 3, {}, ["account"]]) expect(isPage(bad)).toBe(false);
    expect([...PAGES]).toEqual(["products", "clips", "autopilot", "account", "settings"]);
  });

  it("shows the selected browser at full content width on the account page only", () => {
    const [shopee, facebook] = planViews("account", "shopee", WIN);
    expect(shopee).toEqual({ platform: "shopee", attached: true, bounds: { x: SIDEBAR_WIDTH, y: STRIP_HEIGHT + ACCOUNT_BAR_HEIGHT, width: WIN.width - SIDEBAR_WIDTH, height: WIN.height - STRIP_HEIGHT - ACCOUNT_BAR_HEIGHT } });
    expect(facebook!.attached).toBe(false);
    expect(planViews("account", "facebook", WIN).map((v) => v.attached)).toEqual([false, true]);
  });

  it.each(["products", "clips", "autopilot", "settings"] as const)("on %s the selected view stays loaded and full-size but off-screen", (page) => {
    const v = planViews(page, "shopee", WIN)[0]!;
    expect(v.attached).toBe(true);
    expect(v.bounds.x + v.bounds.width).toBeLessThanOrEqual(0);
    expect(v.bounds).toEqual({ ...visibleBounds(WIN), x: OFFSCREEN_X });
    expect(v.bounds.width).toBeGreaterThan(0);
  });

  it("never gives a negative size for a tiny window", () => {
    const b = visibleBounds({ width: 50, height: 20 });
    expect(b.width).toBe(0);
    expect(b.height).toBe(0);
  });

  it("keeps the style.css sizes equal to the constants main uses", () => {
    const css = readFileSync(join(__dirname, "..", "src", "renderer", "style.css"), "utf8");
    expect(css).toContain(`--sidebar-w: ${SIDEBAR_WIDTH}px`);
    expect(css).toContain(`--strip-h: ${STRIP_HEIGHT}px`);
    expect(css).toContain(`--acctbar-h: ${ACCOUNT_BAR_HEIGHT}px`);
  });

  it("main checks the sender and the page on the page channel", () => {
    const src = readFileSync(join(__dirname, "..", "src", "main", "index.ts"), "utf8");
    expect(src).toMatch(/ipcMain\.handle\(CH\.pageSet, \(e, page: unknown\) => \{\s*if \(!trusted\(e\) \|\| !isPage\(page\)\) throw new Error\("rejected"\);/);
  });
});

const product = (o: Partial<Product>): Product => ({ id: "shopee:1", platform: "shopee", itemId: "1", shopId: "9", title: "x", priceTHB: 100, priceBeforeTHB: null, commissionRate: 0.1, commissionTHB: 10, sold: 10, historicalSold: null, stock: 5, rating: 4.8, ratingCount: 3, shopName: "ร้านเอ", shopRating: 4.9, catId: 1, images: [], productUrl: null, affiliateLink: null, isAdult: false, collectedAt: "2026-10-01T00:00:00Z", ...o });
const row = (rank: number, o: Partial<ProductRow> & { p?: Partial<Product> } = {}): ProductRow => ({
  rank,
  score: 100 - rank,
  reason: "",
  clippedAt: null,
  firstSeenAt: "2026-10-01T00:00:00Z",
  lastSeenAt: "2026-10-01T00:00:00Z",
  ...o,
  product: product({ id: `shopee:${rank}`, title: `สินค้า ${rank}`, ...o.p }),
});
const rows: ProductRow[] = [
  row(1, { p: { title: "หูฟังบลูทูธ", commissionTHB: 5, sold: 900 }, lastSeenAt: "2026-10-02T00:00:00Z" }),
  row(2, { p: { title: "เคสโทรศัพท์", commissionTHB: 40, sold: null, shopName: null }, clippedAt: "2026-10-05T00:00:00Z", lastSeenAt: "2026-10-09T00:00:00Z" }),
  row(3, { p: { title: "พัดลมพกพา", commissionTHB: 20, sold: 50, shopName: "Fan Shop" }, lastSeenAt: "2026-10-04T00:00:00Z" }),
];
const ids = (rs: ProductRow[]) => rs.map((r) => r.product.id.replace("shopee:", ""));

describe("product list helpers", () => {
  const base = { query: "", filter: "all", sort: "score" } as const;

  it("filters by whether a clip was made", () => {
    expect(ids(visibleRows(rows, base))).toEqual(["1", "2", "3"]);
    expect(ids(visibleRows(rows, { ...base, filter: "todo" }))).toEqual(["1", "3"]);
    expect(ids(visibleRows(rows, { ...base, filter: "done" }))).toEqual(["2"]);
  });

  it("searches the title and the shop name, ignoring case and outer spaces", () => {
    expect(ids(visibleRows(rows, { ...base, query: "  เคส " }))).toEqual(["2"]);
    expect(ids(visibleRows(rows, { ...base, query: "fan shop" }))).toEqual(["3"]);
    expect(visibleRows(rows, { ...base, query: "ไม่มีสินค้านี้" })).toEqual([]);
  });

  it("sorts by commission, sales (missing last) and last seen, newest first", () => {
    expect(ids(visibleRows(rows, { ...base, sort: "commission" }))).toEqual(["2", "3", "1"]);
    expect(ids(visibleRows(rows, { ...base, sort: "sold" }))).toEqual(["1", "3", "2"]);
    expect(ids(visibleRows(rows, { ...base, sort: "lastSeen" }))).toEqual(["2", "3", "1"]);
    expect(ids(visibleRows([...rows].reverse(), base))).toEqual(["1", "2", "3"]);
  });

  it("does not change the list it is given", () => {
    const copy = [...rows];
    visibleRows(rows, { ...base, sort: "sold" });
    expect(rows).toEqual(copy);
  });

  it("the last scan is the newest time any product was read", () => {
    expect(lastScanAt(rows)).toBe("2026-10-09T00:00:00Z");
    expect(lastScanAt([])).toBeNull();
  });
});

const view = (phase: ClipPhase, o: Partial<ClipView> = {}): ClipView => ({ productId: `shopee:${phase}`, itemId: "1", phase, message: "", costUsd: 0, ...o });
const idle: ScanState = { running: false, page: 0, newCount: 0, seenCount: 0, target: 100, reason: null };

describe("clips helpers", () => {
  it("maps every phase to one of four badges", () => {
    expect(clipStatusOf("running")).toBe("making");
    expect(clipStatusOf("resuming")).toBe("making");
    expect(clipStatusOf("done")).toBe("done");
    expect(clipStatusOf("paused")).toBe("paused");
    expect(clipStatusOf("failed")).toBe("failed");
    expect(clipStatusOf("needs_reconcile")).toBe("failed");
  });

  it("filters clips by status", () => {
    const views = [view("running"), view("done"), view("paused"), view("failed"), view("needs_reconcile")];
    expect(filterClips(views, "all")).toHaveLength(5);
    expect(filterClips(views, "failed").map((v) => v.phase)).toEqual(["failed", "needs_reconcile"]);
    expect(filterClips(views, "making")).toHaveLength(1);
  });

  it("offers the raw clip next to the one with text only when both can exist", () => {
    expect(videoSources({})).toEqual([]);
    expect(videoSources({ videoId: "job1", jobId: "job1" })).toEqual([{ id: "job1", label: "ต้นฉบับ" }]);
    expect(videoSources({ videoId: "job1.overlay", jobId: "job1" }).map((s) => s.id)).toEqual(["job1.overlay", "job1"]);
    expect(videoSources({ videoId: "job2.overlay" }).map((s) => s.id)).toEqual(["job2.overlay", "job2"]);
  });
});

describe("status strip", () => {
  it("reports running work in Thai", () => {
    const s = statusOf({ ...idle, running: true, page: 3 }, [view("running"), view("resuming"), view("done")]);
    expect(s.work).toEqual(["กำลังสแกน หน้า 3", "กำลังสร้างคลิป 2 ตัว"]);
    expect(s.alerts).toEqual([]);
    expect(statusOf({ ...idle, running: true, page: 0 }, []).work).toEqual(["กำลังสแกน หน้า 1"]);
  });

  it("raises an alert with the page to jump to", () => {
    const login = statusOf({ ...idle, reason: STOP_TEXT["login"]! }, []);
    expect(login.alerts.map((a) => [a.id, a.page])).toEqual([["scan-login", "account"]]);
    const captcha = statusOf({ ...idle, reason: STOP_TEXT["captcha"]! }, []);
    expect(captcha.alerts.map((a) => [a.id, a.page])).toEqual([["scan-captcha", "account"]]);
    const clips = statusOf(idle, [view("failed"), view("needs_reconcile"), view("paused")]);
    expect(clips.alerts.map((a) => [a.id, a.page, a.clipFilter])).toEqual([
      ["clip-failed", "clips", "failed"],
      ["clip-paused", "clips", "paused"],
    ]);
    expect(clips.alerts[0]!.text).toBe("คลิปล้มเหลว 2 ตัว");
  });

  it("a scan stop that is not about login or captcha is not an alert, and a running scan hides an old stop", () => {
    expect(statusOf({ ...idle, reason: STOP_TEXT["enough"]! }, []).alerts).toEqual([]);
    expect(statusOf({ ...idle, running: true, reason: STOP_TEXT["login"]! }, []).alerts).toEqual([]);
  });

  it("reads the scanner's own stop texts", () => {
    for (const [key, text] of Object.entries(STOP_TEXT)) expect(scanStopKind(text), key).toBe(key === "login" ? "login" : key === "captcha" ? "captcha" : null);
    expect(scanStopKind(null)).toBeNull();
  });
});

describe("getting-started checklist", () => {
  const empty = { keySet: false, productsTotal: 0, scanPages: 0, views: [], rows: [] };

  it("starts at the API key and moves on as real state changes", () => {
    expect(checklistOf(empty).current).toBe("key");
    expect(checklistOf({ ...empty, keySet: true }).current).toBe("login");
    expect(checklistOf({ ...empty, keySet: true, scanPages: 1 }).current).toBe("scan");
    const withProducts = checklistOf({ ...empty, keySet: true, productsTotal: 5, rows: [rows[0]!] });
    expect(withProducts.steps.map((s) => s.done)).toEqual([true, true, true, false]);
    expect(withProducts.current).toBe("clip");
  });

  it("is finished once a clip exists (done job or a clipped product), which hides the list", () => {
    const done = { ...empty, keySet: true, productsTotal: 5 };
    expect(checklistOf({ ...done, views: [view("done")] }).current).toBeNull();
    expect(checklistOf({ ...done, rows: [rows[1]!] }).current).toBeNull();
    expect(checklistOf({ ...done, views: [view("failed"), view("running")] }).current).toBe("clip");
  });

  it("gives every step a one-click action", () => {
    expect(checklistOf(empty).steps.map((s) => s.action)).toEqual(["ไปตั้งค่า", "ไปที่บัญชี", "เริ่มสแกน", "ดูสินค้า"]);
  });
});
