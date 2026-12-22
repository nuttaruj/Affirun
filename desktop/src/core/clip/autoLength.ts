import type { Product } from "../research/shopee";

/** What "ให้ระบบเลือก" may pick. Never 30: the owner's idea was 10 to 20 seconds. */
export const AUTO_SECONDS = [10, 20] as const;
/** How many reasons to say more a product needs before it gets the longer clip. */
const LONG_AT = 3;

/** The reasons a product has more to tell than 10 seconds hold. Facts from the product only; a missing field is no reason. */
export function talkingPoints(p: Product): number {
  const discounted = p.priceTHB !== null && p.priceBeforeTHB !== null && p.priceBeforeTHB > 0 && p.priceTHB / p.priceBeforeTHB <= 0.8;
  return [
    [...p.title].length >= 60,
    p.priceTHB !== null && p.priceTHB >= 500,
    discounted,
    p.rating !== null && p.rating >= 4.5 && (p.ratingCount ?? 0) >= 50,
    (p.historicalSold ?? p.sold ?? 0) >= 1000,
  ].filter(Boolean).length;
}

/**
 * The clip length for this product, out of the lengths the provider can make now. Plain arithmetic: the same product always gets the same length,
 * so its price is known before anything is sent. Undefined when neither length can be made.
 */
export function autoSeconds(p: Product, can: readonly number[] = AUTO_SECONDS): number | undefined {
  const want = talkingPoints(p) >= LONG_AT ? 20 : 10;
  const other = want === 20 ? 10 : 20;
  return can.includes(want) ? want : can.includes(other) ? other : undefined;
}
