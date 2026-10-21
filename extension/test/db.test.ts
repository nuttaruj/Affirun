import { IDBFactory } from "fake-indexeddb";
import { describe, expect, it } from "vitest";
import { getJob, getVideo, listJobs, listProducts, markClipped, openDb, putJob, putVideo, upsertProducts } from "../lib/db";
import { normalize } from "../lib/research/shopee";
import { select } from "../lib/research/score";
import fixture from "./fixtures/shopee-product-list.json" with { type: "json" };

const NOW = new Date("2026-10-21T00:00:00Z");
const DAY = 86_400_000;
const at = (ms: number) => new Date(NOW.getTime() + ms);
const { products } = normalize(fixture, NOW);

describe("db", () => {
  it("upserts without duplicates and keeps firstSeenAt and clippedAt", async () => {
    const f = new IDBFactory();
    const db = await openDb("t", f);
    expect(await upsertProducts(db, products, at(DAY / 24))).toEqual({ added: 10, updated: 0 });
    await markClipped(db, "shopee:9000001", at(DAY / 12));
    expect(await upsertProducts(db, products, at(DAY))).toEqual({ added: 0, updated: 10 });
    const all = await listProducts(db);
    expect(all).toHaveLength(10);
    expect(all.find((p) => p.id === "shopee:9000001")).toMatchObject({
      firstSeenAt: at(DAY / 24).toISOString(),
      lastSeenAt: at(DAY).toISOString(),
      clippedAt: at(DAY / 12).toISOString(),
    });
    await expect(markClipped(db, "shopee:1")).rejects.toThrow(/unknown product/);
  });

  it("survives close and reopen, and the clip cooldown applies to stored products", async () => {
    const f = new IDBFactory();
    const db = await openDb("t", f);
    await upsertProducts(db, products, NOW);
    await markClipped(db, "shopee:9000002", NOW);
    db.close();
    const again = await openDb("t", f);
    const all = await listProducts(again);
    expect(all).toHaveLength(10);
    expect(select(all, { now: NOW }).map((r) => r.product.id)).not.toContain("shopee:9000002");
  });

  it("saves a page all or nothing", async () => {
    const f = new IDBFactory();
    const db = await openDb("t", f);
    const bad = [products[0]!, { ...products[1]!, id: Symbol("x") as unknown as string }];
    await expect(upsertProducts(db, bad, NOW)).rejects.toBeDefined();
    expect(await listProducts(db)).toEqual([]);
  });

  it("stores jobs and video blobs", async () => {
    const f = new IDBFactory();
    const db = await openDb("t", f);
    await putJob(db, { id: "j1", productId: "shopee:1", status: "queued", createdAt: NOW.toISOString() });
    expect(await getJob(db, "j1")).toMatchObject({ status: "queued" });
    expect(await listJobs(db)).toHaveLength(1);
    await putVideo(db, { id: "v1", jobId: "j1", blob: new Blob(["abc"], { type: "video/mp4" }), createdAt: NOW.toISOString() });
    const v = await getVideo(db, "v1");
    expect(v?.blob.size).toBe(3);
    expect(await getVideo(db, "none")).toBeUndefined();
  });
});
