export interface Product {
  id: string;
  platform: "shopee";
  itemId: string;
  shopId: string | null;
  title: string;
  priceTHB: number | null;
  priceBeforeTHB: number | null;
  /** Fraction, "11%" -> 0.11. */
  commissionRate: number | null;
  commissionTHB: number | null;
  sold: number | null;
  historicalSold: number | null;
  stock: number | null;
  rating: number | null;
  ratingCount: number | null;
  shopName: string | null;
  shopRating: number | null;
  catId: number | null;
  images: string[];
  productUrl: string | null;
  affiliateLink: string | null;
  isAdult: boolean;
  collectedAt: string;
}

export const IMAGE_BASE = "https://down-tx-th.img.susercontent.com/file/";

const num = (v: unknown): number | null => {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
};
const str = (v: unknown): string | null => (typeof v === "string" && v.trim() !== "" ? v : null);
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === "object" ? (v as Record<string, unknown>) : {});
const isPlainObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** "11%" -> 0.11. A bare number <= 1 is already a fraction (0.11); a bare number > 1 is a percent (11). */
export function parseRate(v: unknown): number | null {
  const pct = typeof v === "string" && /%\s*$/.test(v);
  const n = num(typeof v === "string" ? v.replace(/%\s*$/, "") : v);
  if (n === null || n < 0) return null;
  return !pct && n <= 1 ? Math.round(n * 10000) / 10000 : Math.round(n * 100) / 10000;
}

const priceOf = (v: unknown): number | null => {
  const n = num(v);
  return n === null || n <= 0 ? null : Math.round(n / 1000) / 100;
};

const imageUrl = (v: unknown): string | null => {
  const s = str(v);
  if (!s) return null;
  return /^https?:\/\//.test(s) ? s : IMAGE_BASE + s;
};

/** Only an item_id and a name make an item usable; Shopee adds other fields freely. */
export function normalizeItem(raw: unknown, collectedAt: string): Product | null {
  if (!isPlainObj(raw)) return null;
  const item = raw;
  if (typeof item.item_id !== "number" && typeof item.item_id !== "string") return null;
  if (!isPlainObj(item.batch_item_for_item_card_full)) return null;
  const card = item.batch_item_for_item_card_full;
  const title = str(card.name);
  const itemId = String(item.item_id);
  if (!title || !/^\d+$/.test(itemId)) return null;

  const priceTHB = priceOf(card.price_min);
  const commissionRate = parseRate(item.default_commission_rate);
  const commissionTHB = priceTHB !== null && commissionRate !== null ? Math.round(priceTHB * commissionRate * 100) / 100 : null;

  const rating = obj(card.item_rating);
  const counts = Array.isArray(rating.rating_count) ? rating.rating_count : [];
  const ratingCount = num(counts[0]);
  const star = num(rating.rating_star);

  const rawImages = Array.isArray(card.images) ? card.images : [];
  const images = [...rawImages, card.image].map(imageUrl).filter((u): u is string => u !== null);

  const shopId = num(card.shopid);
  return {
    id: `shopee:${itemId}`,
    platform: "shopee",
    itemId,
    shopId: shopId === null ? null : String(shopId),
    title,
    priceTHB,
    priceBeforeTHB: priceOf(card.price_min_before_discount),
    commissionRate,
    commissionTHB,
    sold: num(card.sold),
    historicalSold: num(card.historical_sold),
    stock: num(card.stock),
    rating: ratingCount && ratingCount > 0 && star !== null && star > 0 ? star : null,
    ratingCount,
    shopName: str(card.shop_name),
    shopRating: num(card.shop_rating),
    catId: num(card.catid),
    images: [...new Set(images)],
    productUrl: str(item.product_link),
    affiliateLink: str(item.long_link),
    isAdult: card.is_adult === true,
    collectedAt,
  };
}

/** Takes the whole API response ({data:{list}}) or just the list. */
export function normalize(raw: unknown, now: Date = new Date()): { products: Product[]; skipped: number } {
  const list = Array.isArray(raw) ? raw : obj(obj(raw).data).list;
  if (!Array.isArray(list)) throw new Error("expected a Shopee response with data.list, or an array of items");
  const collectedAt = now.toISOString();
  const products: Product[] = [];
  let skipped = 0;
  for (const it of list) {
    const p = normalizeItem(it, collectedAt);
    if (p) products.push(p);
    else skipped++;
  }
  return { products, skipped };
}

/** https and a *.susercontent.com host, no port or credentials. */
export function isShopeeImageUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === "https:" && u.port === "" && !u.username && !u.password && u.hostname.endsWith(".susercontent.com");
  } catch {
    return false;
  }
}
