import { describe, expect, it } from "vitest";
import { select } from "../lib/research/score";
import { isShopeeImageUrl, normalize, parseRate } from "../lib/research/shopee";
import fixture from "./fixtures/shopee-product-list.json" with { type: "json" };

// Same fixture and expectations as backend/test/research (clippedAt replaces exportedAt).
const NOW = new Date("2026-10-21T00:00:00Z");
const DAY = 86_400_000;
const atOffset = (ms: number) => new Date(NOW.getTime() + ms);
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
    expect(normalize(fixture.data.list, NOW).products).toHaveLength(10);
    expect(() => normalize({ code: 0 })).toThrow(/data\.list/);
  });

  it("skips malformed items", () => {
    const bad = [null, 3, [], { item_id: 1 }, { item_id: "x1", batch_item_for_item_card_full: { name: "a" } }, { item_id: 2, batch_item_for_item_card_full: [] }];
    expect(normalize(bad, NOW)).toEqual({ products: [], skipped: 6 });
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

  it("skips a product clipped within 14 days and allows it after", () => {
    const at = (ms: number) => all().map((p) => ({ ...p, clippedAt: p.id === "shopee:9000002" ? atOffset(-ms).toISOString() : null }));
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

describe("isShopeeImageUrl", () => {
  it("only treats https *.susercontent.com as an image host", () => {
    expect(isShopeeImageUrl("https://down-tx-th.img.susercontent.com/file/x")).toBe(true);
    for (const u of ["http://a.susercontent.com/x", "https://evil.example/x", "https://a.susercontent.com@evil.com/x", "https://a.susercontent.com:8443/x", "javascript:1", "x"]) {
      expect(isShopeeImageUrl(u)).toBe(false);
    }
  });
});
