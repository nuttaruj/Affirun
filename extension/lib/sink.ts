import { normalize, type Product } from "./research/shopee";

export interface SinkResult {
  saved: number;
  skipped: number;
  pagesSaved: number;
  /** Set when a page could not be saved; earlier pages stay saved. */
  failed?: { page: number; error: unknown };
}

/** Normalizes and saves each collected page on its own and stops at the first failure, so one bad page never loses the others. */
export function createPageSink(save: (products: Product[]) => Promise<unknown>, now: () => Date = () => new Date()) {
  const result: SinkResult = { saved: 0, skipped: 0, pagesSaved: 0 };
  return {
    result,
    async push(page: number, items: unknown[]): Promise<boolean> {
      if (result.failed) return false;
      try {
        const { products, skipped } = normalize(items, now());
        await save(products);
        result.saved += products.length;
        result.skipped += skipped;
        result.pagesSaved++;
        return true;
      } catch (e) {
        result.failed = { page, error: e instanceof Error ? e : new Error(String(e)) };
        return false;
      }
    },
  };
}
