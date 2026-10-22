import { describe, expect, it } from "vitest";
import { normalize } from "../src/core/research/shopee";
import { scoreOf } from "../src/core/research/score";
import { ProductStore } from "../src/core/store/productStore";
import fixture from "./fixtures/shopee-product-list.json" with { type: "json" };
import { memoryIO } from "./helpers";

const T0 = new Date("2026-10-22T10:00:00Z");
const T1 = new Date("2026-10-22T11:00:00Z");
const products = normalize(fixture, T0).products;

describe("ProductStore", () => {
  it("inserts, then updates in place by id and keeps firstSeenAt", async () => {
    const io = memoryIO();
    const store = new ProductStore(io, T0);
    expect(await store.upsert(products, T0)).toEqual({ added: 10, updated: 0 });
    expect(await store.upsert(products.slice(0, 3), T1)).toEqual({ added: 0, updated: 3 });
    const saved = JSON.parse(io.text!).products as Array<{ id: string; firstSeenAt: string; lastSeenAt: string }>;
    expect(saved).toHaveLength(10);
    const first = saved.find((p) => p.id === products[0]!.id)!;
    expect(first.firstSeenAt).toBe(T0.toISOString());
    expect(first.lastSeenAt).toBe(T1.toISOString());
  });

  it("list returns the plain products for the clip engine", async () => {
    const store = new ProductStore(memoryIO(), T0);
    await store.upsert(products, T0);
    const list = await store.list();
    expect(list).toHaveLength(10);
    expect(list.map((p) => p.id).sort()).toEqual(products.map((p) => p.id).sort());
    expect(Object.keys(list[0]!)).not.toContain("clippedAt");
  });

  it("a product with a clip stays in the list flagged with clippedAt, and the flag goes when the clip is gone", async () => {
    const store = new ProductStore(memoryIO(), T0);
    await store.upsert(products, T0);
    const all = await store.snapshot();
    const top = all.rows[0]!.product.id;
    const at = new Date().toISOString();
    const flagged = await store.snapshot(new Map([[top, at]]));
    expect(flagged.rows).toHaveLength(all.rows.length);
    expect(flagged.rows.find((r) => r.product.id === top)!.clippedAt).toBe(at);
    expect(flagged.rows.filter((r) => r.clippedAt !== null)).toHaveLength(1);
    expect((await store.snapshot(new Map())).rows.every((r) => r.clippedAt === null)).toBe(true);
  });

  it("each row carries when the product was first and last seen", async () => {
    const store = new ProductStore(memoryIO(), T0);
    await store.upsert(products, T0);
    const id = (await store.snapshot()).rows[0]!.product.id;
    await store.upsert(products.filter((p) => p.id === id), T1);
    const row = (await store.snapshot()).rows.find((r) => r.product.id === id)!;
    expect([row.firstSeenAt, row.lastSeenAt]).toEqual([T0.toISOString(), T1.toISOString()]);
  });

  it("ranks by the ported score and drops products that cannot be scored", async () => {
    const store = new ProductStore(memoryIO(), T0);
    await store.upsert(products, T0);
    const { rows } = await store.snapshot();
    // select() also skips adult and out-of-stock items, as the extension panel does.
    const scorable = products.filter((p) => scoreOf(p) !== null && !p.isAdult && p.stock !== 0);
    expect(rows).toHaveLength(scorable.length);
    expect(rows[0]!.score).toBe(Math.max(...scorable.map((p) => scoreOf(p)!)));
    expect(rows[0]!.reason).toContain("ค่าคอม");
  });

  it("counts only products seen since the round started", async () => {
    const store = new ProductStore(memoryIO(), T1);
    await store.upsert(products, T0); // seen before this round
    expect((await store.snapshot()).roundCount).toBe(0);
    await store.upsert(products.slice(0, 4), new Date("2026-10-22T11:30:00Z"));
    const s = await store.snapshot();
    expect(s.roundCount).toBe(4);
    expect(s.total).toBe(10);
    expect(s.lastAt).toBe("2026-10-22T11:30:00.000Z");
  });

  it("reloads from disk", async () => {
    const io = memoryIO();
    await new ProductStore(io, T0).upsert(products, T0);
    const again = new ProductStore(io, T1);
    expect((await again.snapshot()).total).toBe(10);
  });

  it("leaves memory unchanged when the write fails, and the next call works", async () => {
    const io = memoryIO();
    const store = new ProductStore(io, T0);
    io.failNext = true;
    await expect(store.upsert(products, T0)).rejects.toThrow("disk full");
    expect((await store.snapshot()).total).toBe(0);
    await store.upsert(products, T0);
    expect((await store.snapshot()).total).toBe(10);
  });

  it("rejects an unknown file format instead of overwriting it", async () => {
    const store = new ProductStore(memoryIO(JSON.stringify({ version: 99, products: [] })), T0);
    await expect(store.upsert(products, T0)).rejects.toThrow("unknown format");
  });

  it("sends the renderer normalized products only: no timestamps of ours, no raw response keys", async () => {
    const store = new ProductStore(memoryIO(), T0);
    await store.upsert(products, T0);
    const row = (await store.snapshot()).rows[0]!;
    expect(Object.keys(row.product)).not.toContain("firstSeenAt");
    expect(Object.keys(row.product)).not.toContain("batch_item_for_item_card_full");
    expect(JSON.stringify(row)).not.toContain("item_id");
  });
});
