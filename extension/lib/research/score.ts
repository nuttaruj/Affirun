import type { Product } from "./shopee";

/** `clippedAt` is when the product was last turned into a clip; it drives the cooldown. */
export type Candidate = Product & { clippedAt?: string | null };

export interface SelectOptions {
  top?: number;
  catId?: number;
  minPrice?: number;
  maxPrice?: number;
  minCommissionTHB?: number;
  minRating?: number;
  now?: Date;
  perShop?: number;
  cooldownDays?: number;
}

export interface Ranked {
  product: Candidate;
  score: number;
  reason: string;
}

export const ratingFactor = (rating: number | null): number => (rating !== null && rating >= 4.5 ? 1 : rating !== null && rating >= 4 ? 0.8 : 0.5);

export function scoreOf(p: Product): number | null {
  if (p.commissionTHB === null || p.commissionTHB <= 0 || p.sold === null || p.sold <= 0) return null;
  return p.commissionTHB * Math.log(1 + p.sold) * ratingFactor(p.rating);
}

export function reasonOf(p: Product): string {
  const pct = p.commissionRate === null ? "" : ` (${Number((p.commissionRate * 100).toFixed(2))}%)`;
  const review = p.rating === null ? "ยังไม่มีรีวิว" : `★${p.rating} (${p.ratingCount ?? 0} รีวิว)`;
  return `ค่าคอม ฿${Math.round(p.commissionTHB ?? 0)}/ชิ้น${pct} · ขายแล้ว ${p.sold ?? 0} · ${review}`;
}

export function select(candidates: Candidate[], opts: SelectOptions = {}): Ranked[] {
  const now = (opts.now ?? new Date()).getTime();
  const cooldownMs = (opts.cooldownDays ?? 14) * 86_400_000;
  const perShop = opts.perShop ?? 3;
  const ranked: Ranked[] = [];
  for (const p of candidates) {
    if (p.isAdult || p.stock === 0) continue;
    if (opts.catId !== undefined && p.catId !== opts.catId) continue;
    if (opts.minPrice !== undefined && (p.priceTHB === null || p.priceTHB < opts.minPrice)) continue;
    if (opts.maxPrice !== undefined && (p.priceTHB === null || p.priceTHB > opts.maxPrice)) continue;
    if (opts.minCommissionTHB !== undefined && (p.commissionTHB === null || p.commissionTHB < opts.minCommissionTHB)) continue;
    if (opts.minRating !== undefined && (p.rating === null || p.rating < opts.minRating)) continue;
    if (p.clippedAt) {
      const at = Date.parse(p.clippedAt);
      if (Number.isFinite(at) && now - at < cooldownMs) continue;
    }
    const score = scoreOf(p);
    if (score === null) continue;
    ranked.push({ product: p, score, reason: reasonOf(p) });
  }
  ranked.sort((a, b) => b.score - a.score || a.product.id.localeCompare(b.product.id));

  const perShopCount = new Map<string, number>();
  const out: Ranked[] = [];
  for (const r of ranked) {
    // A product with no shop id cannot be capped, so it gets its own bucket.
    const shop = r.product.shopId ?? `none:${r.product.id}`;
    const n = perShopCount.get(shop) ?? 0;
    if (n >= perShop) continue;
    perShopCount.set(shop, n + 1);
    out.push(r);
    if (opts.top !== undefined && out.length >= opts.top) break;
  }
  return out;
}
