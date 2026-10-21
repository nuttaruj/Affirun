import { IDBFactory } from "fake-indexeddb";
import { describe, expect, it, vi } from "vitest";
import { listProducts, openDb, upsertProducts } from "../lib/db";
import { select } from "../lib/research/score";
import { createCaptureHandler, getBatch, refreshTab, syncPanelForTab, viewCandidates, type KeyValueStore } from "../lib/sink";
import { NOW } from "./clock";
import fixture from "./fixtures/shopee-product-list.json" with { type: "json" };

const list = fixture.data.list;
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
    expect(page.length).toBeLessThanOrEqual(3);
    expect(page.every((r) => b1!.itemIds.includes(r.product.id))).toBe(true);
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
