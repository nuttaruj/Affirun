import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { main as pickMain } from "../../scripts/research-pick.js";
import { loadProduct } from "../../scripts/make-clip.js";
import { ExportExistsError, exportProduct, isAllowedImageUrl, slugFor } from "../../src/research/export.js";
import { select } from "../../src/research/score.js";
import { normalize, parseRate, type Product } from "../../src/research/shopee.js";
import { loadStore, markExported, upsert } from "../../src/research/store.js";
import fixture from "../fixtures/shopee-product-list.json" with { type: "json" };

const NOW = new Date("2026-10-21T00:00:00Z");
const DAY = 86_400_000;
const atOffset = (ms: number) => new Date(NOW.getTime() + ms);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(20)]);
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(20)]);

let tmp: string;
beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), "affirun-research-"));
});
afterEach(() => rm(tmp, { recursive: true, force: true }));

const byId = (id: string) => normalize(fixture, NOW).products.find((p) => p.id === id)!;

describe("normalize", () => {
  it("converts price, rate and commission, and skips items that fail the schema", () => {
    const { products, skipped } = normalize(fixture, NOW);
    expect(skipped).toBe(1);
    expect(products).toHaveLength(10);
    const p = byId("shopee:9000001");
    expect(p).toMatchObject({
      itemId: "9000001",
      shopId: "1001",
      priceTHB: 274,
      priceBeforeTHB: 350,
      commissionRate: 0.11,
      commissionTHB: 30.14,
      sold: 47,
      rating: 3.9,
      ratingCount: 16,
      catId: 100636,
      isAdult: false,
      collectedAt: NOW.toISOString(),
    });
    expect(p.images[0]).toBe("https://down-tx-th.img.susercontent.com/file/fakeimg9000001a");
    expect(p.affiliateLink).toContain("FAKE9000001");
  });

  it("uses null, never 0, for missing values; zero reviews means no rating", () => {
    expect(byId("shopee:9000010")).toMatchObject({ commissionRate: null, commissionTHB: null });
    const noReviews = byId("shopee:9000009");
    expect(noReviews.rating).toBeNull();
    expect(noReviews.ratingCount).toBe(0);
    const bare = normalize([{ item_id: 5, batch_item_for_item_card_full: { name: "x" } }], NOW).products[0]!;
    expect(bare).toMatchObject({ priceTHB: null, sold: null, stock: null, rating: null, shopId: null, catId: null, images: [] });
  });

  it("accepts a bare list and rejects a response with no list", () => {
    expect(normalize((fixture.data.list), NOW).products).toHaveLength(10);
    expect(() => normalize({ code: 0 })).toThrow(/data\.list/);
  });
});

describe("select", () => {
  const all = () => normalize(fixture, NOW).products;
  const ids = (r: ReturnType<typeof select>) => r.map((x) => x.product.id);

  it("ranks by score and drops adult, no stock, no sold, no commission, and the 4th item of a shop", () => {
    const r = select(all(), { now: NOW });
    expect(ids(r)).toEqual(["shopee:9000002", "shopee:9000003", "shopee:9000005", "shopee:9000001", "shopee:9000009"]);
    expect(r[0]!.score).toBeCloseTo(16.5 * Math.log(501), 6);
    expect(r[3]!.score).toBeCloseTo(30.14 * Math.log(48) * 0.5, 6);
    expect(r[2]!.score).toBeGreaterThan(r[3]!.score);
  });

  it("builds the reason text", () => {
    const r = select(all(), { now: NOW });
    expect(r.find((x) => x.product.id === "shopee:9000001")!.reason).toBe("ค่าคอม ฿30/ชิ้น (11%) · ขายแล้ว 47 · ★3.9 (16 รีวิว)");
    expect(r.find((x) => x.product.id === "shopee:9000009")!.reason).toContain("ยังไม่มีรีวิว");
  });

  it("applies top, category, price, commission and rating filters", () => {
    expect(select(all(), { now: NOW, top: 2 })).toHaveLength(2);
    expect(ids(select(all(), { now: NOW, catId: 100630 }))).toEqual(["shopee:9000009"]);
    expect(ids(select(all(), { now: NOW, minPrice: 200 }))).toEqual(["shopee:9000001", "shopee:9000009"]);
    expect(ids(select(all(), { now: NOW, maxPrice: 200 }))).toEqual(["shopee:9000002", "shopee:9000003", "shopee:9000005"]);
    expect(ids(select(all(), { now: NOW, minCommissionTHB: 20 }))).toEqual(["shopee:9000001", "shopee:9000009"]);
    expect(ids(select(all(), { now: NOW, minRating: 4.5 }))).toEqual(["shopee:9000002", "shopee:9000003", "shopee:9000005"]);
  });

  it("skips a product exported within 14 days and allows it after", () => {
    const at = (ms: number) => all().map((p) => ({ ...p, exportedAt: p.id === "shopee:9000002" ? atOffset(-ms).toISOString() : null }));
    expect(ids(select(at(11 * DAY), { now: NOW }))).not.toContain("shopee:9000002");
    expect(ids(select(at(14 * DAY - 1), { now: NOW }))).not.toContain("shopee:9000002");
    expect(ids(select(at(14 * DAY), { now: NOW }))[0]).toBe("shopee:9000002");
    expect(ids(select(at(20 * DAY), { now: NOW }))[0]).toBe("shopee:9000002");
  });
});

describe("parseRate", () => {
  it("reads a percent string as percent, a bare number <=1 as a fraction and >1 as percent", () => {
    expect(parseRate("11%")).toBe(0.11);
    expect(parseRate("1%")).toBe(0.01);
    expect(parseRate(0.11)).toBe(0.11);
    expect(parseRate("0.11")).toBe(0.11);
    expect(parseRate(11)).toBe(0.11);
    expect(parseRate("11")).toBe(0.11);
    expect(parseRate(-1)).toBeNull();
    expect(parseRate("x")).toBeNull();
    expect(parseRate(null)).toBeNull();
  });
});

describe("store", () => {
  it("upserts without duplicates and keeps firstSeenAt and exportedAt", async () => {
    const path = join(tmp, "data", "products.json");
    const { products } = normalize(fixture, NOW);
    expect(await upsert(products, path, atOffset(DAY / 24))).toEqual({ added: 10, updated: 0 });
    await markExported("shopee:9000001", path, atOffset(DAY / 12));
    const later = atOffset(DAY);
    expect(await upsert(products, path, later)).toEqual({ added: 0, updated: 10 });
    const map = await loadStore(path);
    expect(Object.keys(map)).toHaveLength(10);
    expect(map["shopee:9000001"]).toMatchObject({
      firstSeenAt: atOffset(DAY / 24).toISOString(),
      lastSeenAt: later.toISOString(),
      exportedAt: atOffset(DAY / 12).toISOString(),
    });
    expect((await readdir(join(tmp, "data"))).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  });

  it("rejects a malformed store file", async () => {
    const path = join(tmp, "bad.json");
    await writeFile(path, JSON.stringify({ "shopee:1": { id: "shopee:1", itemId: "../x" } }));
    await expect(loadStore(path)).rejects.toThrow(/not a valid product map/);
    await writeFile(path, "[]");
    await expect(loadStore(path)).rejects.toThrow(/not a valid product map/);
  });

  it("returns an empty map when the file is missing", async () => {
    expect(await loadStore(join(tmp, "none.json"))).toEqual({});
  });
});

describe("exportProduct", () => {
  const okFetch = () =>
    vi.fn(async (url: string | URL | Request) => new Response(String(url).endsWith("a") ? JPEG : PNG, { status: 200 }));
  const samplesDir = () => join(tmp, "samples");

  it("downloads at most 4 images, names them by magic bytes, writes product.json", async () => {
    const fetchImpl = okFetch();
    const p = byId("shopee:9000001");
    const res = await exportProduct(p, { samplesDir: samplesDir(), fetchImpl: fetchImpl as unknown as typeof fetch });
    expect(fetchImpl).toHaveBeenCalledTimes(4);
    expect(res.dir).toBe(join(samplesDir(), "shopee-9000001"));
    expect(res.images).toEqual(["1.jpg", "2.png", "3.png", "4.png"]);
    const json = JSON.parse(await readFile(join(res.dir, "product.json"), "utf8"));
    expect(json).toEqual({
      title: "Fake product 9000001",
      price: 274,
      details: "ร้าน Fake Shop 1001 · ราคาเดิม ฿350 · คะแนน 3.9 (16 รีวิว) · ขายแล้ว 47 ชิ้น",
      sourceUrl: "https://example.test/product/9000001",
      affiliateLink: "https://example.test/aff/FAKE9000001",
      productId: "shopee:9000001",
    });
    const loaded = await loadProduct(res.dir);
    expect(loaded.product.title).toBe(p.title);
    expect(loaded.images.map((f) => f.split("/").pop())).toEqual(["1.jpg", "2.png", "3.png", "4.png"]);
    expect((await readdir(samplesDir())).filter((f) => f.startsWith("."))).toEqual([]);
  });

  it("refuses other hosts without fetching them", async () => {
    const fetchImpl = okFetch();
    const p: Product = { ...byId("shopee:9000001"), images: ["https://evil.example/a.jpg", "http://x.susercontent.com/a", "https://susercontent.com.evil.example/a", "https://down-tx-th.img.susercontent.com/file/ok"] };
    const res = await exportProduct(p, { samplesDir: samplesDir(), fetchImpl: fetchImpl as unknown as typeof fetch });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(res.skipped).toHaveLength(3);
    expect(isAllowedImageUrl("https://evil.example/a.jpg")).toBe(false);
    expect(isAllowedImageUrl("https://a.img.susercontent.com/x")).toBe(true);
    expect(isAllowedImageUrl("https://a.susercontent.com@evil.com/x")).toBe(false);
    expect(isAllowedImageUrl("https://a.susercontent.com:8443/x")).toBe(false);
  });

  it("fails and leaves no folder when no image is usable (bad magic, oversize, http error)", async () => {
    const big = new Response(Buffer.alloc(11 * 1024 * 1024, 0xff), { status: 200 });
    const responses = [new Response(Buffer.from("<html>"), { status: 200 }), big, new Response("no", { status: 404 })];
    const fetchImpl = vi.fn(async () => responses.shift()!);
    const p: Product = { ...byId("shopee:9000001"), images: [1, 2, 3].map((n) => `https://a.img.susercontent.com/file/${n}`) };
    await expect(exportProduct(p, { samplesDir: samplesDir(), fetchImpl: fetchImpl as unknown as typeof fetch })).rejects.toThrow(/no usable image/);
    expect((await readdir(samplesDir())).length).toBe(0);
  });

  it("does not overwrite an existing folder unless force", async () => {
    const p = byId("shopee:9000001");
    const deps = { samplesDir: samplesDir(), fetchImpl: okFetch() as unknown as typeof fetch };
    const { dir } = await exportProduct(p, deps);
    await writeFile(join(dir, "mine.txt"), "keep");
    await expect(exportProduct(p, deps)).rejects.toBeInstanceOf(ExportExistsError);
    await expect(exportProduct(p, deps)).rejects.toThrow(/already exists.*--force/);
    expect(await readFile(join(dir, "mine.txt"), "utf8")).toBe("keep");
    await exportProduct(p, { ...deps, force: true });
    expect(await readdir(dir)).not.toContain("mine.txt");
    expect((await readdir(samplesDir())).filter((f) => f.includes(".old-") || f.startsWith("."))).toEqual([]);
  });

  it("two concurrent exports of one product: one wins, the other is ExportExistsError", async () => {
    const p = byId("shopee:9000001");
    const deps = { samplesDir: samplesDir(), fetchImpl: okFetch() as unknown as typeof fetch };
    const r = await Promise.allSettled([exportProduct(p, deps), exportProduct(p, deps)]);
    expect(r.filter((x) => x.status === "fulfilled")).toHaveLength(1);
    const lost = r.find((x) => x.status === "rejected") as PromiseRejectedResult;
    expect(lost.reason).toBeInstanceOf(ExportExistsError);
    expect((await readdir(samplesDir())).filter((f) => f.startsWith("."))).toEqual([]);
  });

  it("slugFor rejects a non-numeric item id", () => {
    expect(slugFor({ itemId: "123" })).toBe("shopee-123");
    expect(() => slugFor({ itemId: "../x" })).toThrow(/digits/);
  });
});

describe("research:pick script", () => {
  it("imports, lists with reasons, exports and then hides the exported product", async () => {
    const importFile = join(tmp, "raw.json");
    await writeFile(importFile, JSON.stringify(fixture));
    const lines: string[] = [];
    const deps = {
      storePath: join(tmp, "data", "products.json"),
      samplesDir: join(tmp, "samples"),
      fetchImpl: (async () => new Response(JPEG, { status: 200 })) as unknown as typeof fetch,
      out: (l: string) => lines.push(l),
      now: NOW,
    };
    expect(await pickMain(["--import", importFile, "--top", "3"], deps)).toBe(0);
    expect(lines[0]).toBe("imported 10 (added 10, updated 0, skipped 1)");
    expect(lines.filter((l) => /^\s*\d+\. /.test(l))).toHaveLength(3);
    expect(lines.join("\n")).toContain("ค่าคอม ฿");

    lines.length = 0;
    expect(await pickMain(["--export", "9000002"], deps)).toBe(0);
    expect(lines[0]).toMatch(/exported shopee:9000002 -> .*shopee-9000002 \(4 images\)/);

    lines.length = 0;
    await pickMain(["--top", "10"], deps);
    expect(lines.join("\n")).not.toContain("shopee:9000002");
    await expect(pickMain(["--export", "1"], deps)).rejects.toThrow(/unknown product/);
  });
});

describe("writeAtomic", () => {
  it("uses a unique temp name per call and leaves none behind", async () => {
    const { writeAtomic } = await import("../../src/pipeline/job.js");
    const path = join(tmp, "x.json");
    await Promise.all(Array.from({ length: 20 }, (_, i) => writeAtomic(path, String(i))));
    expect((await readdir(tmp)).filter((f) => f.endsWith(".tmp"))).toEqual([]);
    expect(Number(await readFile(path, "utf8"))).toBeLessThan(20);
  });
});
