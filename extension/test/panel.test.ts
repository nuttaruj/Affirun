import { IDBFactory } from "fake-indexeddb";
import { describe, expect, it, vi } from "vitest";
import { clipCooldowns, withCooldown } from "../lib/clip/cooldown";
import { clearProducts, listProducts, openDb, putJob, putVideo, upsertProducts } from "../lib/db";
import { normalize } from "../lib/research/shopee";
import { select } from "../lib/research/score";
import { clearAll, createCaptureHandler, getBatch, recordBatch, resetRound, refreshTab, syncPanelForTab, viewCandidates, wirePanel, type KeyValueStore } from "../lib/sink";
import { DAY, NOW } from "./clock";
import fixture from "./fixtures/shopee-product-list.json" with { type: "json" };

const list = fixture.data.list;
const EXPECTED_PAGE = 3;
const memStore = (): KeyValueStore => {
  const m: Record<string, unknown> = {};
  return { get: async () => ({ ...m }), set: async (i) => void Object.assign(m, i) };
};
const sender = (id: number) => ({ id: "me", tab: { id, url: "https://affiliate.shopee.co.th/offer/product_offer" } });

describe("side panel only on affiliate tabs", () => {
  it("enables per tab for an affiliate url and disables for anything else or unreadable", async () => {
    const setOptions = vi.fn().mockResolvedValue(undefined);
    await syncPanelForTab({ setOptions }, 1, "https://affiliate.shopee.co.th/offer/product_offer");
    await syncPanelForTab({ setOptions }, 2, "https://example.com/");
    await syncPanelForTab({ setOptions }, 3, undefined);
    await syncPanelForTab({ setOptions }, 4, "https://affiliate.shopee.co.th.evil.example/");
    expect(setOptions.mock.calls.map((c) => c[0])).toEqual([
      { tabId: 1, path: "sidepanel.html", enabled: true },
      { tabId: 2, enabled: false },
      { tabId: 3, enabled: false },
      { tabId: 4, enabled: false },
    ]);
  });
});

describe("refresh", () => {
  it("reloads exactly the bound tab and does nothing without one", async () => {
    const reload = vi.fn().mockResolvedValue(undefined);
    expect(await refreshTab(reload, 42)).toBe(true);
    expect(reload).toHaveBeenCalledExactlyOnceWith(42);
    expect(await refreshTab(reload, null)).toBe(false);
    expect(reload).toHaveBeenCalledTimes(1);
  });
});

describe("page view", () => {
  it("keeps one batch per tab, counting up, and filters to the latest batch ranked by score", async () => {
    const db = await openDb("p", new IDBFactory());
    const store = memStore();
    const notify = vi.fn().mockResolvedValue(undefined);
    const handle = createCaptureHandler({ selfId: "me", save: (p, now) => upsertProducts(db, p, now), notify, store, now: () => NOW });
    await handle({ type: "capture", items: list, listParams: {} }, sender(1));
    await handle({ type: "capture", items: list.slice(0, 3), listParams: {} }, sender(1));
    await handle({ type: "capture", items: list.slice(5, 7), listParams: {} }, sender(2));
    expect((await getBatch(store, 1))?.batchId).toBe(2);
    expect((await getBatch(store, 2))?.batchId).toBe(1);
    expect(await getBatch(store, 9)).toBeNull();

    const all = await listProducts(db);
    const b1 = await getBatch(store, 1);
    const page = select(viewCandidates(all, "page", b1), { perShop: Infinity });
    expect(b1!.itemIds).toEqual(list.slice(0, 3).map((i) => `shopee:${i.item_id}`));
    expect(page.length).toBeGreaterThan(0);
    expect(page.length).toBe(EXPECTED_PAGE);
    expect(new Set(page.map((r) => r.product.id))).toEqual(new Set(b1!.itemIds.filter((id) => page.some((r) => r.product.id === id))));
    // products only seen in the first (replaced) batch or on another tab are not on this page
    const stale = list.slice(3).map((i) => `shopee:${i.item_id}`);
    expect(page.some((r) => stale.includes(r.product.id))).toBe(false);
    expect(page.map((r) => r.score)).toEqual([...page.map((r) => r.score)].sort((a, b) => b - a));
    expect(viewCandidates(all, "all", b1)).toHaveLength(all.length);
    expect(viewCandidates(all, "page", null)).toEqual([]);
  });

  it("serializes concurrent captures so batch ids do not collide", async () => {
    const db = await openDb("q", new IDBFactory());
    const store = memStore();
    const handle = createCaptureHandler({ selfId: "me", save: (p, now) => upsertProducts(db, p, now), notify: vi.fn(), store, now: () => NOW });
    await Promise.all([handle({ type: "capture", items: list, listParams: {} }, sender(1)), handle({ type: "capture", items: list, listParams: {} }, sender(1))]);
    expect((await getBatch(store, 1))?.batchId).toBe(2);
  });

  it("drops a capture with no tab id", async () => {
    const handle = createCaptureHandler({ selfId: "me", save: vi.fn(), notify: vi.fn(), store: memStore() });
    expect(await handle({ type: "capture", items: list }, { id: "me", tab: { url: "https://affiliate.shopee.co.th/x" } })).toBe(false);
  });
});

describe("empty response", () => {
  it("keeps the previous batch when a response has no valid products", async () => {
    const db = await openDb("e", new IDBFactory());
    const store = memStore();
    const handle = createCaptureHandler({ selfId: "me", save: (p, now) => upsertProducts(db, p, now), notify: vi.fn(), store, now: () => NOW });
    await handle({ type: "capture", items: list.slice(0, 3), listParams: {} }, sender(1));
    const before = await getBatch(store, 1);
    await handle({ type: "capture", items: [], listParams: {} }, sender(1));
    expect(await getBatch(store, 1)).toEqual(before);
  });
});

describe("background wiring", () => {
  const mk = (tabs: Array<{ id?: number; url?: string }> = []) => {
    const cbs: Record<string, (...a: never[]) => void> = {};
    const reg = (k: string) => ({ addListener: (cb: (...a: never[]) => void) => void (cbs[k] = cb) });
    const setOptions = vi.fn().mockResolvedValue(undefined);
    const store = memStore();
    const get = vi.fn(async (id: number) => ({ url: id === 5 ? "https://affiliate.shopee.co.th/x" : "https://example.com/" }));
    const query = vi.fn().mockResolvedValue(tabs);
    const syncAll = wirePanel({
      sidePanel: { setOptions },
      store,
      tabs: { query, get, onUpdated: reg("updated"), onActivated: reg("activated"), onRemoved: reg("removed") } as never,
    });
    return { cbs, setOptions, store, syncAll, query };
  };
  const flush = () => new Promise((r) => setTimeout(r, 0));

  it("onUpdated and onActivated set the panel options for that tab", async () => {
    const { cbs, setOptions } = mk();
    (cbs.updated as (...a: unknown[]) => void)(3, {}, { url: "https://affiliate.shopee.co.th/offer" });
    (cbs.activated as (...a: unknown[]) => void)({ tabId: 5 });
    (cbs.activated as (...a: unknown[]) => void)({ tabId: 6 });
    await flush();
    expect(setOptions.mock.calls.map((c) => c[0])).toEqual([
      { tabId: 3, path: "sidepanel.html", enabled: true },
      { tabId: 5, path: "sidepanel.html", enabled: true },
      { tabId: 6, enabled: false },
    ]);
  });

  it("onRemoved prunes only that tab's batch", async () => {
    const { cbs, store } = mk();
    const db = await openDb("w", new IDBFactory());
    const handle = createCaptureHandler({ selfId: "me", save: (p, now) => upsertProducts(db, p, now), notify: vi.fn(), store, now: () => NOW });
    await handle({ type: "capture", items: list.slice(0, 2), listParams: {} }, sender(1));
    await handle({ type: "capture", items: list.slice(0, 2), listParams: {} }, sender(2));
    (cbs.removed as (...a: unknown[]) => void)(1);
    await flush();
    expect(await getBatch(store, 1)).toBeNull();
    expect((await getBatch(store, 2))?.batchId).toBe(1);
  });

  it("syncAll covers every tab and survives a failing tabs.query", async () => {
    const ok = mk([{ id: 1, url: "https://affiliate.shopee.co.th/a" }, { id: 2 }, {}]);
    ok.syncAll();
    await flush();
    expect(ok.setOptions.mock.calls.map((c) => c[0])).toEqual([{ tabId: 1, path: "sidepanel.html", enabled: true }, { tabId: 2, enabled: false }]);
    const bad = mk();
    bad.query.mockRejectedValue(new Error("boom"));
    expect(() => bad.syncAll()).not.toThrow();
    await flush();
    expect(bad.setOptions).not.toHaveBeenCalled();
  });
});

describe("clear all", () => {
  it("clears products, then resets round and batches, then reloads the given tab", async () => {
    const db = await openDb("c", new IDBFactory());
    const store = memStore();
    const handle = createCaptureHandler({ selfId: "me", save: (p, now) => upsertProducts(db, p, now), notify: vi.fn(), store, now: () => NOW });
    await handle({ type: "capture", items: list, listParams: {} }, sender(1));
    await handle({ type: "capture", items: list, listParams: {} }, sender(2));
    const order: string[] = [];
    const later = new Date(NOW.getTime() + 1000);
    const reload = vi.fn(async (id: number) => void order.push(`reload:${id}`));
    const ok = await clearAll({
      clearProducts: async () => {
        await clearProducts(db);
        order.push("clear");
      },
      store,
      reload,
      tabId: 1,
      now: later,
    });
    expect(ok).toEqual({ reloaded: true, resetFailed: false });
    expect(order).toEqual(["clear", "reload:1"]);
    expect(await listProducts(db)).toEqual([]);
    expect(await getBatch(store, 1)).toBeNull();
    expect(await getBatch(store, 2)).toBeNull();
    expect((await store.get("affirun:roundStart"))["affirun:roundStart"]).toBe(later.toISOString());
  });

  it("without a bound tab it still clears and reloads nothing; not calling it (cancel) deletes nothing", async () => {
    const db = await openDb("d", new IDBFactory());
    const store = memStore();
    const handle = createCaptureHandler({ selfId: "me", save: (p, now) => upsertProducts(db, p, now), notify: vi.fn(), store, now: () => NOW });
    await handle({ type: "capture", items: list, listParams: {} }, sender(1));
    const reload = vi.fn();
    expect(await listProducts(db)).toHaveLength(10); // cancel path: clearAll never runs
    expect(await getBatch(store, 1)).not.toBeNull();
    expect(await clearAll({ clearProducts: () => clearProducts(db), store, reload, tabId: null })).toEqual({ reloaded: false, resetFailed: false });
    expect(reload).not.toHaveBeenCalled();
    expect(await listProducts(db)).toEqual([]);
  });

  it("a failing clearProducts rejects before any reset or reload", async () => {
    const store = memStore();
    await resetRound(store, NOW);
    await recordBatch(store, 1, ["shopee:1"]);
    const reload = vi.fn();
    await expect(clearAll({ clearProducts: () => Promise.reject(new Error("db locked")), store, reload, tabId: 1, now: new Date(NOW.getTime() + 5000) })).rejects.toThrow("db locked");
    expect(reload).not.toHaveBeenCalled();
    expect((await store.get("affirun:roundStart"))["affirun:roundStart"]).toBe(NOW.toISOString());
    expect((await getBatch(store, 1))?.itemIds).toEqual(["shopee:1"]);
  });

  it("session writes failing after the clear still reload and report resetFailed", async () => {
    const store: KeyValueStore = { get: async () => ({}), set: async () => Promise.reject(new Error("quota")) };
    const cleared = vi.fn().mockResolvedValue(undefined);
    const reload = vi.fn().mockResolvedValue(undefined);
    expect(await clearAll({ clearProducts: cleared, store, reload, tabId: 4 })).toEqual({ reloaded: true, resetFailed: true });
    expect(cleared).toHaveBeenCalledTimes(1);
    expect(reload).toHaveBeenCalledExactlyOnceWith(4);
  });

  it("the 14-day cooldown survives clearing products (it comes from jobs)", async () => {
    const db = await openDb("cd", new IDBFactory());
    const { products } = normalize(fixture, NOW);
    await upsertProducts(db, products, NOW);
    const id = products[0]!.id;
    const job = (over: Record<string, unknown>) => ({ id: "j", productId: id, itemId: products[0]!.itemId, status: "done", state: "done", createdAt: NOW.toISOString(), segments: [], seconds: 20, requestedSeconds: 20, costUsd: 1, costEstimated: true, ...over });
    await putJob(db, job({}) as never);
    await putVideo(db, { id: "j", jobId: "j", blob: new Blob(["x"]), createdAt: NOW.toISOString() });
    await putJob(db, job({ id: "gone", dismissed: true, productId: products[1]!.id }) as never);
    await clearProducts(db);
    await upsertProducts(db, products, new Date(NOW.getTime() + DAY)); // re-captured a day later
    const soon = new Date(NOW.getTime() + 2 * DAY);
    const ranked = select(withCooldown(await listProducts(db), await clipCooldowns(db)), { perShop: Infinity, now: soon });
    expect(ranked.some((r) => r.product.id === id)).toBe(false);
    expect(ranked.some((r) => r.product.id === products[1]!.id)).toBe(true); // dismissed clip: no cooldown
    const later = select(withCooldown(await listProducts(db), await clipCooldowns(db)), { perShop: Infinity, now: new Date(NOW.getTime() + 15 * DAY) });
    expect(later.some((r) => r.product.id === id)).toBe(true);
  });
});
