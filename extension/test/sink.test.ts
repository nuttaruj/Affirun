import { IDBFactory } from "fake-indexeddb";
import { describe, expect, it, vi } from "vitest";
import { listProducts, openDb, upsertProducts } from "../lib/db";
import { createPageSink } from "../lib/sink";
import { NOW } from "./clock";
import fixture from "./fixtures/shopee-product-list.json" with { type: "json" };

const list = fixture.data.list;

describe("page sink", () => {
  it("normalizes and saves every page on its own and sums the counts", async () => {
    const db = await openDb("t", new IDBFactory());
    const sink = createPageSink((p) => upsertProducts(db, p, NOW), () => NOW);
    expect(await sink.push(1, list.slice(0, 6))).toBe(true);
    expect(await sink.push(2, list.slice(6))).toBe(true);
    expect(sink.result).toEqual({ saved: 10, skipped: 1, pagesSaved: 2 });
    expect(await listProducts(db)).toHaveLength(10);
  });

  it("keeps earlier pages, names the failed page and refuses later ones", async () => {
    const save = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("quota"));
    const sink = createPageSink(save, () => NOW);
    expect(await sink.push(1, list.slice(0, 2))).toBe(true);
    expect(await sink.push(2, list.slice(2, 4))).toBe(false);
    expect(await sink.push(3, list.slice(4, 6))).toBe(false);
    expect(save).toHaveBeenCalledTimes(2);
    expect(sink.result).toMatchObject({ saved: 2, pagesSaved: 1, failed: { page: 2 } });
    expect((sink.result.failed?.error as Error).message).toBe("quota");
  });
});
