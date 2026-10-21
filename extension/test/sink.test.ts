import { IDBFactory } from "fake-indexeddb";
import { describe, expect, it, vi } from "vitest";
import { listProducts, openDb, upsertProducts } from "../lib/db";
import { createCaptureHandler, getRoundStart, resetRound, type KeyValueStore } from "../lib/sink";
import { NOW } from "./clock";
import fixture from "./fixtures/shopee-product-list.json" with { type: "json" };

const list = fixture.data.list;
const memStore = (): KeyValueStore => {
  const m: Record<string, unknown> = {};
  return { get: async () => ({ ...m }), set: async (i) => void Object.assign(m, i) };
};
const goodSender = { id: "me", tab: { id: 7, url: "https://affiliate.shopee.co.th/offer/product_offer" } };

async function setup() {
  const db = await openDb("t", new IDBFactory());
  const notify = vi.fn().mockResolvedValue(undefined);
  const store = memStore();
  const handle = createCaptureHandler({ selfId: "me", save: (p, now) => upsertProducts(db, p, now), notify, store, now: () => NOW });
  return { db, notify, store, handle };
}

describe("capture handler (background)", () => {
  it("normalizes, upserts, sets the round start once and notifies the panel", async () => {
    const { db, notify, store, handle } = await setup();
    expect(await handle({ type: "capture", items: list, listParams: {} }, goodSender)).toBe(true);
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ type: "captured", added: 10, updated: 0, skipped: 1, tabId: 7, batchId: 1 }));
    expect(await listProducts(db)).toHaveLength(10);
    expect(await getRoundStart(store)).toBe(NOW.toISOString());
    await handle({ type: "capture", items: list, listParams: {} }, goodSender);
    expect(notify).toHaveBeenLastCalledWith(expect.objectContaining({ added: 0, updated: 10, skipped: 1, tabId: 7, batchId: 2 }));
  });

  it("drops a message from another extension, another tab url, or a wrong shape", async () => {
    const { db, notify, handle } = await setup();
    const msg = { type: "capture", items: list, listParams: {} };
    expect(await handle(msg, { ...goodSender, id: "other" })).toBe(false);
    expect(await handle(msg, { id: "me", tab: { url: "https://evil.example/" } })).toBe(false);
    expect(await handle(msg, { id: "me", tab: { url: "https://affiliate.shopee.co.th.evil.example/" } })).toBe(false);
    expect(await handle(msg, { id: "me" })).toBe(false);
    expect(await handle({ type: "capture", items: "x" }, goodSender)).toBe(false);
    expect(await handle({ type: "other" }, goodSender)).toBe(false);
    expect(await listProducts(db)).toHaveLength(0);
    expect(notify).not.toHaveBeenCalled();
  });

  it("still saves when the panel is closed (notify rejects)", async () => {
    const { db, notify, handle } = await setup();
    notify.mockRejectedValue(new Error("Receiving end does not exist"));
    expect(await handle({ type: "capture", items: list, listParams: {} }, goodSender)).toBe(true);
    expect(await listProducts(db)).toHaveLength(10);
  });

  it("resetRound replaces the round start", async () => {
    const store = memStore();
    await resetRound(store, NOW);
    expect(await getRoundStart(store)).toBe(NOW.toISOString());
  });
});
