import { ApiError, postProducts, type ApiConfig } from "./api";

export interface SinkResult {
  saved: number;
  skipped: number;
  pagesSaved: number;
  /** Set when a page could not be saved; earlier pages stay saved. */
  failed?: { page: number; error: unknown };
}

/** Posts each collected page on its own and stops at the first failure, so one bad page never loses the others. */
export function createPageSink(cfg: ApiConfig, post: typeof postProducts = postProducts) {
  const result: SinkResult = { saved: 0, skipped: 0, pagesSaved: 0 };
  return {
    result,
    async push(page: number, items: unknown[]): Promise<boolean> {
      if (result.failed) return false;
      try {
        const r = await post(cfg, items);
        result.saved += r.upserted;
        result.skipped += r.skipped;
        result.pagesSaved++;
        return true;
      } catch (error) {
        result.failed = { page, error: error instanceof ApiError ? error : new Error("post failed") };
        return false;
      }
    },
  };
}
